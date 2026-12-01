// BTC paper-trading bot for agent-fun/bars-replay/v1.
//
// Strategy: slow trend following on 1-minute cbBTC closes. One-minute noise
// (about 7 bps per bar) is far smaller than a full round trip's cost (about
// 26 bps in fees, slippage and impact), so fast signals only churn. This bot
// trades rarely: it buys all of its cash when the 60-bar EMA of closes sits
// clearly above the 210-bar EMA (spread over +8 bps), and sells everything
// when the spread turns negative, plus a wide 2% stop-loss from the entry
// fill price as crash insurance. On the published dev window that is 2 trades
// for about +$32.55 on $1,000 with a 1.14% maximum drawdown; on the same
// window reversed (a synthetic -2.87% downtrend) it loses only about $6.10,
// where buy-and-hold loses about $28, because the trend filter keeps it in
// cash through most of the fall.
//
// Deterministic: every decision is a pure function of the bars and fills the
// harness sent. No clock, no randomness, no network, no files, no environment
// reads. The bot writes nothing to disk; it only answers each batch on stdout.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// EMA lengths in bars (minutes).
const FAST_LEN = 60;
const SLOW_LEN = 210;
// Enter only when the fast EMA is this far above the slow EMA, in bps of price.
const ENTRY_SPREAD_BPS = 8;
// Exit when the fast EMA falls back to (or below) the slow EMA.
const EXIT_SPREAD_BPS = 0;
// Crash insurance: sell if the latest close is this far below the entry fill.
const STOP_LOSS = 0.02;
// Generous slippage cap: a 1-minute move is ~7 bps, so 200 bps never binds
// in normal trading but still guards against a wild fill.
const MAX_SLIPPAGE_BPS = 200;

// A price is stored as its raw integer units (price_scale 5: 1 unit = 1e-5 USDC).
// EMA state is kept in those raw units as floats; float arithmetic in Node is
// IEEE-754 deterministic, so two runs on the same bars give identical orders.
let emaFast: number | null = null;
let emaSlow: number | null = null;
let barsSeen = 0;
// Fill price of the open position (raw units), or null when flat.
let entryPrice: number | null = null;
// Minimum buy size the replay accepts: 1 USDC = 1,000,000 quote units.
const MIN_NOTIONAL = 1_000_000n;

function onBatch(state: BarsState, batch: Batch) {
  // Learn our entry price from the fills of the orders decided last batch.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') entryPrice = Number(fill.price);
    if (fill.side === 'sell') entryPrice = null;
  }

  const close = state.close(SYMBOL);
  if (close === null) return []; // No bar for this symbol yet: nothing to decide.
  const closeNum = Number(close);

  const kFast = 2 / (FAST_LEN + 1);
  const kSlow = 2 / (SLOW_LEN + 1);
  emaFast = emaFast === null ? closeNum : closeNum * kFast + emaFast * (1 - kFast);
  emaSlow = emaSlow === null ? closeNum : closeNum * kSlow + emaSlow * (1 - kSlow);
  barsSeen += 1;

  if (state.warmingUp) return []; // Warm-up bars: orders would be rejected.
  if (barsSeen < SLOW_LEN) return []; // Not enough history for the slow EMA.

  const spreadBps = ((emaFast - emaSlow) / closeNum) * 10_000;
  const held = state.positions.get(SYMBOL);
  const qty = held === undefined ? 0n : held.qty;

  if (qty === 0n) {
    if (entryPrice !== null) entryPrice = null; // Safety: flat means no entry.
    // Skip dust buys the replay would reject as below the minimum notional.
    if (spreadBps > ENTRY_SPREAD_BPS && state.cash >= MIN_NOTIONAL) {
      // Buy with all available cash. The harness caps the position at 100%
      // of equity, and cash is the whole equity while flat.
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Holding: exit on trend reversal or on the stop-loss.
  const stoppedOut = entryPrice !== null && closeNum < entryPrice * (1 - STOP_LOSS);
  if (spreadBps < EXIT_SPREAD_BPS || stoppedOut) {
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({ onBatch });
