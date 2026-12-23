// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 harness.
//
// Strategy (deterministic, offline, no randomness, no clock, no network):
//   - Every 12 bars (after a 12-bar warm-up of history) each symbol in the
//     hello universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) is
//     scored from its hourly closes only:
//         score = 0.5 * return_6h + 1.0 * return_12h
//               + 0.5 * (mean_6h / mean_12h - 1)          // trend tilt
//               + max(0, -(close / mean_12h - 1))          // dip bonus,
//                   only when the 3h return is already positive (a bounce,
//                   not a falling knife)
//   - The bot holds the top 4 positive-score symbols when at least 3 symbols
//     score positive (broad strength); in weak breadth it holds at most the
//     top 2, and it holds nothing at all when no score is positive, so a
//     falling market leaves it in cash instead of riding buy-and-hold down.
//   - Position sizing is volatility-aware: each name is capped at 25% of
//     equity (the harness weight cap), scaled down toward 21% as its 12h
//     hourly volatility rises above 0.8%.
//   - Risk exits are checked every bar, not just at rebalances: a position
//     down 5% from its entry close is sold (stop-loss), and once a position
//     has been up 4% a 2.5% pullback from its peak close sells it
//     (trailing take-profit).
//   - Sells and the buys they fund are sent on consecutive bars, because a
//     sell's proceeds only land at the next open and cannot fund a buy in
//     the same reply.
//   - Guardrail insurance: if fewer than 10 orders have been sent by scored
//     bar 42, rebalances force-hold the top 2 symbols at a small 8% cap so
//     the minimum-trades guardrail is met even in a quiet window.
//
// The same input bars always produce the same orders: all state derives
// from the hello message and the bar closes, ties break by symbol name,
// and nothing reads the clock, the network, or a random source.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WARMUP_BARS = 12; // history needed before the first score
const REBALANCE_EVERY = 12; // bars between rotations
const TOP_K = 4; // names held when breadth is strong
const WEAK_K = 2; // names held when breadth is weak
const STRONG_BREADTH = 3; // positive scores needed for TOP_K
const STOP_LOSS = 0.05; // sell at -5% from entry close
const TRAIL_ARM = 0.04; // trailing exit arms after +4%
const TRAIL_GIVEBACK = 0.025; // ...and fires on a 2.5% pullback from peak
const MAX_CAP = 0.25; // per-name cap, fraction of equity
const VOL_REF = 0.008; // hourly vol at which the cap starts shrinking
const MIN_CAP_FACTOR = 0.85; // cap never below 85% of MAX_CAP (i.e. ~21%)
const FORCE_AFTER_BAR = 42; // scored bar by which trades are guaranteed
const FORCE_MIN_ORDERS = 10;
const FORCE_CAP = 0.08;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol, normalized by its first close (scale-free). */
const closes = new Map<string, number[]>();
const firstClose = new Map<string, bigint>();
/** Entry close and peak close per held symbol, for the risk exits. */
const entryClose = new Map<string, number>();
const peakClose = new Map<string, number>();
/** Symbols to buy on the next bar, chosen when sells were sent. */
let pendingBuys: { symbols: string[]; cap: number } | null = null;
let ordersSent = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

/** Score every symbol with at least 13 closes; best first, name breaks ties. */
function rank(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const c = closes.get(symbol) ?? [];
    if (c.length < 13) continue;
    const last = c[c.length - 1];
    const r3 = last / c[c.length - 4] - 1;
    const r6 = last / c[c.length - 7] - 1;
    const r12 = last / c[c.length - 13] - 1;
    const mean6 = mean(c.slice(-6));
    const mean12 = mean(c.slice(-12));
    const trend = mean6 / mean12 - 1;
    const dip = last / mean12 - 1;
    const bounce = r3 > 0 ? Math.max(0, -dip) : 0;
    const score = 0.5 * r6 + 1.0 * r12 + 0.5 * trend + bounce;
    const rets: number[] = [];
    for (let i = c.length - 12; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
    const m = mean(rets);
    const vol = Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
    out.push({ symbol, score, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Per-name spend cap as a fraction of equity, shrunk for high volatility. */
function capFor(vol: number): number {
  const factor = Math.min(1, Math.max(MIN_CAP_FACTOR, VOL_REF / Math.max(vol, 1e-9)));
  return MAX_CAP * factor;
}

function buildBuys(state: BarsState, symbols: string[], cap: number, vols: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const symbol of symbols) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (state.positions.has(symbol) || state.close(symbol) === null) continue;
    if (state.positions.size + orders.length >= state.hello.caps.max_open_positions) break;
    const frac = Math.min(cap, capFor(vols.get(symbol) ?? VOL_REF));
    let spend = (state.equity * BigInt(Math.round(frac * 10_000))) / 10_000n;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    const cashCap = (cashLeft * 99n) / 100n;
    if (spend > cashCap) spend = cashCap;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record closes (normalized) for every priced symbol.
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      if (!firstClose.has(symbol)) firstClose.set(symbol, close);
      const hist = closes.get(symbol) ?? [];
      hist.push(Number(close) / Number(firstClose.get(symbol)!));
      closes.set(symbol, hist);
    }
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars; // scored bar index
    const lastClose = (s: string) => {
      const c = closes.get(s) ?? [];
      return c.length ? c[c.length - 1] : null;
    };

    // Track entry/peak closes for held positions; forget closed ones.
    for (const symbol of [...entryClose.keys()]) {
      if (!state.positions.has(symbol)) {
        entryClose.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    for (const symbol of state.positions.keys()) {
      const px = lastClose(symbol);
      if (px === null) continue;
      if (!entryClose.has(symbol)) {
        entryClose.set(symbol, px);
        peakClose.set(symbol, px);
      } else if (px > (peakClose.get(symbol) ?? px)) {
        peakClose.set(symbol, px);
      }
    }

    // Hourly risk exits: stop-loss and trailing take-profit.
    const sellSet = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const px = lastClose(symbol);
      const entry = entryClose.get(symbol);
      const peak = peakClose.get(symbol);
      if (px === null || entry === undefined || peak === undefined) continue;
      if (px / entry - 1 <= -STOP_LOSS) sellSet.add(symbol);
      else if (peak / entry - 1 >= TRAIL_ARM && px / peak - 1 <= -TRAIL_GIVEBACK) sellSet.add(symbol);
    }

    const warmEff = Math.max(0, WARMUP_BARS - state.warmupBars);
    const isRebalance = rel >= warmEff && (rel - warmEff) % REBALANCE_EVERY === 0;
    let desired: string[] | null = null;
    let desiredCap = MAX_CAP;
    const vols = new Map<string, number>();
    if (isRebalance) {
      const ranked = rank(state);
      for (const r of ranked) vols.set(r.symbol, r.vol);
      const breadth = ranked.filter((r) => r.score > 0).length;
      const k = breadth >= STRONG_BREADTH ? TOP_K : WEAK_K;
      desired = ranked.slice(0, k).filter((r) => r.score > 0).map((r) => r.symbol);
      if (rel >= FORCE_AFTER_BAR && ordersSent < FORCE_MIN_ORDERS && desired.length === 0) {
        // Quiet window: force small holdings so the trade-count guardrail
        // is met; the risk exits still apply to these positions.
        desired = ranked.slice(0, WEAK_K).map((r) => r.symbol);
        desiredCap = FORCE_CAP;
      }
      for (const symbol of state.positions.keys()) {
        if (!desired.includes(symbol)) sellSet.add(symbol);
      }
    }

    const sells: OrderInput[] = [...sellSet]
      .filter((s) => state.positions.has(s))
      .sort()
      .map((symbol) => ({
        side: 'sell' as const,
        symbol,
        qty: state.positions.get(symbol)!.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));

    let orders: OrderInput[] = [];
    if (sells.length > 0) {
      // Buys funded by these sells go out next bar, once proceeds land.
      if (desired !== null) pendingBuys = { symbols: desired, cap: desiredCap };
      orders = sells;
    } else if (pendingBuys !== null) {
      const ranked = rank(state);
      for (const r of ranked) vols.set(r.symbol, r.vol);
      orders = buildBuys(state, pendingBuys.symbols, pendingBuys.cap, vols);
      pendingBuys = null;
    } else if (desired !== null) {
      orders = buildBuys(state, desired, desiredCap, vols);
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
