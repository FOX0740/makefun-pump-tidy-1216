# Pump.fun 6H Paper Trading Sprint bot

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/FOX0740/makefun-pump-tidy-1216/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/FOX0740/makefun-pump-tidy-1216/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic, paper-only trading bot for the make.fun
`pumpfun-replay/v2` harness. It speaks newline-delimited JSON on
stdin/stdout (`hello` / `batch` / `done` in, one `reply` per batch out),
uses no network, no wallet, and no real money, and has no dependencies
beyond Node 22.18+.

## Strategy

Most new pump.fun coins die; a minority show broad, persistent buying.
The bot buys only that pattern and otherwise holds cash:

- **Entry filters** — real curve reserve 7–55 SOL; price 1.15×–2.3× the
  first price seen and at most 97% of its peak (buy the pullback inside
  an uptrend, not the local top); decayed recent
  buy volume ≥ 2.0 SOL with buy share ≥ 75% of recent flow; at least 8
  distinct recent buyers and no single wallet above 45% of recent buys;
  at least 16 trades; positive ~500-slot momentum without a >45%
  ~120-slot burst; creator has not sold materially.
- **Sizing / guardrails** — at most 5 open positions; each order is
  0.70% of the coin's real reserve (under the 1% cap), clamped to
  0.02–0.32 SOL; total open cost ≤ 1.5 SOL of the 10 SOL capital and a
  7.5 SOL cash floor; each coin is traded at most once, so round trips
  spread across many distinct mints.
- **Exits** — hard stop −12%; outright take-profit +55%; an 8% trailing
  stop once a position has been up 12%; fading-flow exit when recent
  buy share collapses; stale-position and ~15-minute time stops;
  immediate exit if the curve completes or the creator dumps.

Everything is a pure function of the event stream (no clock, no
randomness; ties break by mint address), so the harness's two
verification runs produce identical action logs.

## Run

```sh
node main.ts   # then feed it harness NDJSON on stdin
```

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
