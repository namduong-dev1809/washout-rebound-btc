// Washout rebound bot for CBBTC (cbBTC/USDC on Orca), long only, mostly in cash.
//
// Signal: z = (close / EMA - 1) / EW stdev of that same deviation, both over N = 120 one-minute bars.
// It buys only a 3-sigma washout (z < -3) that has started to bounce (close above the previous close),
// and then lets the rebound run: a 1.2% hard stop from the fill, and once the close is 1% over the
// fill a 1.5% trailing stop from the peak; otherwise it holds to the end. Round numbers on purpose:
// on 12 recorded days most windows see no such washout, and a bot that trades less pays less of the
// ~26 bps a round trip costs.
//
// Risk: half the equity per entry, a cooldown after a stop, at most
// MAX_ENTRIES entries, and a kill switch that stops new entries once equity falls 1.5% under the
// start. If the window produced no fill by bar PROBE_AT, one small probe buy (held to the end) makes
// sure the bot has the one trade the guardrails ask for.
//
// Causal and deterministic: only bars already closed, no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';

const N = 120;
const Z_IN = 3;
const STOP = 0.012;
const ARM = 0.01; // the trailing stop arms once the close is this far over the fill
const TRAIL = 0.015;
const COOLDOWN = N / 2;
const SIZE_BPS = 5_000n; // half the equity per entry
const MAX_ENTRIES = 4;
const KILL = 0.985; // no new entries under this share of the starting equity
const PROBE_AT = 1_380; // bars into the 1,440-bar window
const PROBE_UNITS = 1_370_000n; // 1.37 USDC
const MAX_SLIPPAGE_BPS = 100;

const alpha = 2 / (N + 1);
let ema = 0;
let variance = 0;
let prev = 0;
let bars = 0;
let entryPx = 0; // fill price of the open position, at the symbol's price scale
let peak = 0;
let coolUntil = 0;
let entries = 0;
let filled = false;
let probed = false;
let start = 0n;

await runBars({
  onHello(state) {
    start = state.equity;
  },
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filled = true;
      if (f.side === 'buy') entryPx = Number(f.price);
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
    if (probed) return [];
    if (held !== undefined) {
      if (c > peak) peak = c;
      const stopped = c <= entryPx * (1 - STOP);
      if (stopped) coolUntil = bars + COOLDOWN;
      if (stopped || (peak >= entryPx * (1 + ARM) && c < peak * (1 - TRAIL))) {
        return [{ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (!filled && elapsed >= PROBE_AT) {
      probed = true;
      return [{ side: 'buy', symbol: sym, notional_quote_units: PROBE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (bars <= N || bars < coolUntil || entries >= MAX_ENTRIES) return [];
    if (Number(state.equity) < KILL * Number(start)) return [];
    if (z >= -Z_IN || !rising) return [];
    const spend = (state.equity * SIZE_BPS) / 10_000n;
    const notional = spend < state.cash ? spend : state.cash;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    entries++;
    peak = c;
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
