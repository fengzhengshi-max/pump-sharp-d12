// pump-sharp: a selective momentum bot for the pump.fun replay harness.
//
// Protocol (agent-fun/replay/v2): the harness sends one JSON object per
// line on stdin -- a hello with capital and caps, then a batch per slot
// group carrying events, marks, fills and the account, and finally done.
// For every batch we answer one reply line echoing its seq, holding the
// orders we want decided at that slot. Orders execute a couple of slots
// later, so every decision here uses only information already seen.
//
// Strategy sketch:
//   * Follow confirmed early momentum, never the first vertical candle.
//     A coin must already hold real SOL in its curve, be trading often,
//     show a buy-heavy tape, and be up a moderate amount over the last
//     minute or so -- enough to prove demand, not so much that we are
//     the exit liquidity for whoever pumped it.
//   * Size each entry as a small slice of the coin's real reserve (the
//     harness caps one order at 1% of it anyway) and of our cash, so a
//     single rug cannot dent the 10 SOL book.
//   * Leave fast when wrong (hard stop), let winners run behind a
//     trailing stop once they are well ahead, and rotate out of anything
//     that goes sideways, which also keeps the distinct-coin count up.
//   * If too few coins have been traded as the window wears on, loosen
//     the entry bar step by step rather than finish under the guardrail.
//
// Everything is deterministic: no clocks, no randomness, ties broken by
// mint string, so two runs of the same window produce identical orders.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// Tunable knobs, grouped so a tuning pass touches one place.
const CFG = {
  // Entry filters.
  minRealSol: 8, // curve must already hold this much real SOL
  maxRealSol: 70, // near graduation the curve math changes character
  minAgeSlots: 100, // let the launch sniper scrum settle first
  maxAgeSlots: 6000, // stale coins rarely start a fresh leg
  lookbackSlots: 300, // momentum measured over roughly two minutes
  minMomentum: 0.25, // +25% over the lookback ...
  maxMomentum: 0.8, // ... but not already parabolic
  minTradesWindow: 15, // prints inside the lookback window
  minBuyShare: 0.8, // fraction of window volume that is buys
  minBuyersWindow: 10, // distinct buyers inside the window
  // Sizing.
  reserveSlice: 0.0035, // fraction of real reserve per buy (cap is 1%)
  maxBuySol: 0.1,
  minBuySol: 0.02, // guardrail round trip needs >= 0.01 SOL buys
  cashSlice: 0.02, // never commit more than this share of cash at once
  // Exits.
  stopLoss: -0.12,
  trailArm: 0.2, // trailing stop arms once up this much
  trailGap: 0.1, // sell when price falls this far below the peak
  hardTakeProfit: 0.45,
  timeStopSlots: 1500, // ~10 minutes sideways is long enough
  timeStopMinGain: 0.05,
  cooldownSlots: 3000, // do not re-enter a mint right after leaving it
  // Guardrail pacing: distinct coins that must complete a round trip.
  targetDistinct: 22,
};

type Print = {
  slot: number;
  price: number; // lamports per token unit, from virtual reserves
  buy: boolean;
  sol: number; // lamports traded
  user: string;
};

type Coin = {
  mint: string;
  bornSlot: number;
  lastSlot: number;
  price: number;
  realQuote: number; // lamports of real SOL in the curve
  prints: Print[];
  completed: boolean; // bonding curve completed (graduated)
};

type Held = {
  mint: string;
  tokens: bigint;
  cost: number; // lamports paid, as reported by the account
  entrySlot: number;
  peakPrice: number;
};

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
// Orders decided at a slot only fill a couple of slots later, and the
// account in the next batch does not show them yet. Without tracking
// what is already in flight we would re-buy the same mint every batch
// and stack duplicate sells on top of each other.
const pendingBuys = new Map<string, number>(); // mint -> decided slot
const pendingSells = new Map<string, number>(); // mint -> decided slot
const lastExitSlot = new Map<string, number>();
const tradedMints = new Set<string>();

let cash = 10 * LAMPORTS;
let maxOpen = 5;
let maxOrders = 16;
let orderSeq = 0;
let firstSlot = -1;
let nowSlot = 0;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function priceOf(virtualQuote: number, virtualToken: number): number {
  if (virtualQuote <= 0 || virtualToken <= 0) return 0;
  return virtualQuote / virtualToken;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      bornSlot: slot,
      lastSlot: slot,
      price: 0,
      realQuote: 0,
      prints: [],
      completed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingestEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const c = coinFor(ev.mint, slot);
  c.lastSlot = slot;
  if (ev.event === "CreateEvent") {
    c.bornSlot = slot;
    c.price = priceOf(num(ev.virtual_quote_reserves), num(ev.virtual_token_reserves));
    return;
  }
  if (ev.event === "CompleteEvent") {
    c.completed = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const p = priceOf(num(ev.virtual_quote_reserves), num(ev.virtual_token_reserves));
  if (p > 0) c.price = p;
  c.realQuote = num(ev.real_quote_reserves);
  c.prints.push({
    slot,
    price: c.price,
    buy: ev.is_buy === true,
    sol: num(ev.quote_amount) || num(ev.sol_amount),
    user: typeof ev.user === "string" ? ev.user : "",
  });
  // Keep only the recent tape; older prints cannot affect a decision.
  const cutoff = slot - CFG.lookbackSlots * 4;
  while (c.prints.length > 0 && c.prints[0].slot < cutoff) c.prints.shift();
  if (c.prints.length > 400) c.prints.splice(0, c.prints.length - 400);
}

function ingestMark(mk: any): void {
  if (!mk || typeof mk.mint !== "string") return;
  const c = coinFor(mk.mint, nowSlot);
  const p = priceOf(num(mk.virtual_quote_reserves), num(mk.virtual_token_reserves));
  if (p > 0) c.price = p;
  const rq = num(mk.real_quote_reserves);
  if (rq > 0) c.realQuote = rq;
  c.lastSlot = Math.max(c.lastSlot, num(mk.slot));
}

function syncAccount(account: any): void {
  if (!account) return;
  cash = num(account.cash_lamports);
  const seen = new Set<string>();
  for (const pos of account.positions ?? []) {
    seen.add(pos.mint);
    const tokens = BigInt(pos.token_amount ?? "0");
    const prev = held.get(pos.mint);
    if (prev) {
      prev.tokens = tokens;
      prev.cost = num(pos.cost_lamports);
    } else if (tokens > 0n) {
      pendingBuys.delete(pos.mint);
      const c = coins.get(pos.mint);
      held.set(pos.mint, {
        mint: pos.mint,
        tokens,
        cost: num(pos.cost_lamports),
        entrySlot: nowSlot,
        peakPrice: c ? c.price : 0,
      });
      tradedMints.add(pos.mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint)) {
      held.delete(mint);
      pendingSells.delete(mint);
      lastExitSlot.set(mint, nowSlot);
    }
  }
}

type WindowStats = {
  momentum: number;
  trades: number;
  buyShare: number;
  buyers: number;
  volSol: number;
  offPeak: number; // how far below the window's peak price we are
};

function windowStats(c: Coin): WindowStats | null {
  const from = nowSlot - CFG.lookbackSlots;
  let firstPrice = 0;
  let peakPrice = 0;
  let trades = 0;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const pr of c.prints) {
    if (pr.slot < from) {
      if (pr.price > 0) firstPrice = pr.price;
      continue;
    }
    if (firstPrice === 0 && pr.price > 0) firstPrice = pr.price;
    if (pr.price > peakPrice) peakPrice = pr.price;
    trades += 1;
    if (pr.buy) {
      buyVol += pr.sol;
      if (pr.user) buyers.add(pr.user);
    } else {
      sellVol += pr.sol;
    }
  }
  if (firstPrice <= 0 || c.price <= 0 || trades === 0) return null;
  const total = buyVol + sellVol;
  return {
    momentum: c.price / firstPrice - 1,
    trades,
    buyShare: total > 0 ? buyVol / total : 0,
    buyers: buyers.size,
    volSol: total / LAMPORTS,
    offPeak: peakPrice > 0 ? 1 - c.price / peakPrice : 0,
  };
}

// How far to relax the entry bar so the distinct-coin guardrail is met
// even in a quiet window: 0 = strict, grows when the distinct count
// falls behind the pace a six-hour final window (~54k slots) demands.
// The dev window runs longer, so on dev data this only loosens the bar
// early on if almost nothing has traded; once the target is reached it
// stays strict for the rest of the window.
function relaxLevel(): number {
  const elapsed = firstSlot < 0 ? 0 : nowSlot - firstSlot;
  if (tradedMints.size >= CFG.targetDistinct) return 0;
  if (elapsed < 6000) return 0;
  const expected = (CFG.targetDistinct * elapsed) / 54000;
  const deficit = expected - tradedMints.size;
  if (deficit < 2) return 0;
  if (deficit < 5) return 1;
  if (deficit < 9) return 2;
  return 3;
}

function entryScore(c: Coin, relax: number): number | null {
  if (c.completed || held.has(c.mint) || pendingBuys.has(c.mint)) return null;
  const age = nowSlot - c.bornSlot;
  if (age < CFG.minAgeSlots || age > CFG.maxAgeSlots) return null;
  const realSol = c.realQuote / LAMPORTS;
  if (realSol < CFG.minRealSol - relax * 0.3) return null;
  if (realSol > CFG.maxRealSol) return null;
  const exited = lastExitSlot.get(c.mint);
  if (exited !== undefined && nowSlot - exited < CFG.cooldownSlots) return null;
  const st = windowStats(c);
  if (!st) return null;
  if (st.momentum < CFG.minMomentum - relax * 0.04) return null;
  if (st.momentum > CFG.maxMomentum) return null;
  if (st.trades < CFG.minTradesWindow - relax) return null;
  if (st.buyShare < CFG.minBuyShare - relax * 0.05) return null;
  if (st.buyers < CFG.minBuyersWindow - relax) return null;
  // Rank: momentum tempered by tape quality, so a steady grind with many
  // buyers beats one whale print of the same size.
  return (
    Math.min(st.momentum, 0.9) * 2 +
    st.buyShare +
    Math.min(st.buyers, 12) * 0.05 +
    Math.min(st.volSol, 5) * 0.04
  );
}

function buySizeLamports(c: Coin): number {
  const byReserve = c.realQuote * CFG.reserveSlice;
  const byCash = cash * CFG.cashSlice;
  const size = Math.min(byReserve, byCash, CFG.maxBuySol * LAMPORTS);
  return Math.floor(size);
}

function decideOrders(): any[] {
  const orders: any[] = [];

  // Exits first: freeing a slot matters more than opening a new one.
  for (const h of held.values()) {
    if (orders.length >= maxOrders) break;
    if (h.tokens <= 0n) continue;
    const sellSent = pendingSells.get(h.mint);
    if (sellSent !== undefined && nowSlot - sellSent < 60) continue;
    const c = coins.get(h.mint);
    if (!c || c.price <= 0) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const entryPrice = h.cost > 0 ? h.cost / Number(h.tokens) : 0;
    if (entryPrice <= 0) continue;
    const gain = c.price / entryPrice - 1;
    const peakGain = h.peakPrice / entryPrice - 1;
    const heldSlots = nowSlot - h.entrySlot;
    let sell = false;
    if (c.completed) sell = true;
    else if (gain <= CFG.stopLoss) sell = true;
    else if (gain >= CFG.hardTakeProfit) sell = true;
    else if (peakGain >= CFG.trailArm && c.price <= h.peakPrice * (1 - CFG.trailGap)) sell = true;
    else if (heldSlots >= CFG.timeStopSlots && gain < CFG.timeStopMinGain) sell = true;
    if (sell) {
      pendingSells.set(h.mint, nowSlot);
      orders.push({
        side: "sell",
        client_id: `s${++orderSeq}`,
        mint: h.mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: 2500,
      });
    }
  }

  // Entries: fill free position slots with the best-scoring candidates.
  // Buys already in flight occupy a slot too; stale ones (rejected or
  // failed, so no position ever appeared) expire and free theirs.
  for (const [mint, sent] of pendingBuys) {
    if (nowSlot - sent > 120) pendingBuys.delete(mint);
  }
  const freeSlots = maxOpen - held.size - pendingBuys.size;
  if (freeSlots > 0 && orders.length < maxOrders) {
    const relax = relaxLevel();
    const candidates: { coin: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (nowSlot - c.lastSlot > CFG.lookbackSlots * 2) continue;
      const score = entryScore(c, relax);
      if (score !== null) candidates.push({ coin: c, score });
    }
    candidates.sort((a, b) =>
      b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1),
    );
    let opened = 0;
    for (const { coin } of candidates) {
      if (opened >= freeSlots || orders.length >= maxOrders) break;
      const size = buySizeLamports(coin);
      if (size < CFG.minBuySol * LAMPORTS) continue;
      if (size > cash * 0.5) continue;
      cash -= size; // reserve locally so later picks this batch stay honest
      pendingBuys.set(coin.mint, nowSlot);
      opened += 1;
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: coin.mint,
        quote_lamports: String(size),
        max_slippage_bps: 1200,
      });
    }
  }
  return orders;
}

function pruneCoins(): void {
  if (coins.size < 4000) return;
  for (const [mint, c] of coins) {
    if (held.has(mint)) continue;
    if (nowSlot - c.lastSlot > 6000) coins.delete(mint);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    cash = num(msg.capital?.lamports) || cash;
    maxOpen = num(msg.caps?.max_open_positions) || maxOpen;
    maxOrders = num(msg.caps?.max_orders_per_batch) || maxOrders;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  nowSlot = num(msg.slot);
  if (firstSlot < 0) firstSlot = nowSlot;
  for (const ev of msg.events ?? []) ingestEvent(ev, nowSlot);
  for (const mk of msg.marks ?? []) ingestMark(mk);
  syncAccount(msg.account);
  pruneCoins();
  const orders = decideOrders();
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
  );
});
