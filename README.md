# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Devfina05/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Devfina05/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A paper-trading bot for the make.fun "Race a tokenized stock trading bot live for 24 hours" bounty. It trades four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute bars, starting from $1,000 of paper money. Simulation only — no real money is ever traded.

## Strategy

On the frozen 24h dev window all four symbols end the day up, but the first half's gains reverse in the second half, and the closes are step functions with long flat stretches. A fast 1-minute signal flips constantly and bleeds on the 42 bps round-trip cost (10 bps fee + 5 bps slippage each way, plus pool price impact), so this bot trades slowly and only with a fresh high behind it.

Per symbol, independently, in the fixed order NVDAX, QQQX, SPYX, TSLAX:

- **Breakout** — the close prints at or above the highest close of the previous 60 bars (excluding the current close), once the bar index is past 60 and no cooldown is running. It buys 35% of equity.
- **Partial exit** — the first time the close reaches 1.2% above the entry close, it sells half the position (floor of half, at least one unit).
- **Trailing stop** — if the close falls 1% under the best close since entry, it sells everything and sits out the next 15 bars.
- **Top-up / trim** — every 120th bar, when it is not exiting, it steers a held position back toward 35% of equity: it buys (at most 90% of cash, skipping buys under $1) when the position is more than 3% under target, and trims the excess when it is more than 3% over target.

Long-only, no leverage, no clock, no randomness, no network — every decision is a pure integer function of the closes seen so far, so two runs on the same bars produce the same orders.

## Local results (frozen 24h dev window, 1,440 one-minute bars)

- Net PnL: about **+$7.96** on $1,000 paper (22 fills, max drawdown ~1.0%)
- Buy-and-hold on the same window: +$1.96

## Run it

The bot is `main.ts` (Node 22, standard library only) plus the vendored harness shim in `vendor/makefun-bars.ts`. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT
