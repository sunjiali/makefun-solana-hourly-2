// Regime-gated dip / breakout / trend hybrid for hourly Solana bars.
//
// Design intent, in one paragraph: cash is the default position. A market
// breadth gauge (how many of the seven symbols sit above their 24h mean,
// plus the median 12h return) sorts each bar into risk-on / neutral /
// risk-off, and that regime caps both total deployment and single-name
// weight, so full size only happens when the whole complex is trending.
// Inside that budget three entry flavours compete: oversold mean-reversion
// dips (deep z-score, washed-out RSI, first green close, longer trend not
// in free-fall), Donchian range breakouts confirmed by the moving-average
// stack, and — only in risk-on — plain trend participation in names that
// are already working but not yet stretched. Position size comes from ATR:
// every entry risks roughly the same fraction of equity against a
// two-ATR stop, clipped by the regime's weight cap. Entries are only
// evaluated every fourth bar and a name cools down after an exit, because
// at hourly frequency the fee + slippage + pool-impact round trip costs
// far more than most one-bar signals are worth.
//
// Everything here is a pure function of the bar history: no clock, no
// randomness, no network. main.ts owns the protocol and the bookkeeping.

export interface BarPoint {
  o: number;
  h: number;
  l: number;
  c: number;
}

export type Regime = 'on' | 'mid' | 'off';
export type EntryKind = 'dip' | 'break' | 'trend';

export interface SymbolView {
  symbol: string;
  close: number;
  /** Mean of the last 12 / 24 / 36 closes. */
  sma12: number;
  sma24: number;
  sma36: number;
  /** (close - sma24) in units of the 24h close stdev. */
  z24: number;
  rsi14: number;
  /** 14-bar average true range as a fraction of price. */
  atrPct: number;
  /** 12h and 36h-mean-slope returns, as fractions. */
  ret12: number;
  slope36: number;
  /** Highest high of the 24 bars before the latest one. */
  priorHigh24: number;
  /** Latest close above the previous close (first sign of a bid). */
  green: boolean;
}

export interface RegimeInfo {
  regime: Regime;
  /** Symbols above their 24h mean, out of those with enough history. */
  breadth: number;
  /** Median 12h return across the universe. */
  medianRet12: number;
  /** Max fraction of equity deployed in this regime. */
  deployCap: number;
  /** Max fraction of equity in one name in this regime. */
  weightCap: number;
}

export interface EntrySignal {
  symbol: string;
  kind: EntryKind;
  /** Target weight as a fraction of equity, before cash/cap clipping. */
  weight: number;
  /** Ranking key: trend strength for break/trend, dip depth for dips. */
  rank: number;
}

// ---- tunables (fractions, not percents) -----------------------------------
export const WINDOW_BARS = 72; // scored window length
export const ENTRY_EVERY = 4; // evaluate entries every 4th scored bar
export const COOLDOWN_BARS = 18; // bars a name rests after we exit it
export const MAX_POSITIONS = 5;
export const MIN_TRADES = 8; // harness guardrail floor
export const TRADE_TARGET = 10; // aim two past the floor: a rejected fill
// (slippage, a missing bar) must not be able to strand us below it
export const ATR_CEILING = 0.02; // skip names moving >2%/bar on average
export const RISK_PER_TRADE = 0.007; // equity fraction risked vs the stop
export const STOP_ATR = 2.0; // stop distance in ATRs ...
export const STOP_FLOOR = 0.025; // ... but never tighter than 2.5%
export const TRAIL_ATR = 2.2; // trailing exit once a trade is working
export const DIP_Z = -2.0; // z24 at/below this counts as washed out
export const DIP_RSI = 35;
export const DIP_SLOPE_FLOOR = -0.03; // 36h mean may sag, not collapse
export const DIP_EXIT_Z = 0.3; // dip has mean-reverted: take it
export const DIP_MAX_HOLD = 18;
export const BREAKOUT_BUFFER_ATR = 0.3; // clear the range by 0.3 ATR
export const TREND_MIN_RET12 = 0.01; // trend sleeve needs real 12h thrust
export const TREND_Z_CEILING = 1.8; // ... but not already stretched
export const MIN_HOLD = 6; // trend/break exits wait this many bars
export const MAX_HOLD = 60;
export const WEIGHT_FLOOR = 0.05;

const REGIME_TABLE: Record<Regime, { deployCap: number; weightCap: number }> = {
  on: { deployCap: 0.9, weightCap: 0.24 },
  mid: { deployCap: 0.2, weightCap: 0.12 },
  off: { deployCap: 0.1, weightCap: 0.06 },
};

// ---- indicator helpers ------------------------------------------------------

function mean(xs: readonly number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function stdev(xs: readonly number[]): number {
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / xs.length);
}

/** Wilder-style simple RSI over the last `n` close-to-close moves. */
function rsi(closes: readonly number[], n: number): number {
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

/** Average true range over the last `n` bars, as a fraction of the close. */
function atrPct(bars: readonly BarPoint[], n: number): number {
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const b = bars[i]!;
    const prevClose = bars[i - 1]!.c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
    s += tr / b.c;
  }
  return s / n;
}

/**
 * Snapshot of one symbol, or null until there is enough history to judge it
 * (37 closes: a 36h mean plus one bar to compare it against).
 */
export function viewOf(symbol: string, bars: readonly BarPoint[]): SymbolView | null {
  if (bars.length < 37) return null;
  const closes = bars.map((b) => b.c);
  const close = closes[closes.length - 1]!;
  if (!(close > 0)) return null;
  const sma12 = mean(closes.slice(-12));
  const sma24 = mean(closes.slice(-24));
  const sma36 = mean(closes.slice(-36));
  const sd24 = stdev(closes.slice(-24));
  // Slope of the 36h mean over the last 12 bars; with a short history fall
  // back to the 24h mean's slope so the dip filter still has a trend gauge.
  const slope36 = closes.length >= 48
    ? sma36 / mean(closes.slice(-48, -12)) - 1
    : sma24 / mean(closes.slice(0, -12).slice(-24)) - 1;
  let priorHigh24 = 0;
  for (let i = bars.length - 25; i < bars.length - 1; i++) {
    if (bars[i]!.h > priorHigh24) priorHigh24 = bars[i]!.h;
  }
  return {
    symbol,
    close,
    sma12,
    sma24,
    sma36,
    z24: sd24 > 0 ? (close - sma24) / sd24 : 0,
    rsi14: rsi(closes, 14),
    atrPct: atrPct(bars, 14),
    ret12: close / closes[closes.length - 13]! - 1,
    slope36,
    priorHigh24,
    green: close > closes[closes.length - 2]!,
  };
}

/** Breadth regime for the whole universe on this bar. */
export function regimeOf(views: readonly SymbolView[]): RegimeInfo {
  const breadth = views.filter((v) => v.close > v.sma24).length;
  const rets = views.map((v) => v.ret12).sort((a, b) => a - b);
  const medianRet12 = rets.length === 0 ? 0 : rets[Math.floor(rets.length / 2)]!;
  const regime: Regime = breadth >= 5 && medianRet12 > 0 ? 'on' : breadth >= 3 ? 'mid' : 'off';
  return { regime, breadth, medianRet12, ...REGIME_TABLE[regime] };
}

/**
 * ATR-based sizing: weight such that a STOP_ATR move against us costs about
 * RISK_PER_TRADE of equity, floored so quiet names still matter and capped
 * by whatever the regime allows a single name.
 */
export function sizedWeight(view: SymbolView, weightCap: number): number {
  if (!(view.atrPct > 0)) return weightCap;
  const raw = RISK_PER_TRADE / (STOP_ATR * view.atrPct);
  return Math.max(WEIGHT_FLOOR, Math.min(weightCap, raw));
}

/**
 * Classify a flat symbol: breakout first (range resolution with the trend),
 * then risk-on trend participation, then the oversold dip. Null = stay in
 * cash, which is the correct answer most bars.
 */
export function entrySignal(view: SymbolView, info: RegimeInfo): EntrySignal | null {
  if (view.atrPct > ATR_CEILING) return null; // too wild to size sanely
  const weight = sizedWeight(view, info.weightCap);
  const strength = view.atrPct > 0 ? view.ret12 / (view.atrPct * Math.sqrt(12)) : 0;

  const breakout =
    info.regime !== 'off' &&
    view.close > view.priorHigh24 * (1 + BREAKOUT_BUFFER_ATR * view.atrPct) &&
    view.sma12 > view.sma24 &&
    view.slope36 > 0;
  if (breakout) return { symbol: view.symbol, kind: 'break', weight, rank: strength };

  const trend =
    info.regime === 'on' &&
    view.close > view.sma24 &&
    view.sma12 > view.sma24 &&
    view.ret12 > TREND_MIN_RET12 &&
    view.z24 < TREND_Z_CEILING;
  if (trend) return { symbol: view.symbol, kind: 'trend', weight, rank: strength };

  const dip =
    view.z24 <= DIP_Z &&
    view.rsi14 <= DIP_RSI &&
    view.slope36 > DIP_SLOPE_FLOOR &&
    view.green;
  if (dip) return { symbol: view.symbol, kind: 'dip', weight, rank: -view.z24 };

  return null;
}

export interface HeldPosition {
  kind: EntryKind | 'guard';
  /** Bars since the fill (scored-bar index difference). */
  heldBars: number;
  /** Mark-to-close PnL as a fraction of cost. */
  pnl: number;
  /** Close versus the best close since entry, as a fraction (<= 0). */
  fromPeak: number;
}

/**
 * Exit discipline, checked every bar: a hard ATR stop for everything, a
 * trailing exit once a trade is in profit, mean-reversion completion for
 * dips, loss of the 24h mean for trend/breakout trades, and an immediate
 * stand-down for trend trades when breadth collapses to risk-off.
 */
export function shouldExit(view: SymbolView, info: RegimeInfo, held: HeldPosition): boolean {
  if (held.pnl <= -Math.max(STOP_ATR * view.atrPct, STOP_FLOOR)) return true;
  if (held.pnl > 0.01 && held.fromPeak <= -Math.max(TRAIL_ATR * view.atrPct, 0.012)) return true;
  if (held.heldBars >= MAX_HOLD) return true;
  if (held.kind === 'dip') {
    return view.z24 >= DIP_EXIT_Z || held.heldBars >= DIP_MAX_HOLD;
  }
  if (held.kind === 'trend' && info.regime === 'off') return true;
  if ((held.kind === 'break' || held.kind === 'trend') &&
      held.heldBars >= MIN_HOLD && view.close < view.sma24) return true;
  return false;
}

/**
 * Trade-count guardrail: with `barsLeft` scored bars remaining (including
 * the one being answered) and `tradesSent` orders already placed, must we
 * force a small rotation now to stay above the harness floor? One forced
 * order per two bars leaves room for a rejected fill to be retried.
 */
export function guardrailDue(tradesSent: number, barsLeft: number): boolean {
  const need = TRADE_TARGET - tradesSent;
  return need > 0 && barsLeft <= 2 * need + 1;
}
