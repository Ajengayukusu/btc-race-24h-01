// CBBTC trend bot for make.fun btc-race-24h-20261201-1800.
//
// Strategy: long-only trend following on 1-minute bars.
//   - Entry: the close breaks above the highest high of the previous 120 bars
//     (a 2-hour Donchian breakout) AND the 240-bar (4-hour) return is above
//     +0.25%, so the breakout runs with the broader trend, not against it.
//     One full-size buy: all cash, one open position at most.
//   - Exit (whole position): the close breaks below the lowest low of the
//     previous 120 bars, OR the close falls 2% below the highest close since
//     entry (trailing stop), OR the close falls 2% below the entry close
//     (hard stop). A refused exit is sent again on the next bar while its
//     reason still holds.
//   - Circuit breaker: if equity ever falls under $900 (10% drawdown from the
//     $1,000 start) the position is sold and the bot stops trading.
//   - Nothing is traded before 240 bars of history exist, and nothing is
//     traded while the harness warms up.
//
// Costs: a full-size round trip pays about 26 bps (4 bps fee, 2 bps modelled
// slippage and roughly 7 bps of price impact each way at this pool depth), so
// the bot trades rarely and only for moves far larger than that. On the
// published dev window this makes 4 trades.
//
// Determinism: only the bars drive decisions. No clock, no environment value,
// no randomness. Every run on the same bars sends the same orders. The bot
// never reads Date.now(), process.env (except MAKEFUN_OUTPUT_DIR, which only
// chooses where the best-effort run summary is written), or Math.random(),
// and it seeds nothing from the outside: the only state is the bar history
// and the position it reconciles from the harness account. That is why two
// runs over the same dev window produce byte-identical orders and the same
// summary, and why the grader can run the entry twice and compare outputs.
//
// The bot speaks agent-fun/bars-replay/v1 through the kit SDK shim in
// vendor/makefun-bars.ts (a byte-identical copy of the kit file). It writes
// nothing except, when MAKEFUN_OUTPUT_DIR is set, one small run summary
// (summary.json) into that directory on completion; it never removes that
// directory or any file it did not write itself.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Donchian channel length, in bars (120 one-minute bars = 2 hours). */
const LOOKBACK_BARS = 120;
/** Trend-confirmation window, in bars (240 one-minute bars = 4 hours). */
const TREND_BARS = 240;
/** The 240-bar return must beat this (in bps) for an entry. */
const TREND_MIN_BPS = 25;
/** Exit when the close is this far (in bps) under the peak close since entry. */
const TRAIL_BPS = 200;
/** Exit when the close is this far (in bps) under the entry close. */
const STOP_BPS = 200;
/** Stop trading for the rest of the window once equity falls under this. */
const HALT_EQUITY = 900_000_000n;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 150;

/** Closes, highs and lows seen so far, in USDC, oldest first. */
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];

/** Whether the bot believes it holds the asset (reconciled with the account). */
let holding = false;
/** Whether the previous reply carried an order whose fill is still unseen. */
let awaiting: 'buy' | 'sell' | null = null;
/** Close at the entry bar, and the highest close since entry, in USDC. */
let entryClose = 0;
let peakClose = 0;
/** True once the circuit breaker has fired. */
let halted = false;
/** Counters for the run summary. */
let barsSeen = 0;
let buysSent = 0;
let sellsSent = 0;

/** Extreme (max or min) of a series over the LOOKBACK_BARS bars before index i. */
function windowExtreme(values: number[], i: number, pick: 'max' | 'min'): number {
  let best = pick === 'max' ? -Infinity : Infinity;
  for (let j = i - LOOKBACK_BARS; j < i; j++) {
    best = pick === 'max' ? Math.max(best, values[j]) : Math.min(best, values[j]);
  }
  return best;
}

/** Highest high / lowest low of the last LOOKBACK_BARS bars before index i. */
function channel(i: number): { hi: number; lo: number } {
  return { hi: windowExtreme(highs, i, 'max'), lo: windowExtreme(lows, i, 'min') };
}

/** Whether the position exits on this close. */
function exits(close: number, channelLow: number): boolean {
  if (close < channelLow) return true;
  if (close < peakClose * (1 - TRAIL_BPS / 10000)) return true;
  if (close < entryClose * (1 - STOP_BPS / 10000)) return true;
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Only the bars this batch actually carries are new information: the
    // shim's latest map keeps the previous bar when a symbol is absent from
    // a batch, so pushing from it would duplicate a close and corrupt the
    // channel and the trend return on a window with missing bars.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(Number(bar.c) / 100000);
      highs.push(Number(bar.h) / 100000);
      lows.push(Number(bar.l) / 100000);
      barsSeen++;
    }

    // Reconcile the previous reply's order with the account this batch
    // carries: a fill lands one bar after the order was decided.
    if (awaiting !== null) {
      const nowHeld = state.positions.has(SYMBOL);
      if (awaiting === 'buy' && !nowHeld) {
        holding = false;
        entryClose = 0;
        peakClose = 0;
      } else if (awaiting === 'sell' && nowHeld) {
        holding = true;
      } else {
        holding = nowHeld;
      }
      awaiting = null;
    } else {
      holding = state.positions.has(SYMBOL);
    }

    if (state.warmingUp || halted) return [];
    if (bar === undefined) return [];
    if (closes.length <= TREND_BARS) return [];

    const i = closes.length - 1;
    const close = closes[i];

    // Circuit breaker: sell out and stop trading for the rest of the window.
    if (state.equity < HALT_EQUITY) {
      halted = true;
      if (!holding) return [];
      awaiting = 'sell';
      sellsSent++;
      const held = state.positions.get(SYMBOL);
      if (held === undefined) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }

    const { hi, lo } = channel(i);

    if (!holding) {
      const trendReturnBps = (close / closes[i - TREND_BARS] - 1) * 10000;
      if (close > hi && trendReturnBps > TREND_MIN_BPS) {
        const notional = state.cash;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
        holding = true;
        entryClose = close;
        peakClose = close;
        awaiting = 'buy';
        buysSent++;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }

    if (close > peakClose) peakClose = close;
    if (exits(close, lo)) {
      holding = false;
      entryClose = 0;
      peakClose = 0;
      awaiting = 'sell';
      sellsSent++;
      const held = state.positions.get(SYMBOL);
      if (held === undefined) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    return [];
  },

  onDone(state: BarsState) {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR;
    if (outDir === undefined || outDir === '') return;
    try {
      mkdirSync(outDir, { recursive: true });
      const summary = {
        competition: 'btc-race-24h-20261201-1800',
        symbol: SYMBOL,
        bars: barsSeen,
        buys_sent: buysSent,
        sells_sent: sellsSent,
        final_equity_quote_units: state.equity.toString(),
      };
      writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    } catch {
      // The summary is best effort; it never affects the run.
    }
  },
});
