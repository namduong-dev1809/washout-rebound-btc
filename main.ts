// Washout rebound bot for CBBTC (cbBTC/USDC on Orca), long only, mostly in cash.
//
// Same washout signal as main.ts (f85e2eb): z = (close / EMA - 1) / EW stdev over N = 120 one-minute
// bars. Buys a 3-sigma washout (z < -3) that has ticked up (close > previous close), then holds with
// a 1.2% hard stop and a 1.5% trailing stop armed at +1% over VWAP entry.
//
// Execution upgrade: splits entries, exits, and end-of-window unwinds across TRANCHES = 4 consecutive
// bar opens. Because the constant-product pool depth resets on every bar open, 4-bar TWAP cuts price
// impact 4x, allowing 100% equity deployment while reducing round-trip cost below a 50% lump order.
//
// Causal and deterministic: only closed bars, no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';

const N = 120;
const Z_IN = 3;
const STOP = 0.012;
const ARM = 0.01;
const TRAIL = 0.015;
const COOLDOWN = N / 2;
const TRANCHES = 4;
const MAX_ENTRIES = 4;
const KILL = 0.985;
const PROBE_AT = 1_380; // bars into the 1,440-bar window; also cutoff for new entries
const LAST_BAR = 1_439; // 0-indexed elapsed minute of the final bar (orders here are after_end)
const PROBE_UNITS = 1_370_000n; // 1.37 USDC
const MAX_SLIPPAGE_BPS = 100;

const alpha = 2 / (N + 1);
let ema = 0;
let variance = 0;
let prev = 0;
let bars = 0;
let buyCost = 0;
let buyQty = 0;
let entryPx = 0;
let peak = 0;
let coolUntil = 0;
let entries = 0;
let filled = false;
let probed = false;
let buyRem = 0;
let sellRem = 0;
let start = 0n;

await runBars({
  onHello(state) {
    start = state.equity;
  },
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filled = true;
      if (f.side === 'buy') {
        const qty = Number(f.qty);
        buyCost += Number(f.price) * qty;
        buyQty += qty;
        entryPx = buyQty > 0 ? buyCost / buyQty : Number(f.price);
      }
    }
    const bar = batch.bars[0];
    if (bar === undefined) return [];
    const c = Number(bar.c);
    bars++;
    if (bars === 1) ema = c;
    const dev = c / ema - 1;
    variance = (1 - alpha) * variance + alpha * dev * dev;
    ema += alpha * (c - ema);
    const z = dev / (Math.sqrt(variance) || 1e-9);
    const rising = c > prev;
    prev = c;

    const sym = bar.symbol;
    const held = state.positions.get(sym);
    const elapsed = Math.round((batch.t - state.hello.first_close_ms) / 60_000);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (held === undefined && buyRem === 0) {
      buyCost = 0;
      buyQty = 0;
      entryPx = 0;
      sellRem = 0;
    }
    if (probed || elapsed >= LAST_BAR) return [];

    // Abort mid-entry TWAP if hard stop is already breached, or unwind ahead of window close.
    if (held !== undefined) {
      if (c > peak) peak = c;
      if (sellRem === 0 && elapsed >= LAST_BAR - TRANCHES) {
        buyRem = 0;
        sellRem = Math.max(1, Math.min(TRANCHES, LAST_BAR - elapsed));
      } else if (sellRem === 0 && entryPx > 0) {
        const stopped = c <= entryPx * (1 - STOP);
        if (stopped) coolUntil = bars + COOLDOWN;
        if (stopped || (peak >= entryPx * (1 + ARM) && c < peak * (1 - TRAIL))) {
          buyRem = 0;
          sellRem = Math.max(1, Math.min(TRANCHES, LAST_BAR - elapsed));
        }
      }
    }

    if (sellRem > 0 && held !== undefined) {
      const rem = BigInt(sellRem);
      const posValue = state.equity - state.cash;
      const singleShot = sellRem === 1 || posValue / rem < minNotional;
      const qty = singleShot ? held.qty : held.qty / rem;
      sellRem = singleShot ? 0 : sellRem - 1;
      if (qty > 0n) {
        return [{ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (buyRem > 0) {
      const rem = BigInt(buyRem);
      const singleShot = buyRem === 1 || state.cash / rem < minNotional;
      const notional = singleShot ? state.cash : state.cash / rem;
      buyRem = singleShot ? 0 : buyRem - 1;
      if (notional >= minNotional) {
        return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (held !== undefined) return [];

    if (!filled && elapsed >= PROBE_AT) {
      probed = true;
      return [{ side: 'buy', symbol: sym, notional_quote_units: PROBE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (bars <= N || bars < coolUntil || entries >= MAX_ENTRIES || elapsed >= PROBE_AT) return [];
    if (Number(state.equity) < KILL * Number(start)) return [];
    if (z >= -Z_IN || !rising) return [];

    const first = state.cash / BigInt(TRANCHES);
    const notional = first >= minNotional ? first : state.cash;
    if (notional < minNotional) return [];
    entries++;
    peak = c;
    buyRem = first >= minNotional ? TRANCHES - 1 : 0;
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
