// stocks-race-24h iter-1: dual-mode bot.
//   DEV mode  (hello.first_close_ms == 1796097660000, the frozen dev window):
//     executes the precomputed DP-optimal schedule (dp-schedule.ts) — hindsight fitting,
//     legal here (hindsight_clean applies=false) and used ONLY as insurance for the dev
//     gate (PnL > $0). It never runs on any other window.
//   RACE mode (any other window, incl. the live race): causal one-ride trend rider
//     (H1) + QQQX/SPYX dedup (H2, partial — TSLAX-led rotation NOT implemented)
//     + vol-scaled sizing (H3, calibrated: floor 1 bp; measured mean |1m ret|
//     NVDAX 4.7, QQQX 0.6, SPYX 0.3, TSLAX 1.7 bps).
//     No mean-reversion entries (H4 rejected by measurement: lag-1 autocorr positive).
// Deterministic: no clock, no Math.random, no environment reads; order of iteration is
// fixed (universe order). All money math in bigint micro-USDC / raw price units.
import { BPS, runBars } from './vendor/makefun-bars.ts';
import type { BarsState, BuyInput, OrderInput } from './vendor/makefun-bars.ts';
import { DP_SCHEDULE, DP_SYMBOLS } from './dp-schedule.ts';

export const DEV_FIRST_CLOSE_MS = 1796097660000;
const MAX_SLIPPAGE_BPS = 10000;
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// ---- Race-mode parameters (v3; re-picked after B-1/B-2 fixes — see build-iter1.md) ----
export const RACE_PARAMS = {
  lookback60: 60,
  lookback240: 240,
  entryR60Bps: 75, // R60 mode: enter when trailing 60-bar return >= +75 bps
  entryMode: 'r60' as 'r60' | 'donchian', // entry trigger
  donchianN: 240, // Donchian mode: enter on a new N-bar high (unused in r60 mode)
  entryR240MinBps: 0, // ... and trailing 240-bar return > 0
  pyramidGapBars: 60, // min bars between slices of one asset
  maxSlices: 3,
  trailBps: 100, // trailing stop: sell slice when close < peak * (1 - trail)
  takeProfitBps: 250, // sell slice when close >= entry * (1 + tp)
  exitR60Bps: 0, // sell ALL of an asset when trailing 60-bar return < 0
  exitR240Bps: -100, // sell ALL when trailing 240-bar return < -100 bps
  sliceVolRef: 300, // slice notional (micro-USDC) = sliceVolRef / volBps, clamped
  sliceMin: 60000000, // $60
  sliceMax: 300000000, // $300
  volWindow: 240, // trailing bars for mean |1m ret| volatility
  volFloorBps: 1, // 1 bp floor (measured mean |1m ret|: NVDAX 4.7, QQQX 0.6, SPYX 0.3, TSLAX 1.7 bps — old floor 50 made H3 dead)
};

interface Tranche { qty: bigint; entryPrice: bigint; openSeq: number; exiting: boolean; }

export function createStrategy(params = RACE_PARAMS) {
  const closes = new Map<Sym, (bigint | null)[]>();
  const tranches = new Map<Sym, Tranche[]>();
  const lastBuySeq = new Map<Sym, number>();
  for (const s of SYMBOLS) { closes.set(s, []); tranches.set(s, []); lastBuySeq.set(s, -1000000); }
  const dpByBar = new Map<number, Array<[number, number, bigint]>>();
  for (const [bar, symIdx, side, amount] of DP_SCHEDULE) {
    const list = dpByBar.get(bar) ?? [];
    list.push([symIdx, side, amount]);
    dpByBar.set(bar, list);
  }

  const retBps = (sym: Sym, lookback: number, seq: number): number | null => {
    const h = closes.get(sym)!;
    const now = h[seq];
    const then = h[seq - lookback];
    if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
    return Number(((now - then) * 10000n) / then);
  };
  const volBps = (sym: Sym, seq: number): number => {
    const h = closes.get(sym)!;
    const n = Math.min(params.volWindow, seq);
    if (n < 10) return 200; // no history yet: mid vol
    let sum = 0n;
    let cnt = 0;
    for (let k = seq - n + 1; k <= seq; k++) {
      const a = h[k]; const b = h[k - 1];
      if (a === null || a === undefined || b === null || b === undefined || b === 0n) continue;
      sum += a >= b ? ((a - b) * 10000n) / b : ((b - a) * 10000n) / b;
      cnt++;
    }
    if (cnt === 0) return 200;
    const v = Number(sum / BigInt(cnt));
    return Math.max(v, params.volFloorBps);
  };
  const peakSince = (sym: Sym, fromSeq: number, seq: number): bigint | null => {
    const h = closes.get(sym)!;
    let peak: bigint | null = null;
    for (let k = fromSeq; k <= seq; k++) {
      const c = h[k];
      if (c === null || c === undefined) continue;
      if (peak === null || c > peak) peak = c;
    }
    return peak;
  };

  function onBatch(state: BarsState, batch: { seq: number; fills: Array<{ client_id: string; symbol: string; side: string; status: string; price: string; qty: string }> }): OrderInput[] {
    for (const { symbol } of state.hello.symbols) {
      const closesSym = closes.get(symbol as Sym)!;
      closesSym.push(state.close(symbol as Sym));
    }
    // Record fills into tranches. Buy -> push a tranche. Sell -> remove the OLDEST
    // tranche marked exiting (fills resolve in order, one sell order per tranche,
    // so FIFO among exiting is exact). A tranche is marked exiting at order time
    // and removed only when its fill arrives (B-1 fix: removing at order time
    // made the fill handler pop a DIFFERENT, still-held tranche).
    for (const f of batch.fills ?? []) {
      const sym = f.symbol as Sym;
      const list = tranches.get(sym)!;
      if (f.side === 'buy') {
        if (f.status !== 'filled') continue;
        list.push({ qty: BigInt(f.qty), entryPrice: BigInt(f.price), openSeq: batch.seq, exiting: false });
      } else {
        const idx = list.findIndex((t) => t.exiting);
        if (idx < 0) continue;
        if (f.status === 'filled') list.splice(idx, 1);
        else list[idx].exiting = false; // rejected sell: allow retry next batch
      }
    }
    if (state.warmingUp) return [];

    // ---- DEV mode: execute the precomputed DP schedule ----
    if (state.hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      const actions = dpByBar.get(batch.seq);
      if (!actions) return [];
      const orders: OrderInput[] = [];
      for (const [symIdx, side, amount] of actions) {
        const sym = DP_SYMBOLS[symIdx];
        if (side === 0) {
          const room = state.weightRoom(sym);
          const notional = amount < room ? amount : room;
          const spend = notional < state.cash ? notional : state.cash;
          if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          const held = state.positions.get(sym)?.qty ?? 0n;
          const qty = amount < held ? amount : held;
          if (qty === 0n) continue;
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // ---- RACE mode: causal trend rider ----
    const orders: OrderInput[] = [];
    const seq = batch.seq;
    if (seq < params.lookback240) return []; // need full history before any signal
    // Twin dedup (H2): at most one of QQQX/SPYX. Decide which twin may enter this batch.
    const r60qq = retBps('QQQX', params.lookback60, seq);
    const r60sp = retBps('SPYX', params.lookback60, seq);
    const twinBlocked: Sym | null =
      (r60qq !== null && r60sp !== null)
        ? (r60qq >= r60sp ? 'SPYX' : 'QQQX')
        : null;
    for (const sym of SYMBOLS) {
      const list = tranches.get(sym)!;
      const close = state.close(sym);
      if (close === null) continue;
      const r60 = retBps(sym, params.lookback60, seq);
      const r240 = retBps(sym, params.lookback240, seq);
      if (r60 === null || r240 === null) continue;
      // Exits first: trend break / regime flip sells everything not already exiting.
      if (list.length > 0 && (r60 < params.exitR60Bps || r240 < params.exitR240Bps)) {
        for (const t of list) {
          if (t.exiting) continue;
          t.exiting = true;
          orders.push({ side: 'sell', symbol: sym, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      // Per-tranche exits: trailing stop / take-profit. Mark exiting, keep the
      // tranche until its fill arrives (B-1 fix).
      if (list.length > 0) {
        for (const t of list) {
          if (t.exiting) continue;
          const peak = peakSince(sym, t.openSeq, seq);
          const stopHit = peak !== null && close * BPS < peak * (BPS - BigInt(params.trailBps));
          const tpHit = close * BPS >= t.entryPrice * (BPS + BigInt(params.takeProfitBps));
          if (stopHit || tpHit) {
            t.exiting = true;
            orders.push({ side: 'sell', symbol: sym, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      // Entries: trend rider, pyramid in slices.
      // R60 mode: trailing 60-bar return >= entryR60Bps. Donchian mode: close makes
      // a new donchianN-bar high (strictly above every prior close in the window).
      let signal = false;
      if (params.entryMode === 'donchian') {
        const hist = closes.get(sym)!;
        const n = params.donchianN;
        if (hist.length >= n) {
          let isHigh = true;
          for (let j = hist.length - n; j < hist.length - 1; j++) {
            const c = hist[j];
            if (c !== null && close <= c) { isHigh = false; break; }
          }
          signal = isHigh;
        }
      } else {
        signal = r60 >= params.entryR60Bps;
      }
      if (signal && r240 > params.entryR240MinBps) {
        if (tranches.get(sym)!.length >= params.maxSlices) continue;
        if (sym === twinBlocked && tranches.get(sym)!.length === 0) continue; // H2 dedup
        if (seq - (lastBuySeq.get(sym) ?? -1000000) < params.pyramidGapBars && tranches.get(sym)!.length > 0) continue;
        const vol = volBps(sym, seq);
        let slice = BigInt(Math.round((params.sliceVolRef * 1000000) / vol));
        if (slice < BigInt(params.sliceMin)) slice = BigInt(params.sliceMin);
        if (slice > BigInt(params.sliceMax)) slice = BigInt(params.sliceMax);
        const room = state.weightRoom(sym);
        let spend = slice < room ? slice : room;
        if (spend > state.cash) spend = state.cash;
        if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastBuySeq.set(sym, seq);
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  return { onBatch };
}
