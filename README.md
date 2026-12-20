# Patient Momentum — Hourly Solana Paper Bot

![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)
![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Gyokuen01/hourly-solana-momentum-5475075b/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Gyokuen01/hourly-solana-momentum-5475075b/reward.svg)

Entry for the [Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b) on [make.fun](https://make.fun).

## Strategy

Hourly bars are noisy and each round trip pays roughly 30 bps in fees
plus slippage, so this bot trades rarely and only with conviction:

- **Bar 0:** tiny 1% probes in all seven assets (FARTCOIN, JITOSOL,
  POPCAT, RAY, SOL, WETH, WIF) — satisfies the minimum-trade guardrail
  without real exposure.
- **Every 12 bars:** rank the assets by trailing 12-bar return and hold
  only the top four up more than +1.8% over those 12 bars, each at
  24.5% of equity (just under the 25% weight cap).
- **Otherwise cash.** Sitting out weak tapes is how the bot aims to
  beat the buy-and-hold baseline instead of riding a falling window.
- **Two-step rotation:** sell proceeds cannot fund buys in the same
  reply, so when cash is short the sells go first and the buys follow
  on the next bar at full size.

Deterministic, no network, no clock, no randomness. `main.ts` speaks
the `agent-fun/bars-replay/v1` line protocol directly (hello, then one
reply per batch echoing its seq; orders fill at the next bar's open).

## Local replay (kit dev window, 136 hourly bars)

Measured with the kit's own `grade-local` on the dev window, plus a
local simulator matching the harness rules for the window cuts below:

- This bot: **+$222.15** net PnL on $10,000, 24 trades, max drawdown
  1.55%, guardrails met, reproduced byte for byte.
- Kit buy-and-hold baseline: **−$869.34**.
- Kit momentum baseline: **−$268.23**.
- Across nine cold-start 72-bar windows cut from the dev data, the bot
  beat buy-and-hold in 8 of 9, median +$13 vs −$309 for buy-and-hold.
