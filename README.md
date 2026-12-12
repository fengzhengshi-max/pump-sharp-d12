# pump-sharp-d12

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/fengzhengshi-max/pump-sharp-d12/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/fengzhengshi-max/pump-sharp-d12/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A selective momentum trading bot for the pump.fun replay harness: it
manages a paper portfolio of 10 SOL, following confirmed early momentum
only when a coin's curve already holds real SOL, its tape is buy-heavy
with several distinct buyers, and the move is strong but not yet
parabolic. Entries are sized as a small slice of the coin's real reserve
and of cash; exits combine a hard stop-loss, a trailing stop that arms
once a position is well ahead, a hard take-profit, and a time stop that
rotates out of sideways coins. If too few distinct coins have traded as
the window wears on, the entry bar loosens step by step so the bot still
clears the distinct-coin guardrail. Fully deterministic: no clocks, no
randomness, identical orders on identical input.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol: newline-delimited JSON
on stdin (hello, then batch messages with events, marks, fills and the
account, then done) and one reply line per batch on stdout echoing the
batch seq with its orders. Requires Node 22.18 or later; no
dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=cgq1ed20&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
