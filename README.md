# Hourly Solana Rotation Bot (Dec 23)

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/viseweb3/solana-makefun-20261223a/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/viseweb3/solana-makefun-20261223a/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the make.fun
`agent-fun/bars-replay/v1` hourly-bars harness, trading FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF. It runs offline with no randomness, no
clock and no network, so two runs on the same bars produce byte-identical
action logs. Entries are ranked by Net PnL on the final 72-hour window
after the deadline, and a placement prize requires beating the
buy-and-hold baseline.

## Strategy

- **Scoring (every 12 bars, after 12 bars of history):** each symbol is
  scored from hourly closes only —
  `0.5·return_6h + 1.0·return_12h + 0.5·(mean_6h/mean_12h − 1)`, plus a
  dip bonus `max(0, −(close/mean_12h − 1))` that only counts when the 3h
  return is already positive (buying a bounce, not a falling knife).
- **Breadth filter:** hold the top 4 positive-score symbols when at least
  3 symbols score positive; hold at most the top 2 in weak breadth; hold
  nothing (stay in cash) when no score is positive, so a falling market
  does not drag the bot down with buy-and-hold.
- **Volatility-aware sizing:** each position is capped at 25% of equity,
  scaled down toward 21% as the symbol's 12h hourly volatility rises
  above 0.8%.
- **Risk exits (checked every bar):** stop-loss at −5% from entry close;
  trailing take-profit that arms after +4% and sells on a 2.5% pullback
  from the peak close.
- **Settlement-aware rotation:** sells go out first and the buys they fund
  follow on the next bar, since sell proceeds only land at the next open.
- **Guardrail insurance:** if fewer than 10 orders have been sent by
  scored bar 42, rebalances force-hold the top 2 symbols at a small 8%
  cap so the minimum-trades guardrail is met even in a quiet window.

## Validation

Graded locally with the competition kit (`grade-local`, process driver,
which runs the bot twice and compares the action logs) on the published
dev window; see the batch status notes for the recorded score versus the
buy-and-hold baseline. The dev score is unofficial — the final ranking
uses the sealed 72-hour window after the deadline.

## Layout

- `main.ts` — the bot (entrypoint; Node 22.18+ runs it as-is).
- `vendor/makefun-bars.ts` — the house bars-replay SDK, vendored from the
  competition kit.
- `.makefun/owner.json` — ownership claim for the entrant wallet.

## License

MIT — see [LICENSE](LICENSE).
