/**
 * Market-regime labels for replay windows, and a comparison of results per regime between the sessions a
 * strategy was chosen on and later ones. A label uses the whole window it describes, so it is hindsight:
 * it is for evaluation only and must never reach a policy, a controller or the risk gate.
 */
import { parseMoney } from '../core/money.js';
import type { ReplayResult } from '../engine/replay.js';
import { blockBootstrap, isCount, isInterval, mean } from './stats.js';

export type Regime = 'calm_range' | 'calm_trend' | 'volatile_range' | 'volatile_trend' | 'no_data';
export const REGIMES: readonly Regime[] = ['calm_range', 'calm_trend', 'volatile_range', 'volatile_trend', 'no_data'];

/** |net move| / realized volatility at which a window counts as trending. A chosen convention, not a measured value. */
export const TREND_RATIO = 1.5;
/** Fewer windows than this in either set: no statement is made about the regime. */
export const MIN_REGIME_WINDOWS = 30;

export interface WindowObservation {
  /** Net paper P&L earned in this window, in quote units, after all modeled costs. */
  pnl: number;
  /** Square root of the summed squared mid changes, in bps. Null when the window itself holds fewer than two different books. */
  volBps: number | null;
  moveBps: number | null;
}

/**
 * Per-window increments of net P&L and realized mid volatility, from one finished replay. A book that a feed sends again
 * says nothing new about the market, however late it arrives: only the first one with its venue time and best prices and
 * sizes counts. The ledger does not hold the deeper levels.
 */
export function windowObservations(result: ReplayResult): WindowObservation[] {
  const rows = result.summary.windowRows;
  const known = new Set<string>();
  const books = result.ledger.ofType('observation').filter((e) => {
    if (e.kind !== 'book' || e.bestBid === null || e.bestAsk === null) return false;
    const key = [e.marketTime, e.bestBid, e.bidSize, e.bestAsk, e.askSize].join(' ');
    return !known.has(key) && known.add(key);
  });
  let i = 0;
  let lastMid: number | null = null;
  let prevPnl = 0n;
  return rows.map((row) => {
    let sumSq = 0;
    let move = 0;
    let seen = 0;
    // The engine handles a book observed exactly at a boundary before closing the window, so its P&L is in this row.
    while (i < books.length && books[i]!.simTime <= row.end) {
      const mid = (Number(books[i]!.bestBid) + Number(books[i]!.bestAsk)) / 2;
      if (lastMid !== null) {
        const r = Math.log(mid / lastMid) * 10_000;
        sumSq += r * r;
        move += r;
      }
      lastMid = mid;
      seen++;
      i++;
    }
    const net = parseMoney(row.netPnl);
    const pnl = Number(net - prevPnl) / 1e6;
    prevPnl = net;
    return { pnl, volBps: seen > 1 ? Math.sqrt(sumSq) : null, moveBps: seen > 1 ? move : null };
  });
}

/** Median window volatility of the sessions given, null if none is measurable. Pass training sessions only: a later one would leak. */
export function fitVolThreshold(training: ReadonlyArray<readonly WindowObservation[]>): number | null {
  const vols = training.flat().flatMap((w) => (w.volBps === null ? [] : [w.volBps])).sort((a, b) => a - b);
  if (vols.length === 0) return null;
  const m = vols.length >>> 1;
  return vols.length % 2 === 1 ? vols[m]! : (vols[m - 1]! + vols[m]!) / 2;
}

export function labelRegime(w: WindowObservation, volThresholdBps: number | null): Regime {
  if (volThresholdBps === null || w.volBps === null || w.moveBps === null) return 'no_data';
  const trend = w.volBps > 0 && Math.abs(w.moveBps) / w.volBps >= TREND_RATIO;
  return `${w.volBps > volThresholdBps ? 'volatile' : 'calm'}_${trend ? 'trend' : 'range'}`;
}

export interface LabelledWindow {
  regime: Regime;
  pnl: number;
}

export type RegimeStatus = 'insufficient_data' | 'degraded' | 'no_degradation_detected';

export interface RegimeRow {
  candidate: string;
  regime: Regime;
  trainWindows: number;
  testWindows: number;
  trainMean: number | null;
  testMean: number | null;
  testMean90: [number, number] | null;
  status: RegimeStatus;
}

function statusOf(r: Omit<RegimeRow, 'candidate' | 'status'>): RegimeStatus {
  if (r.regime === 'no_data' || r.trainMean === null || r.testMean90 === null || r.trainWindows < MIN_REGIME_WINDOWS || r.testWindows < MIN_REGIME_WINDOWS) return 'insufficient_data';
  return r.testMean90[1] < r.trainMean ? 'degraded' : 'no_degradation_detected';
}

/** A known regime with possible numbers, complete for the windows counted (this many windows always give an interval), and the status that follows from them. */
export function isValidRow(r: Omit<RegimeRow, 'candidate'>): boolean {
  const mean = (m: number | null, windows: number): boolean => isCount(windows) && (windows === 0 ? m === null : m !== null && Number.isFinite(m));
  return REGIMES.includes(r.regime) && mean(r.trainMean, r.trainWindows) && mean(r.testMean, r.testWindows) && (r.testMean90 === null ? r.testWindows < MIN_REGIME_WINDOWS : isInterval(r.testMean90)) && r.status === statusOf(r);
}

/** Enough windows on both sides to have been tested at all. Rows that are not testable support no conclusion. */
export function isTestable(r: Omit<RegimeRow, 'candidate'>): boolean {
  return r.regime !== 'no_data' && r.status !== 'insufficient_data' && r.trainWindows >= MIN_REGIME_WINDOWS && r.testWindows >= MIN_REGIME_WINDOWS;
}

/**
 * `degraded` means the whole 90% interval of the later mean lies below the training mean. Series are one per
 * session; windows of one regime are joined within a session, so the interval treats them as adjacent.
 */
export function compareRegimes(candidate: string, train: ReadonlyArray<readonly LabelledWindow[]>, test: ReadonlyArray<readonly LabelledWindow[]>): RegimeRow[] {
  return REGIMES.flatMap((regime): RegimeRow[] => {
    const pick = (sets: ReadonlyArray<readonly LabelledWindow[]>): number[][] =>
      sets.map((s) => s.filter((w) => w.regime === regime).map((w) => w.pnl)).filter((s) => s.length > 0);
    const testSeries = pick(test);
    const a = pick(train).flat();
    const b = testSeries.flat();
    if (a.length === 0 && b.length === 0) return [];
    const trainMean = a.length > 0 ? mean(a) : null;
    const interval = blockBootstrap(testSeries)?.mean90 ?? null;
    const row = { candidate, regime, trainWindows: a.length, testWindows: b.length, trainMean, testMean: b.length > 0 ? mean(b) : null, testMean90: interval };
    return [{ ...row, status: statusOf(row) }];
  });
}
