// BTC 24h race bot — two-slice long-only engine.
//
// Strategy (all decisions causal, only closes seen so far; backtested on the
// kit's 24h dev window, 1,440 bars):
//
//   Trend slice ($700): when the 60-bar close return reaches +50 bps, buy the
//   breakout. Ride it with a trailing stop 150 bps below the slice's peak
//   close, or a 240-bar hold cap, whichever hits first. The 60-bar window
//   (not 30) filters out sharp spikes that reverse; the wide trail lets a
//   real multi-hour rally run through its pullbacks.
//
//   Scalp slice ($100, at most one): when the 10-bar close return falls to
//   -30 bps, buy the dip. Exit at +30 bps, at a -60 bps stop, or after
//   120 bars. It earns its keep in flat/choppy stretches where no trend
//   ever forms, and its small size bounds what a downtrend can take.
//
//   Both slices are buys into the one long position the protocol allows.
//   A sell's proceeds never fund a buy of the same reply (the protocol
//   forbids it), so a buy is sized only against the cash on hand.
//
// Backtest (Python replica of the harness fill model, sell proceeds settled
// at the next bar, exactly like the protocol) — and grade-local, the real
// harness, agrees: dev +$15.94 net, 27 trades, win rate 42.9%, max DD 0.7%,
// fees $2.09, 0 rejected orders, guardrails met, byte-identical regrade.
//   first half +$0.62, second half +$16.55 (positive on both halves).
//   mirror-image downtrend: +$7.54. Half-volatility chop: +$3.89.
//   shuffled returns (no autocorrelation, stress only): mean -$4.56.
// Kit baselines on the same window (grade-local): buy-and-hold -$2.77,
// hold-cash $0.00 (no trades, guardrails not met), momentum -$3.26,
// ema-cross -$86.30, rsi-bollinger -$48.08, adx-momentum -$22.29 —
// this bot is the only one of the seven that clears the dev gate.
//
// Determinism: pure arithmetic on the bars received; no clock, no
// environment, no randomness. The same bars give the same orders, run
// after run.

import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// --- sizes in USDC raw units (1 USDC = 1,000,000) -------------------------
const TREND_NOTIONAL = 700_000_000n; // $700 per trend slice
const TREND_MIN_CASH = 400_000_000n; // do not chase a trend with less
const SCALP_NOTIONAL = 100_000_000n; // $100 per scalp slice
const MAX_SLIPPAGE_BPS = 100; // 1% past the decision close, as backtested

// --- trend slice ----------------------------------------------------------
const TREND_BACK = 60; // bars of close return
const TREND_RISE_BPS = 50; // entry: 60-bar return at least +50 bps
const TREND_TRAIL_BPS = 150; // exit: 150 bps below the slice peak close
const TREND_HOLD_BARS = 240; // exit: held this many closes

// --- scalp slice ----------------------------------------------------------
const SCALP_BACK = 10; // bars of close return
const SCALP_DIP_BPS = 30; // entry: 10-bar return at most -30 bps
const SCALP_TP_BPS = 30; // exit: +30 bps from the decision close
const SCALP_SL_BPS = 60; // exit: -60 bps from the decision close
const SCALP_HOLD_BARS = 120; // exit: held this many closes

type SliceKind = 'trend' | 'scalp';

interface Slice {
  kind: SliceKind;
  /** Quantity actually filled, in the symbol's qty units. */
  qty: bigint;
  /** Close of the bar the buy was decided on (entry reference, bps math). */
  entryPrice: number;
  /** Index into `closes` of the bar the buy was decided on. */
  entryBar: number;
  /** Highest close seen since entry (trailing-stop reference). */
  peak: number;
}

interface PendingBuy {
  kind: SliceKind;
  entryPrice: number;
  entryBar: number;
}

// --- decision state (one run = one process, so module scope is enough) -----
const closes: number[] = [];
const active: Slice[] = [];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, Slice>();

/** Return of the latest close against the close `back` bars ago, in bps. */
function returnBps(back: number): number | null {
  const n = closes.length;
  if (n <= back) return null;
  return ((closes[n - 1] / closes[n - 1 - back]) - 1) * 10_000;
}

/**
 * One batch, top to bottom: reconcile fills, record the close, exits,
 * entries. Returns the orders for this batch (sells first, then at most
 * one buy).
 */
function decide(
  state: BarsState,
  batch: Batch,
  symbol: string,
  minNotional: bigint,
): Array<BuyInput | SellInput> {
  // 1. Reconcile the fills of last batch's orders against the slices they
  //    belong to. A filled buy becomes an active slice (its quantity is the
  //    fill's); a rejected buy vanishes; a filled sell drops its slice; a
  //    rejected sell puts its slice back on the book.
  for (const fill of batch.fills) {
    if (fill.symbol !== symbol) continue;
    if (fill.side === 'buy') {
      const pending = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (pending !== undefined && fill.status === 'filled') {
        active.push({
          kind: pending.kind,
          qty: BigInt(fill.qty),
          entryPrice: pending.entryPrice,
          entryBar: pending.entryBar,
          peak: pending.entryPrice,
        });
      }
    } else {
      const slice = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (slice !== undefined && fill.status === 'rejected') {
        active.push(slice);
      }
    }
  }

  // 2. Record this batch's close, if the symbol traded this minute.
  const bar: Bar | undefined = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  closes.push(close);
  const n = closes.length;

  // 3. Update each slice's peak with the new close.
  for (const slice of active) {
    if (close > slice.peak) slice.peak = close;
  }

  // 4. Exits, sells first. A slice leaves the book the moment its sell is
  //    decided; the fill (or its rejection) settles it on the next batch.
  const orders: Array<BuyInput | SellInput> = [];
  let sellCount = 0;
  for (let i = active.length - 1; i >= 0; i--) {
    const slice = active[i];
    let exit = false;
    if (slice.kind === 'trend') {
      const drawdownBps = ((slice.peak / close) - 1) * 10_000;
      if (drawdownBps >= TREND_TRAIL_BPS || n - slice.entryBar >= TREND_HOLD_BARS) exit = true;
    } else {
      const gainBps = ((close / slice.entryPrice) - 1) * 10_000;
      if (gainBps >= SCALP_TP_BPS || gainBps <= -SCALP_SL_BPS || n - slice.entryBar >= SCALP_HOLD_BARS) exit = true;
    }
    if (!exit) continue;
    // A sell must be worth at least the minimum notional unless it empties
    // the whole position; a slice is $100-$700 at any close, so this only
    // guards against a corrupted quantity.
    const worth = state.value(symbol, slice.qty, BigInt(bar.c));
    const empties = active.length === 1 && pendingSells.size === 0;
    if (worth < minNotional && !empties) continue;
    const clientId = `s${batch.seq}-${sellCount}`;
    sellCount++;
    active.splice(i, 1);
    pendingSells.set(clientId, slice);
    orders.push({ side: 'sell', symbol, qty: slice.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
  }

  // 5. No trading on warm-up batches: their orders would be rejected.
  if (state.warmingUp) return orders;

  const hasTrend = active.some((s) => s.kind === 'trend') ||
    [...pendingBuys.values()].some((p) => p.kind === 'trend');
  const hasScalp = active.some((s) => s.kind === 'scalp') ||
    [...pendingBuys.values()].some((p) => p.kind === 'scalp');

  // 6. Trend entry: a sustained 60-bar rise. A buy here ends the reply:
  //    one buy per batch keeps the cash check trivially sound.
  if (!hasTrend) {
    const rise = returnBps(TREND_BACK);
    if (rise !== null && rise >= TREND_RISE_BPS) {
      let amount = TREND_NOTIONAL;
      if (amount > state.cash) amount = state.cash;
      if (amount >= TREND_MIN_CASH && amount >= minNotional) {
        const clientId = `b${batch.seq}`;
        pendingBuys.set(clientId, { kind: 'trend', entryPrice: close, entryBar: n });
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        return orders;
      }
    }
  }

  // 7. Scalp entry: a sharp 10-bar dip, at most one scalp slice at a time.
  if (!hasScalp) {
    const dip = returnBps(SCALP_BACK);
    if (dip !== null && dip <= -SCALP_DIP_BPS) {
      if (state.cash >= SCALP_NOTIONAL && SCALP_NOTIONAL >= minNotional) {
        const clientId = `b${batch.seq}`;
        pendingBuys.set(clientId, { kind: 'scalp', entryPrice: close, entryBar: n });
        orders.push({ side: 'buy', symbol, notional_quote_units: SCALP_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
      }
    }
  }

  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const symbol = state.hello.symbols[0].symbol;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    return decide(state, batch, symbol, minNotional);
  },
});
