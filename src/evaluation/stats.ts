/**
 * Statistics for judging replay results. Floating point is used here on purpose: these are estimates about
 * results, never inputs to accounting, execution, risk or any quoting decision (those stay integer-only).
 * Everything is deterministic: resampling uses a fixed seed.
 */
import { mulberry32 } from '../core/rng.js';

/** Seed and resample count fixed by docs/M2_EVALUATION_PROTOCOL.md section 3, step 5. */
export const BOOTSTRAP_SEED = 20260922;
export const BOOTSTRAP_RESAMPLES = 2000;
const EULER_GAMMA = 0.5772156649015329;

/** Money has six decimals. */
const MONEY_UNITS = 1e6;

/**
 * The values as whole money units when all of them are, else unchanged, and the scale used. Sums of whole numbers are
 * exact, so equal averages come out equal and amounts that cancel give zero, whatever the order or number of windows.
 * Verdicts compare such averages with each other and with zero, where a rounding error would decide.
 */
export function inUnits(xs: readonly number[]): { xs: readonly number[]; scale: number } {
  const units = xs.map((x) => Math.round(x * MONEY_UNITS));
  return units.every((u, i) => u / MONEY_UNITS === xs[i]) ? { xs: units, scale: MONEY_UNITS } : { xs, scale: 1 };
}

/** Exact for whole numbers, also where a partial sum is too large for floating point. */
export function sum(xs: readonly number[]): number {
  const size = xs.reduce((s, x) => s + Math.abs(x), 0);
  if (size <= Number.MAX_SAFE_INTEGER || !xs.every(Number.isInteger)) return xs.reduce((s, x) => s + x, 0);
  return Number(xs.reduce((s, x) => s + BigInt(x), 0n));
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError('mean of an empty series');
  const { xs, scale } = inUnits(values);
  return sum(xs) / xs.length / scale;
}

/** Sample standard deviation (n - 1). */
export function stdev(xs: readonly number[]): number {
  if (xs.length < 2) throw new RangeError('stdev needs at least 2 values');
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Compares values, not the standard deviation: rounding gives a constant series such as 0.1, 0.1, 0.1 a tiny positive one. */
const varies = (xs: readonly number[]): boolean => xs.some((x) => x !== xs[0]);

/** Per-observation mean / standard deviation. Not annualized. Null when undefined (n < 2 or no variation). */
export function sharpe(xs: readonly number[]): number | null {
  if (!varies(xs)) return null;
  const sd = stdev(xs);
  return sd > 0 ? mean(xs) / sd : null;
}

/** Population skewness and NON-excess kurtosis (a normal series has kurtosis 3). */
export function shape(xs: readonly number[]): { skew: number; kurtosis: number } | null {
  if (!varies(xs)) return null;
  const m = mean(xs);
  const moment = (k: number): number => xs.reduce((s, x) => s + (x - m) ** k, 0) / xs.length;
  const m2 = moment(2);
  return m2 > 0 ? { skew: moment(3) / m2 ** 1.5, kurtosis: moment(4) / m2 ** 2 } : null;
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, absolute error below 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Inverse standard normal CDF by bisection on normalCdf. */
export function normalInv(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`probability must be in (0, 1), got ${p}`);
  let lo = -10;
  let hi = 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (normalCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Sharpe expected from the best of `trials` independent strategies with no edge (Bailey and Lopez de Prado). */
export function expectedMaxSharpe(trials: number, sharpeVariance: number): number {
  if (!Number.isInteger(trials) || trials < 1) throw new RangeError(`trials must be an integer >= 1, got ${trials}`);
  if (!(sharpeVariance >= 0)) throw new RangeError('sharpeVariance must be non-negative');
  if (trials === 1) return 0;
  return Math.sqrt(sharpeVariance) * ((1 - EULER_GAMMA) * normalInv(1 - 1 / trials) + EULER_GAMMA * normalInv(1 - 1 / (trials * Math.E)));
}

/**
 * How many independent observations the series are worth for estimating their mean: n * variance / long-run
 * variance (Bartlett weights, lag = block length, no lag across a series boundary). Never more than n, so
 * negative autocorrelation earns no credit. Dependence much longer than the lag is only partly removed.
 */
export function effectiveObservations(series: ReadonlyArray<readonly number[]>): number {
  const all = series.flat();
  if (all.length < 2) return all.length;
  const m = mean(all);
  const lag = blockLength(Math.max(...series.map((s) => s.length)));
  const autocov = (k: number): number => series.reduce((sum, s) => sum + s.slice(k).reduce((x, v, t) => x + (v - m) * (s[t]! - m), 0), 0);
  const variance = autocov(0);
  let longRun = variance;
  for (let k = 1; k <= lag; k++) longRun += 2 * (1 - k / (lag + 1)) * autocov(k);
  return longRun > variance ? (all.length * variance) / longRun : all.length;
}

export interface DeflatedSharpeInput {
  /** Per-observation Sharpe, on the same period as `observations`. */
  sharpe: number;
  /** Independent observations; for serially dependent data pass `effectiveObservations`. */
  observations: number;
  skew: number;
  kurtosis: number;
  /** Every variant tried, including discarded ones. */
  trials: number;
  /** Variance of the Sharpe across trials; defaults to 1 / (observations - 1), its value under no edge. */
  sharpeVariance?: number;
}

/** Probability that the true Sharpe exceeds what selection among `trials` would produce by luck. */
export function deflatedSharpe(i: DeflatedSharpeInput): { dsr: number; expectedMax: number } | null {
  if (i.observations < 2) return null;
  const expectedMax = expectedMaxSharpe(i.trials, i.sharpeVariance ?? 1 / (i.observations - 1));
  const variance = (1 - i.skew * i.sharpe + ((i.kurtosis - 1) / 4) * i.sharpe ** 2) / (i.observations - 1);
  return variance > 0 ? { dsr: normalCdf((i.sharpe - expectedMax) / Math.sqrt(variance)), expectedMax } : null;
}

/** Largest peak-to-trough fall of the running sum, starting from zero. */
export function maxDrawdown(increments: readonly number[]): number {
  let level = 0;
  let peak = 0;
  let worst = 0;
  for (const x of increments) {
    level += x;
    peak = Math.max(peak, level);
    worst = Math.max(worst, peak - level);
  }
  return worst;
}

/** Block length fixed by the evaluation protocol: max(2, ceil(N^(1/3))). */
export function blockLength(n: number): number {
  // The small subtraction keeps exact cubes exact: Math.cbrt can land just above the integer.
  return Math.max(2, Math.ceil(Math.cbrt(n) - 1e-9));
}

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

export function isCount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

export function isInterval([low, high]: readonly [number, number]): boolean {
  return Number.isFinite(low) && Number.isFinite(high) && low <= high;
}

export function isDrawdown({ p50, p95, p99 }: BootstrapResult['drawdown']): boolean {
  return [p50, p95, p99].every(Number.isFinite) && p50 >= 0 && p50 <= p95 && p95 <= p99;
}

export interface BootstrapResult {
  /** 5th and 95th percentiles of the resampled mean. */
  mean90: [number, number];
  /** Percentiles of the resampled maximum drawdown. */
  drawdown: { p50: number; p95: number; p99: number };
}

/**
 * Non-overlapping block bootstrap over one or more serially dependent series. Blocks never cross a series
 * boundary. It repeats observed blocks, so no window is worse than the worst observed one, but losing blocks can
 * repeat and add up to a deeper drawdown than the one observed.
 */
export function blockBootstrap(series: ReadonlyArray<readonly number[]>): BootstrapResult | null {
  const { xs, scale } = inUnits(series.flat());
  const blocks: Array<readonly number[]> = [];
  let total = 0;
  for (const { length } of series) {
    const len = blockLength(length);
    for (let i = 0; i < length; i += len) blocks.push(xs.slice(total + i, total + Math.min(i + len, length)));
    total += length;
  }
  if (blocks.length < 2) return null;
  const rng = mulberry32(BOOTSTRAP_SEED);
  const means: number[] = [];
  const drawdowns: number[] = [];
  for (let r = 0; r < BOOTSTRAP_RESAMPLES; r++) {
    const path: number[] = [];
    while (path.length < total) path.push(...blocks[rng.int(0, blocks.length - 1)]!);
    path.length = total;
    means.push(sum(path) / total / scale);
    drawdowns.push(maxDrawdown(path) / scale);
  }
  means.sort((a, b) => a - b);
  drawdowns.sort((a, b) => a - b);
  return {
    mean90: [percentile(means, 0.05), percentile(means, 0.95)],
    drawdown: { p50: percentile(drawdowns, 0.5), p95: percentile(drawdowns, 0.95), p99: percentile(drawdowns, 0.99) },
  };
}
