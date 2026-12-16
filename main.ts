// Cash-default regime hybrid -- make.fun bars-replay entry (sprint II).
//
// Wiring only: strategy.ts holds the decisions. Every bar we record OHLC,
// refresh the breadth regime, and run exit discipline on open positions.
// New entries are evaluated only every fourth scored bar, only when no
// exit fired that bar (sell proceeds land next bar anyway, and re-checking
// entries on a fresh bar keeps the book honest), and only inside the
// regime's deployment budget. A late-window guardrail forces small SOL
// rotations if activity is below the eight-trade floor. Long only,
// deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import {
  COOLDOWN_BARS, ENTRY_EVERY, MAX_POSITIONS, WINDOW_BARS,
  entrySignal, guardrailDue, regimeOf, shouldExit, viewOf,
  type BarPoint, type EntryKind, type SymbolView,
} from './strategy.ts';

const MAX_SLIPPAGE_BPS = 200; // refuse fills >2% away from the last close
const GUARD_SYMBOL = 'SOL'; // deepest pool: guardrail rotations live here
const GUARD_NOTIONAL_FRACTION = 0.05; // 5% of equity per forced rotation

interface HeldMeta {
  kind: EntryKind | 'guard';
  entrySeq: number; // scored-bar index when the buy was decided
  peakClose: number;
}

const history = new Map<string, BarPoint[]>();
const heldMeta = new Map<string, HeldMeta>();
const cooldownUntil = new Map<string, number>();
let tradesSent = 0;

function viewsOf(state: BarsState): SymbolView[] {
  const out: SymbolView[] = [];
  for (const { symbol } of state.hello.symbols) {
    const v = viewOf(symbol, history.get(symbol) ?? []);
    if (v) out.push(v);
  }
  return out;
}

function sellAll(state: BarsState, symbols: readonly string[]): OrderInput[] {
  return symbols
    .filter((s) => state.positions.has(s))
    .map((symbol) => ({
      side: 'sell' as const,
      symbol,
      qty: state.positions.get(symbol)!.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
}

await runBars({
  onBatch(state, batch) {
    // Record this bar for every symbol that printed one.
    for (const bar of batch.bars) {
      const bars = history.get(bar.symbol) ?? [];
      bars.push({ o: Number(bar.o), h: Number(bar.h), l: Number(bar.l), c: Number(bar.c) });
      history.set(bar.symbol, bars);
    }
    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars; // 0-based scored index
    const barsLeft = WINDOW_BARS - scoredSeq;
    const views = viewsOf(state);
    const viewBySymbol = new Map(views.map((v) => [v.symbol, v]));
    const info = regimeOf(views);

    // Reconcile metadata with reality: fills land a bar after decisions,
    // and the harness flatten can remove positions under us.
    for (const symbol of [...heldMeta.keys()]) {
      if (!state.positions.has(symbol)) heldMeta.delete(symbol);
    }

    // 1) Exit discipline every bar, before anything else.
    const exits: string[] = [];
    for (const [symbol, pos] of state.positions) {
      const view = viewBySymbol.get(symbol);
      const meta = heldMeta.get(symbol);
      if (!view || !meta || pos.cost <= 0n) continue;
      meta.peakClose = Math.max(meta.peakClose, view.close);
      const pnl = Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
      const held = {
        kind: meta.kind,
        heldBars: scoredSeq - meta.entrySeq,
        pnl,
        fromPeak: view.close / meta.peakClose - 1,
      };
      if (shouldExit(view, info, held)) exits.push(symbol);
    }
    if (exits.length > 0) {
      for (const symbol of exits) cooldownUntil.set(symbol, scoredSeq + COOLDOWN_BARS);
      const orders = sellAll(state, exits);
      tradesSent += orders.length;
      return orders;
    }

    // 2) Entries on the four-bar epoch, inside the regime budget.
    if (scoredSeq % ENTRY_EVERY === 0 && views.length > 0) {
      const { caps, fees } = state.hello;
      const room = Math.min(MAX_POSITIONS, caps.max_open_positions, caps.max_orders_per_bar)
        - state.positions.size;
      if (room > 0) {
        const signals = views
          .filter((v) => !state.positions.has(v.symbol))
          .filter((v) => scoredSeq >= (cooldownUntil.get(v.symbol) ?? -1))
          .map((v) => entrySignal(v, info))
          .filter((s) => s !== null)
          // Breakouts/trend first by strength, then deepest dips.
          .sort((a, b) => {
            const aDip = a.kind === 'dip' ? 1 : 0;
            const bDip = b.kind === 'dip' ? 1 : 0;
            return aDip - bDip || b.rank - a.rank;
          })
          .slice(0, room);

        const equity = Number(state.equity);
        let deployed = 0;
        for (const [symbol, pos] of state.positions) {
          deployed += Number(state.value(symbol, pos.qty));
        }
        const orders: OrderInput[] = [];
        for (const sig of signals) {
          if (deployed + sig.weight * equity > info.deployCap * equity) continue;
          const weightRoom = Number(state.weightRoom(sig.symbol));
          const notional = Math.floor(Math.min(
            sig.weight * equity,
            Number(state.cash) * 0.98,
            weightRoom,
          ));
          if (notional < Number(fees.min_notional_quote_units) || notional < 200_000_000) continue;
          orders.push({
            side: 'buy',
            symbol: sig.symbol,
            notional_quote_units: BigInt(notional),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          heldMeta.set(sig.symbol, {
            kind: sig.kind,
            entrySeq: scoredSeq,
            peakClose: viewBySymbol.get(sig.symbol)!.close,
          });
          deployed += notional;
        }
        if (orders.length > 0) {
          tradesSent += orders.length;
          return orders;
        }
      }
    }

    // 3) Guardrail: never finish below the trade floor for lack of trying.
    if (guardrailDue(tradesSent, barsLeft)) {
      if (state.positions.has(GUARD_SYMBOL)) {
        const orders = sellAll(state, [GUARD_SYMBOL]);
        tradesSent += orders.length;
        return orders;
      }
      const notional = BigInt(Math.floor(Number(state.equity) * GUARD_NOTIONAL_FRACTION));
      if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional < state.cash) {
        heldMeta.set(GUARD_SYMBOL, {
          kind: 'guard',
          entrySeq: scoredSeq,
          peakClose: viewBySymbol.get(GUARD_SYMBOL)?.close ?? 0,
        });
        tradesSent += 1;
        return [{
          side: 'buy',
          symbol: GUARD_SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }];
      }
    }

    return [];
  },
});
