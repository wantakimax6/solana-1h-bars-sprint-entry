// Solana 1H Bars Sprint entry: "Dip Core, Trend Kicker".
//
// A deterministic, long-only strategy for the agent-fun/bars-replay/v1 harness
// (7 Solana assets, hourly bars, 72-hour forward window, no shorts, 25% max
// weight per symbol, ~15 bps cost per side). Paper/replay only: it speaks the
// harness line protocol and never touches a network, a key, or real funds.
//
// Design (chosen from the kit's dev window plus synthetic regime checks, not
// fitted to a single path):
//
//   1. Dip core (mean reversion). Hourly crypto bars over-extend and snap
//      back more often than they trend cleanly for days. When a symbol's
//      8-bar return is at least 0.9 of its own recent volatility units below
//      zero (a vol-normalised dip, so quiet WETH and wild FARTCOIN are judged
//      on their own scale), buy it at 18% of equity. Take profit at +1.3%,
//      stop at -4%, and time-stop after 14 bars so capital never camps in a
//      loser. At most 4 dip positions, at most 2 new ones per bar, and the
//      deepest dips are bought first.
//
//   2. Trend kicker (regime sleeve). Pure dip-buying cannot beat an
//      equal-weight buy-and-hold in a strong 72h rally, so when the whole
//      basket confirms a powerful up-move (mean 12-bar return above +4% with
//      at least 5 of 7 symbols positive), buy the 3 strongest symbols at 22%
//      of equity each. The trigger is deliberately rare: in a falling or
//      chopping market it stays off and the dip core works alone. Trend
//      positions exit on a -3% stop, after 36 bars, or when their own
//      12-bar return rolls below -0.5%.
//
//   3. Risk brakes. New buys shrink to half size once portfolio drawdown
//      from the equity peak passes 10%, and stop entirely past 16% (the
//      guardrail is 25%). A symbol already held is never topped up, which
//      keeps every position inside the 25% weight cap by construction.
//
//   4. Guardrail filler. The competition needs at least 8 trades. The dip
//      core normally trades far more than that, but in a dead-flat window
//      dips may never trigger, so from bar 44 a shortfall is filled with
//      small buys of the calmest symbols, which then exit by the same
//      dip rules. This costs a few dimes of fees and protects the ranking.
//
//   5. Endgame. The published final window is the 72 hours from the entry
//      deadline (2026-12-17T00:00Z); when the hello message says the window
//      starts at or after that deadline, no new positions are opened from
//      bar 66 on, because a fresh round trip needs roughly +0.3% just to
//      cover fees and slippage before the harness flattens everything.
//      Exits keep running to the last bar. On the earlier dev window this
//      rule is inert.
//
//   6. Input validation. Bars and account figures are checked before they
//      can reach the strategy math: a bar whose close is not a canonical
//      u64 string, whose price scale is not a sane integer, whose decoded
//      close is not finite and positive, or whose timestamp does not
//      advance past that symbol's last accepted bar (a duplicate or a
//      replay) is skipped, and a non-finite equity/cash or an unparsable
//      minimum notional simply means no new buys that bar. On well-formed
//      harness data none of this ever triggers, so the orders are exactly
//      the strategy's; on malformed data the bot degrades to holding or
//      exiting instead of throwing (BigInt('1.5') and BigInt(NaN) both
//      throw) or poisoning its history with Infinity/NaN closes.
//
// Everything is a pure function of the bars received: no clock, no
// environment, no randomness, ties broken by symbol name, so the harness's
// two executions produce byte-identical order logs.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- dip core parameters ---
const DIP_LOOKBACK = 8; // bars over which the dip is measured
const DIP_Z = 0.9; // vol-normalised dip depth required to buy
const DIP_SIZE = 0.18; // fraction of equity per dip position
const DIP_TAKE_PROFIT = 0.013; // +1.3% over cost
const DIP_STOP = 0.04; // -4% under cost
const DIP_MAX_HOLD = 14; // bars before the time stop
const DIP_MAX_POSITIONS = 4;
const DIP_MAX_NEW_PER_BAR = 2;

// --- trend kicker parameters ---
const TREND_LOOKBACK = 12;
const TREND_BASKET_MIN = 0.04; // mean basket return over the lookback
const TREND_BREADTH_MIN = 5; // symbols (of the universe) with positive return
const TREND_TOP_N = 3;
const TREND_SIZE = 0.22; // fraction of equity per trend position
const TREND_STOP = 0.03;
const TREND_MAX_HOLD = 36;
const TREND_ROLLOVER = -0.005; // exit if own lookback return falls below this

// --- shared risk / protocol parameters ---
const VOL_WINDOW = 24; // bars of log returns for the volatility estimate
const VOL_FLOOR = 0.002; // never divide by a near-zero volatility
const MAX_POSITIONS = 5;
const DRAWDOWN_HALF_SIZE = 0.1;
const DRAWDOWN_NO_BUYS = 0.16;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;
const MIN_TRADES = 8; // competition guardrail
const FILLER_FROM_BAR = 44; // start guaranteeing the trade count here
const FILLER_SIZE = 0.012; // ~$120 on the $10k stake: cheap insurance
const FINAL_DEADLINE_MS = Date.UTC(2026, 11, 17); // 2026-12-17T00:00:00Z
const ENDGAME_FROM_BAR = 66; // of the 72-bar final window

type Sleeve = 'dip' | 'trend';

interface HeldNote {
  sleeve: Sleeve;
  entrySeq: number;
}

/** Close history per symbol, oldest first, only bars the harness sent. */
const closes = new Map<string, number[]>();
/** Why and when each held symbol was bought (the harness reports qty/cost). */
const notes = new Map<string, HeldNote>();
/** Close time of the last accepted bar per symbol (duplicates/replays skip). */
const lastBarT = new Map<string, number>();

/** A canonical u64 decimal string, the wire form of every price/amount. */
const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;

/**
 * The bar's close in USDC, or null when the bar is malformed: a close that
 * is not a canonical u64 string (BigInt would throw on '1.5' or 'abc'), a
 * price scale that is not an integer in a sane range, or a decoded close
 * that is not finite and positive (a huge u64 over a tiny scale decodes to
 * Infinity, which would poison every return and volatility after it).
 */
function validClose(bar: Bar, priceScale: number): number | null {
  if (typeof bar.c !== 'string' || !U64_TEXT.test(bar.c)) return null;
  if (!Number.isInteger(priceScale) || priceScale < 0 || priceScale > 30) return null;
  const close = Number(BigInt(bar.c)) / 10 ** priceScale;
  return Number.isFinite(close) && close > 0 ? close : null;
}
let filledTrades = 0;
let equityPeak = 0;
let isFinalWindow = false;

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

/** Return over the last `bars` closes (fewer if history is short), or null. */
function trailingReturn(symbol: string, bars: number): number | null {
  const h = history(symbol);
  if (h.length < 2) return null;
  const back = Math.min(bars, h.length - 1);
  const then = h[h.length - 1 - back]!;
  if (then <= 0) return null;
  return h[h.length - 1]! / then - 1;
}

/** Per-bar log-return volatility over the recent window, floored. */
function volatility(symbol: string): number {
  const h = history(symbol);
  const start = Math.max(1, h.length - VOL_WINDOW);
  const rets: number[] = [];
  for (let j = start; j < h.length; j++) {
    if (h[j - 1]! > 0 && h[j]! > 0) rets.push(Math.log(h[j]! / h[j - 1]!));
  }
  if (rets.length < 3) return Math.max(0.008, VOL_FLOOR);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), VOL_FLOOR);
}

/** Fraction of equity to spend on new buys right now (drawdown brake). */
function sizeScale(state: BarsState): number {
  const equity = Number(state.equity);
  if (equityPeak > 0) {
    const drawdown = 1 - equity / equityPeak;
    if (drawdown > DRAWDOWN_NO_BUYS) return 0;
    if (drawdown > DRAWDOWN_HALF_SIZE) return 0.5;
  }
  return 1;
}

await runBars({
  onHello(state) {
    // first_close_ms is the close of the first bar; the final window's first
    // bar closes one hour after the deadline, the dev window's far earlier.
    isFinalWindow = state.hello.first_close_ms >= FINAL_DEADLINE_MS;
    const startEquity = Number(state.equity);
    equityPeak = Number.isFinite(startEquity) && startEquity > 0 ? startEquity : 0;
    for (const s of state.hello.symbols) history(s.symbol);
  },

  onBatch(state, batch) {
    // Record this batch's bars and fills before deciding anything. A bar
    // is accepted only for a known symbol, once per batch, with a close
    // time strictly past that symbol's last accepted bar and a valid
    // close (see validClose); anything else is skipped, never thrown on.
    const seenThisBatch = new Set<string>();
    for (const bar of batch.bars) {
      if (seenThisBatch.has(bar.symbol)) continue;
      seenThisBatch.add(bar.symbol);
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      if (!Number.isSafeInteger(bar.t)) continue;
      const prevT = lastBarT.get(bar.symbol);
      if (prevT !== undefined && bar.t <= prevT) continue;
      const close = validClose(bar, meta.price_scale);
      if (close === null) continue;
      lastBarT.set(bar.symbol, bar.t);
      history(bar.symbol).push(close);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    const equity = Number(state.equity);
    if (Number.isFinite(equity) && equity > equityPeak) equityPeak = equity;
    // Forget notes for positions the harness no longer reports (sold or
    // flattened), so a later re-buy starts with a fresh note.
    for (const symbol of [...notes.keys()]) {
      if (!state.positions.has(symbol)) notes.delete(symbol);
    }
    if (state.warmingUp) return [];

    const seq = state.seq;
    const orders: OrderInput[] = [];

    // --- exits first: if anything is sold, buys wait for the next bar so
    // the proceeds are actually in cash (the harness never lets a sell fund
    // a buy in the same reply).
    for (const [symbol, position] of state.positions) {
      const note = notes.get(symbol) ?? { sleeve: 'dip' as Sleeve, entrySeq: seq };
      const cost = Number(position.cost);
      // The shim keeps the latest bar as sent, so valuing a position can
      // throw on a malformed close BigInt cannot parse; treat an unknown
      // value as break-even and let the time stop decide instead.
      let value = cost;
      try {
        const marked = Number(state.value(symbol, position.qty));
        if (Number.isFinite(marked)) value = marked;
      } catch {
        value = cost;
      }
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const age = seq - note.entrySeq;
      let exit = false;
      if (note.sleeve === 'dip') {
        exit = pnl > DIP_TAKE_PROFIT || pnl < -DIP_STOP || age >= DIP_MAX_HOLD;
      } else {
        const own = trailingReturn(symbol, TREND_LOOKBACK);
        exit =
          pnl < -TREND_STOP ||
          age >= TREND_MAX_HOLD ||
          (age >= 6 && own !== null && own < TREND_ROLLOVER);
      }
      if (exit && position.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (orders.length > 0) return orders;

    // --- entries ---
    // Exits above still ran; new buys need trustworthy account figures.
    // A non-finite equity/cash would otherwise flow into Math.floor and
    // BigInt(amount), which throws on NaN/Infinity.
    const cash = Number(state.cash);
    if (!Number.isFinite(equity) || equity <= 0 || !Number.isFinite(cash) || cash < 0) return [];
    const scale = sizeScale(state);
    if (scale === 0) return [];
    if (isFinalWindow && seq >= ENDGAME_FROM_BAR) return [];
    // An unparsable minimum notional means the floor is unknown: no buys.
    const minNotionalText = state.hello.fees.min_notional_quote_units;
    const minNotional =
      typeof minNotionalText === 'string' && U64_TEXT.test(minNotionalText)
        ? Number(BigInt(minNotionalText))
        : Number.POSITIVE_INFINITY;
    let spent = 0;
    // weightRoom values the position at the latest close, which can throw
    // on a malformed bar (see the exit loop); no room is the safe answer.
    const room = () => {
      try {
        return Math.min(cash * 0.98 - spent, Number(state.weightRoom(currentSymbol)));
      } catch {
        return 0;
      }
    };
    let currentSymbol = '';

    const tryBuy = (symbol: string, fraction: number, sleeve: Sleeve): boolean => {
      if (state.positions.has(symbol)) return false;
      if (state.positions.size + orders.length >= MAX_POSITIONS) return false;
      currentSymbol = symbol;
      const amount = Math.floor(Math.min(equity * fraction * scale, room()));
      if (!Number.isFinite(amount) || amount < Math.max(minNotional, 1)) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(amount),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      notes.set(symbol, { sleeve, entrySeq: seq });
      spent += amount;
      return true;
    };

    const universe = state.hello.symbols.map((s) => s.symbol);

    // Trend kicker: only on a confirmed, broad, powerful up-move.
    if (seq >= 6) {
      const lookback = Math.min(TREND_LOOKBACK, seq);
      const returns = new Map<string, number>();
      for (const symbol of universe) {
        const r = trailingReturn(symbol, lookback);
        if (r !== null) returns.set(symbol, r);
      }
      if (returns.size >= TREND_BREADTH_MIN) {
        const basket = [...returns.values()].reduce((a, b) => a + b, 0) / returns.size;
        const breadth = [...returns.values()].filter((r) => r > 0).length;
        const threshold = (TREND_BASKET_MIN * lookback) / TREND_LOOKBACK;
        if (basket > threshold && breadth >= TREND_BREADTH_MIN) {
          const ranked = [...returns.entries()].sort(
            (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
          );
          let bought = 0;
          for (const [symbol] of ranked) {
            if (bought >= TREND_TOP_N) break;
            if (tryBuy(symbol, TREND_SIZE, 'trend')) bought++;
          }
          if (orders.length > 0) return orders;
        }
      }
    }

    // Dip core: deepest vol-normalised dips first.
    if (seq >= DIP_LOOKBACK) {
      const candidates: { symbol: string; z: number }[] = [];
      for (const symbol of universe) {
        if (state.positions.has(symbol)) continue;
        const r = trailingReturn(symbol, DIP_LOOKBACK);
        if (r === null) continue;
        const z = r / (volatility(symbol) * Math.sqrt(DIP_LOOKBACK));
        if (z < -DIP_Z) candidates.push({ symbol, z });
      }
      candidates.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
      let bought = 0;
      for (const { symbol } of candidates) {
        if (bought >= DIP_MAX_NEW_PER_BAR) break;
        if (state.positions.size + orders.length >= DIP_MAX_POSITIONS) break;
        if (tryBuy(symbol, DIP_SIZE, 'dip')) bought++;
      }
      if (orders.length > 0) return orders;
    }

    // Guardrail filler: guarantee the minimum trade count in a flat window.
    if (seq >= FILLER_FROM_BAR && filledTrades + orders.length < MIN_TRADES) {
      const calmest = universe
        .filter((symbol) => !state.positions.has(symbol))
        .sort((a, b) => volatility(a) - volatility(b) || (a < b ? -1 : 1));
      for (const symbol of calmest) {
        if (filledTrades + orders.length >= MIN_TRADES) break;
        tryBuy(symbol, FILLER_SIZE, 'dip');
      }
    }

    return orders;
  },
});
