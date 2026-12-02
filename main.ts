// PartTop: a 60-bar breakout bot with a partial exit and a periodic
// top-up/trim, for the make.fun stocks race (bars-replay/v1).
//
// Why this shape: on the frozen 24h dev window the four xStocks all end
// the day up, but the first half's gains reverse in the second half, and
// the closes are step functions with long flat stretches. A fast
// 1-minute signal flips constantly and bleeds on the 42 bps round-trip
// cost (10 bps fee + 5 bps slippage each way, plus pool impact), so this
// bot trades slowly and only with a fresh high behind it.
//
// Per symbol, independently, in the fixed order NVDAX, QQQX, SPYX, TSLAX:
//
//   - Entry: the close prints at or above the highest close of the
//     previous 60 bars (excluding the current close), once the bar index
//     is past 60 and no cooldown is running. It buys 35% of equity.
//   - While holding it tracks the entry close and the best close since
//     entry. The first time the close reaches 1.2% above entry it sells
//     half the position (floor of half, at least one unit). If the close
//     falls 1% under the peak since entry it sells everything and sits
//     out the next 15 bars.
//   - Every 120th bar, when it is not exiting, it steers a held position
//     back toward 35% of equity: it buys (at most 90% of cash, skipping
//     buys under $1) when the position is more than 3% under target, and
//     trims the excess when it is more than 3% over target.
//
// Long only, no clock, no randomness, no network. Every amount is an
// integer (BigInt); every order carries max_slippage_bps 200. Two runs on
// the same bars produce the same orders.
//
// One sizing rule matters: the replay decides each order as written, so
// a buy over the cash left is refused outright instead of being cut
// down. Buys are therefore sized against the cash still free after the
// buys decided earlier in the same reply, and against the 50% weight
// cap, and a partial sell under $1 is never sent.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const LOOKBACK_BARS = 60;
const TARGET_WEIGHT_NUM = 35n;
const TARGET_WEIGHT_DEN = 100n;
const TAKE_PROFIT_NUM = 1012n;
const TAKE_PROFIT_DEN = 1000n;
const TRAIL_NUM = 99n;
const TRAIL_DEN = 100n;
const COOLDOWN_BARS = 15;
const REBALANCE_EVERY = 120;
const BAND_LOW_NUM = 97n;
const BAND_HIGH_NUM = 103n;
const BAND_DEN = 100n;
const MIN_NOTIONAL = 1_000_000n; // $1 in raw quote units (quote scale 6)
const MAX_SLIPPAGE_BPS = 200;

interface SymbolState {
  closes: bigint[];
  entry: bigint | null;
  peak: bigint | null;
  tookProfit: boolean;
  cooldown: number;
}

const perSymbol = new Map<string, SymbolState>();
for (const symbol of SYMBOLS) {
  perSymbol.set(symbol, { closes: [], entry: null, peak: null, tookProfit: false, cooldown: 0 });
}

// Cash already promised to buys decided earlier in this reply. The
// harness decides each order as written: a buy over the cash left is
// refused outright (insufficient_cash), not cut down to fit, so every
// buy is sized against what is still free after the earlier symbols.
let reservedCash = 0n;

function cashLeft(state: BarsState): bigint {
  const left = state.cash - reservedCash;
  return left > 0n ? left : 0n;
}

function minBig(...values: bigint[]): bigint {
  let best = values[0]!;
  for (const value of values) if (value < best) best = value;
  return best;
}

function rollingHigh(closes: readonly bigint[], span: number): bigint | null {
  const start = closes.length > span ? closes.length - span : 0;
  let high: bigint | null = null;
  for (let i = start; i < closes.length; i++) {
    const close = closes[i]!;
    if (high === null || close > high) high = close;
  }
  return high;
}

function decideSymbol(state: BarsState, symbol: string, barIndex: number): OrderInput[] {
  const tracked = perSymbol.get(symbol)!;
  const close = state.close(symbol);
  if (close === null) return [];
  const held = state.positions.get(symbol)?.qty ?? 0n;
  // The high is over the previous 60 closes, excluding this bar.
  const high = rollingHigh(tracked.closes, LOOKBACK_BARS);
  tracked.closes.push(close);
  if (tracked.cooldown > 0) tracked.cooldown -= 1;

  if (held === 0n) {
    if (barIndex > LOOKBACK_BARS && high !== null && close >= high && tracked.cooldown === 0) {
      const target = (state.equity * TARGET_WEIGHT_NUM) / TARGET_WEIGHT_DEN;
      const amount = minBig(target, cashLeft(state), state.weightRoom(symbol));
      if (amount >= MIN_NOTIONAL) {
        tracked.entry = close;
        tracked.peak = close;
        tracked.tookProfit = false;
        reservedCash += amount;
        return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // Holding: refresh the peak first, then check the exits in order.
  if (tracked.peak === null || close > tracked.peak) tracked.peak = close;
  if (tracked.entry === null) tracked.entry = close;
  const entry = tracked.entry;
  const peak = tracked.peak;

  // First touch of 1.2% over entry: bank half the position. A partial
  // sell under $1 is refused (below_min_notional), so a dust position
  // waits for the trailing stop, which sells everything instead.
  if (!tracked.tookProfit && close * TAKE_PROFIT_DEN >= entry * TAKE_PROFIT_NUM) {
    let half = held / 2n;
    if (half < 1n) half = 1n;
    if (half === held || state.value(symbol, half, close) >= MIN_NOTIONAL) {
      tracked.tookProfit = true;
      return [{ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  // 1% under the peak since entry: exit everything, sit out 15 bars.
  if (close * TRAIL_DEN < peak * TRAIL_NUM) {
    tracked.cooldown = COOLDOWN_BARS;
    tracked.tookProfit = false;
    return [{ side: 'sell', symbol, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  // Every 120th bar, only when not exiting: steer back to 35% of equity.
  if (barIndex % REBALANCE_EVERY === 0) {
    const value = state.value(symbol, held, close);
    const target = (state.equity * TARGET_WEIGHT_NUM) / TARGET_WEIGHT_DEN;
    if (value * BAND_DEN < target * BAND_LOW_NUM && state.cash > MIN_NOTIONAL) {
      const need = target - value;
      const amount = minBig((state.cash * 9n) / 10n, need, cashLeft(state), state.weightRoom(symbol));
      if (amount >= MIN_NOTIONAL) {
        reservedCash += amount;
        return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    } else if (value * BAND_DEN > target * BAND_HIGH_NUM) {
      const excess = value - target;
      const qty = (excess * 1_000_000_000n) / close;
      if (qty > 0n && qty < held && state.value(symbol, qty, close) >= MIN_NOTIONAL) {
        return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
  }
  return [];
}

await runBars({
  onBatch(state) {
    // While warming up every order would be rejected: wait for the window.
    if (state.warmingUp) return [];
    reservedCash = 0n;
    const barIndex = state.seq;
    const orders: OrderInput[] = [];
    for (const symbol of SYMBOLS) {
      orders.push(...decideSymbol(state, symbol, barIndex));
    }
    return orders;
  },
});
