// Causal dip-buyer for CBBTC: buy when the close sits well below its slow EMA, sell at a fixed
// take-profit or hard stop. Long only, one position, all in. Flat otherwise, so a trending or
// crashing window costs at most a few stop-outs (each ~1% + fees) and drawdown stays small.
// Uses only closes seen so far; no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';

const EMA_BARS = 120;
const DIP_BPS = 80; // buy when close is this far below the EMA
const TP_BPS = 100; // take profit on the position's value vs cost
const STOP_BPS = 100; // hard stop
const COOLDOWN = 30; // bars to sit out after a stop
const MAX_SLIPPAGE_BPS = 100;

let ema: number | null = null;
let seen = 0;
let coolUntil = 0;

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars[0];
    if (bar === undefined) return [];
    const c = Number(bar.c);
    seen++;
    ema = ema === null ? c : ema + (2 / (EMA_BARS + 1)) * (c - ema);
    if (state.warmingUp || seen < EMA_BARS) return [];

    const sym = bar.symbol;
    const held = state.positions.get(sym);
    if (held !== undefined) {
      const value = state.value(sym, held.qty);
      const hitTp = value * 10_000n >= held.cost * BigInt(10_000 + TP_BPS);
      const hitStop = value * 10_000n <= held.cost * BigInt(10_000 - STOP_BPS);
      if (hitStop) coolUntil = seen + COOLDOWN;
      if (hitTp || hitStop) return [{ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      return [];
    }
    if (seen < coolUntil || (c / ema - 1) * 10_000 > -DIP_BPS) return [];
    const cash = state.cash;
    if (cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return [{ side: 'buy', symbol: sym, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
