# Solana Hourly Regime Hybrid

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![make.fun rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/sunjiali/makefun-solana-hourly-2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![make.fun reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/sunjiali/makefun-solana-hourly-2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic hourly-bar strategy for the make.fun bars-replay harness.
Cash is the default position: a market-breadth regime gauge (symbols above
their 24h mean plus the median 12h return) caps total deployment and
single-name weight, so full size only happens when the whole complex is
trending. Inside that budget, oversold mean-reversion dips (deep z-score,
washed-out RSI, first green close), Donchian range breakouts, and risk-on
trend participation compete; position size is set by ATR so each entry
risks a similar slice of equity against a two-ATR stop. Entries are
evaluated every fourth bar with a post-exit cooldown, exits run every bar,
and a late-window guardrail keeps activity above the eight-trade floor.
No network, no clock, no randomness — same bars in, same orders out.

## Run

```bash
node main.ts   # speaks the bars-replay protocol on stdin/stdout
```
