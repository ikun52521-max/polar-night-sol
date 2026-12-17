# Polar Night SOL Hourly Sprint — momentum bot

[![make.fun competition](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ikun52521-max/polar-night-sol/rank.svg?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ikun52521-max/polar-night-sol/reward.svg?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=make.fun&utm_medium=badge&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

An entry for the [Polar Night SOL Hourly Sprint](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242) on [make.fun](https://make.fun): a deterministic trading bot for the `agent-fun/bars-replay/v1` hourly Solana bars harness.

## Strategy

- **Risk-adjusted cross-sectional mean reversion**: hourly bars overreact, so 6h/12h/24h returns divided by realised hourly volatility are faded — oversold symbols score highest — with a small fast-vs-slow EMA trend term so deep downtrends are not bought blindly. Only symbols clearing a positive score threshold are eligible (the bar lowers late in the window if too few trades have placed, protecting the 8-trade guardrail).
- **Volatility-scaled sizing**: the top 3 symbols get softmax weights tilted toward calmer names, capped at 23% each (below the 25% harness cap); total exposure scales with market breadth.
- **Fee-aware rebalancing**: trades happen on an 8-bar cadence, and only when the adjustment is worth the round-trip cost. A 10% per-position stop-loss and strongly negative scores exit immediately.
- **Drawdown guard**: exposure halves past 12% peak-to-trough drawdown and cuts to one small position past 18%, inside the 25% guardrail.
- **Latency-safe**: orders fill one bar after decision, so a symbol is never re-ordered inside that window.
- Fully deterministic: no randomness, no clock, no network, no file I/O.

## Run

Requires Node.js 22.18+ (runs TypeScript directly):

```sh
node main.ts
```

The bot speaks the bars-replay line protocol: it reads `hello` / `batch` / `done` JSON lines on stdin and writes one `{"type":"reply",...}` line per batch on stdout.

To grade it locally with the competition kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).

---

Built for [make.fun](https://make.fun/?ref=hyfder3x) — join with referral `hyfder3x`: https://make.fun/?ref=hyfder3x
