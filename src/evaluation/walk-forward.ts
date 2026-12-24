/**
 * Walk-forward evaluation across recorded or synthetic sessions, with transaction-cost stress.
 *
 * Each fold picks one candidate using training sessions only, then replays that choice on later sessions it
 * has never seen. Every session is a fresh replay starting flat, so no position crosses from training to test.
 * Cost stress re-runs the replay with scaled costs instead of rescaling the result, because costs change
 * behaviour (the loss limit can trip). See docs/EVALUATION.md.
 */
import { resolve } from 'node:path';
import { fmtMoney, fmtPrice, fmtQty, parseMoney, parsePrice, parseQty, type Decimal } from '../core/money.js';
import { configToWire, validateReplayConfigAgainstFixture } from '../engine/config.js';
import { replay } from '../engine/replay.js';
import type { RunSummary } from '../engine/summary.js';
import type { ExecutionConfig } from '../execution/paper.js';
import { fixtureContentHash, validateHeader, type Fixture, type FixtureHeader, type Level, type MarketEvent } from '../market/events.js';
import type { RunSpec } from '../scenarios.js';
import { isCheckedRecording } from './recording.js';
import { MIN_REGIME_WINDOWS, compareRegimes, fitVolThreshold, isTestable, isValidRow, labelRegime, windowObservations, type LabelledWindow, type RegimeRow, type RegimeStatus, type WindowObservation } from './regime.js';
import { shadowReport, type ShadowReport } from './shadow.js';
import { blockBootstrap, deflatedSharpe, effectiveObservations, inUnits, isCount, isDrawdown, isInterval, mean, shape, sharpe, sum, type BootstrapResult } from './stats.js';

export interface Session {
  id: string;
  fixture: Fixture;
}

export interface Candidate {
  id: string;
  /**
   * What the strategy is and its settings, for the report. The replay config does not include them, and a policy object
   * does not say. The report has null without it, and then its candidates cannot be told apart by more than their id.
   */
  strategy?: Readonly<Record<string, string | number | boolean>>;
  /** Must build fresh policy and controller instances on every call: both may hold state. */
  build: () => Pick<RunSpec, 'policy' | 'controller' | 'config'>;
}

export interface WalkForwardOptions {
  trainSessions: number;
  testSessions: number;
  /** Sessions skipped between training and test. */
  embargoSessions: number;
  /** rolling: a fixed-length training set. anchored: it grows from the first session. */
  mode: 'rolling' | 'anchored';
  /** Whole-number cost multipliers. Must include 1 (used for selection) and 2 (the required stress). */
  costMultipliers: number[];
  /** Variants already tried outside this run, discarded ideas included. Added to the candidate count. */
  priorTrials: number;
  /** Candidates with fewer training fills than this are not selectable. */
  minTrainFills: number;
  /**
   * Where fees, latencies, staleness limit, order size and loss limit come from: this project's synthetic
   * defaults, or a config file. Neither `unvalidated_` basis can ever reach `not_rejected`. `caller_attested` is
   * the caller's word that they match the venue and account the sessions were recorded on; nothing here checks it.
   */
  parameterBasis: 'unvalidated_defaults' | 'unvalidated_config' | 'caller_attested';
}

export const DEFAULT_WALK_FORWARD: Omit<WalkForwardOptions, 'priorTrials' | 'parameterBasis'> = {
  trainSessions: 3,
  testSessions: 1,
  embargoSessions: 0,
  mode: 'rolling',
  costMultipliers: [1, 2, 3],
  minTrainFills: 30,
};

/** Cost multiplier a strategy has to survive. */
export const STRESS_MULTIPLIER = 2;
/** Conventions, not measured facts: see docs/EVALUATION.md. */
export const MIN_FOLDS = 5;
export const MIN_TEST_FILLS = 30;
export const MIN_DSR = 0.95;
/** Fewer effective windows than this: the deflated Sharpe's normal approximation is not relied on. */
export const MIN_EFFECTIVE_WINDOWS = 30;
/** A window counts as observed with two different books in it, as for its regime label. In percent of a session's windows. */
export const MIN_OBSERVED_WINDOWS_PCT = 90;
/** Policy decisions per session and candidate: about three and a half days at the 300 ms tick. The engine schedules all of them up front. */
export const MAX_TICKS = 1_000_000;
/** Far beyond any honest count; much larger ones leave the range in which the deflated Sharpe can be computed. */
export const MAX_PRIOR_TRIALS = 1_000_000_000;

export interface Fold {
  index: number;
  train: string[];
  embargo: string[];
  test: string[];
  /** Null when no candidate was selectable; the fold then stands aside and contributes nothing. */
  selected: string | null;
  scores: Array<{ candidate: string; fills: number; score: number | null; excluded: string | null }>;
}

export interface CostRow {
  multiplier: number;
  sessions: number;
  windows: number;
  fills: number;
  /** Order-print pairs where a print was discarded as too late to place. */
  uncertainPrints: number;
  netPnl: Decimal;
  feesPaid: Decimal;
  txCostsPaid: Decimal;
  meanPerWindow: number | null;
  sharpePerWindow: number | null;
  bootstrap: BootstrapResult | null;
  killSwitchSessions: string[];
  /** Fingerprints of every ledger behind this row, in session order. */
  ledgerHeads: string[];
}

export type Verdict = 'mechanics_only' | 'inconclusive' | 'rejected' | 'not_rejected';

export interface WalkForwardReport {
  notice: string;
  verdict: Verdict;
  reasons: string[];
  sessions: SessionRow[];
  options: WalkForwardOptions;
  trials: number;
  /** The exact replay configuration of every candidate at 1x cost, before the run id is set per session. */
  candidates: Array<{ id: string; strategy: Candidate['strategy'] | null; config: unknown }>;
  folds: Fold[];
  costs: CostRow[];
  /**
   * Test mean per window divided by training mean per window, at base cost. Null unless training was positive.
   * Each training session counts once, however many folds trained on it.
   */
  walkForwardEfficiency: number | null;
  /**
   * Deflated Sharpe of the test windows at base cost, sized by `effectiveObservations`. The hurdle is what
   * `trials` strategies without an edge would reach over that many windows. It can block a verdict, never earn one.
   */
  deflatedSharpe: { dsr: number; expectedMax: number; observations: number; effectiveObservations: number } | null;
  /**
   * By selected candidate and regime, at base cost: the training sessions of the first fold that selected it
   * against every session it was tested on. The two sets never share a session, no window is counted twice, and
   * one volatility threshold (fitted on that training set) labels both.
   */
  regimes: RegimeRow[];
  /** One row per test session in time order, at base cost: shows when results fell away, not only whether. */
  testSessions: TestSessionRow[];
}

export interface SessionRow {
  id: string;
  symbol: string;
  venue: string;
  contentHash: string;
  synthetic: boolean;
  events: number;
  /** Trades that do not say which side was the aggressor. The engine assumes they could hit us on either side. */
  tradesWithoutSide: number;
  /**
   * Observations the engine took and refused, and windows with at least two different books, from the base-cost replay of this
   * session that refused most. Null when no fold replayed the session.
   */
  observations: { accepted: number; rejected: number; windows: number; observedWindows: number } | null;
}

export interface TestSessionRow {
  session: string;
  candidate: string;
  windows: number;
  /** Mean P&L per window of the same candidate on this fold's training sessions. Optimistic: it won there. */
  trainMean: number;
  testMean: number;
  testMean90: [number, number] | null;
  status: RegimeStatus;
  shadow: Omit<ShadowReport, 'orders'> | null;
}

export const WALK_FORWARD_NOTICE =
  'PAPER RESEARCH OUTPUT. Fills are assumed by an uncalibrated queue model, not observed. No verdict here is evidence of profitability.';

function checkMultiplier(multiplier: number): void {
  if (!Number.isSafeInteger(multiplier) || multiplier < 1) throw new RangeError(`cost multiplier must be an integer >= 1, got ${multiplier}`);
}

export function scaleCosts(e: ExecutionConfig, multiplier: number): ExecutionConfig {
  checkMultiplier(multiplier);
  const m = BigInt(multiplier);
  return { ...e, makerFeeBps: e.makerFeeBps * m, placementCost: e.placementCost * m, cancelCost: e.cancelCost * m };
}

function checkInteger(name: string, v: unknown, min: number): void {
  if (!Number.isInteger(v) || (v as number) < min) throw new RangeError(`${name} must be an integer >= ${min}, got ${String(v)}`);
}

function checkFoldDesign(o: Pick<WalkForwardOptions, 'trainSessions' | 'testSessions' | 'embargoSessions' | 'mode'>): void {
  checkInteger('trainSessions', o.trainSessions, 1);
  checkInteger('testSessions', o.testSessions, 1);
  checkInteger('embargoSessions', o.embargoSessions, 0);
  if (o.mode !== 'rolling' && o.mode !== 'anchored') throw new RangeError(`mode must be rolling or anchored, got ${String(o.mode)}`);
}

export function planFolds(sessionCount: number, o: Pick<WalkForwardOptions, 'trainSessions' | 'testSessions' | 'embargoSessions' | 'mode'>): Array<{ train: number[]; embargo: number[]; test: number[] }> {
  checkInteger('sessionCount', sessionCount, 0);
  checkFoldDesign(o);
  const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => from + i);
  const folds = [];
  for (let trainEnd = o.trainSessions; trainEnd + o.embargoSessions + o.testSessions <= sessionCount; trainEnd += o.testSessions) {
    const testStart = trainEnd + o.embargoSessions;
    folds.push({
      train: range(o.mode === 'anchored' ? 0 : trainEnd - o.trainSessions, trainEnd),
      embargo: range(trainEnd, testStart),
      test: range(testStart, testStart + o.testSessions),
    });
  }
  return folds;
}

/**
 * Mean per window with every training session counted once. Sessions come back in fold after fold (anchored
 * mode repeats the earliest ones most); pooling the folds would let those dominate. Where folds trained
 * different candidates on a session, their means are averaged; those runs must cover the same windows. The weights are
 * whole numbers, so that amounts which cancel give zero and not a tiny mean to divide by.
 */
export function trainingMeanOnce(bySession: ReadonlyArray<ReadonlyArray<readonly number[]>>): number | null {
  if (bySession.some((runs) => runs.some((r) => r.length !== runs[0]!.length))) throw new RangeError('the runs of one session must cover the same windows');
  const sessions = bySession.filter((runs) => runs.length > 0 && runs[0]!.length > 0);
  if (sessions.length === 0) return null;
  const windows = sum(sessions.map((runs) => runs[0]!.length));
  const { xs, scale } = inUnits(sessions.flat(2));
  let at = 0;
  const totals = sessions.map((runs) => ({ runs: runs.length, total: sum(xs.slice(at, (at += runs.length * runs[0]!.length))) }));
  if (scale === 1) return sum(totals.map((t) => t.total / t.runs)) / windows;
  // Money: one exact fraction, turned into a number only at the end.
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  const common = totals.reduce((n, t) => (n / gcd(n, BigInt(t.runs))) * BigInt(t.runs), 1n);
  const total = totals.reduce((n, t) => n + BigInt(t.total) * (common / BigInt(t.runs)), 0n);
  // Whole part and rest apart: with many run counts both numbers can be too large for floating point.
  const [whole, rest] = [total / common, total % common];
  return (Number(whole) + Number((rest << 64n) / common) / 2 ** 64) / windows / scale;
}

/**
 * Split a comma-separated fixture list. Ids are the shortest path endings that tell the files apart, so equal
 * basenames in different directories stay distinct. An empty entry or a file listed twice is an error.
 */
export function parseFixtureList(list: string): Array<{ id: string; path: string }> {
  const paths = list.split(',').map((p) => p.trim());
  const empty = paths.indexOf('');
  if (empty >= 0) throw new RangeError(`fixture path ${empty + 1} of ${paths.length} is empty`);
  const full = paths.map((p) => resolve(p).replaceAll('\\', '/'));
  const same = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const repeat = full.findIndex((p, i) => full.findIndex((q) => same(q) === same(p)) !== i);
  if (repeat >= 0) throw new RangeError(`fixture ${paths[repeat]} is listed twice`);
  for (let depth = 1; ; depth++) {
    const ids = full.map((p) => p.split('/').slice(-depth).join('/'));
    if (new Set(ids.map(same)).size === ids.length) return paths.map((path, i) => ({ id: ids[i]!, path }));
  }
}

/** What docs/EVENT_SCHEMA.md gives synthetic files only. The loader checks none of it on a file marked as recorded. */
function syntheticFields(h: FixtureHeader): string[] {
  return [...(h.syntheticLabel === undefined ? [] : ['syntheticLabel']), ...(['generator', 'generatorVersion', 'seed'] as const).filter((k) => h.provenance?.[k] !== undefined).map((k) => `provenance.${k}`)];
}

/** The loader checks headers of files. Sessions built in memory come here unchecked, and the verdict rests on their origin. */
function checkHeader({ id, fixture: { header, events } }: Session): void {
  try {
    validateHeader(header);
  } catch (err) {
    throw new RangeError(`${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (header.eventCount !== events.length) throw new RangeError(`${id}: the header declares ${header.eventCount} events, but there are ${events.length}`);
  const signs = syntheticFields(header);
  if (!header.synthetic && signs.length > 0) throw new RangeError(`${id}: marked synthetic: false but carries ${signs.join(', ')}, which only generated data has`);
}

/** Any sign of a synthetic origin counts, whatever the other fields say. */
function isSynthetic(h: FixtureHeader): boolean {
  return h.synthetic !== false || syntheticFields(h).length > 0 || h.provenance?.source !== 'recorded';
}

function validate(sessions: readonly Session[], candidates: readonly Candidate[], o: WalkForwardOptions): void {
  checkFoldDesign(o);
  checkInteger('priorTrials', o.priorTrials, 0);
  if (o.priorTrials > MAX_PRIOR_TRIALS) throw new RangeError(`priorTrials must be at most ${MAX_PRIOR_TRIALS}, got ${o.priorTrials}`);
  checkInteger('minTrainFills', o.minTrainFills, 0);
  if (!['unvalidated_defaults', 'unvalidated_config', 'caller_attested'].includes(o.parameterBasis)) throw new RangeError(`parameterBasis must be unvalidated_defaults, unvalidated_config or caller_attested, got ${String(o.parameterBasis)}`);
  o.costMultipliers.forEach(checkMultiplier);
  if (new Set(o.costMultipliers).size !== o.costMultipliers.length) throw new RangeError('costMultipliers must not repeat');
  if (!o.costMultipliers.includes(1) || !o.costMultipliers.includes(STRESS_MULTIPLIER)) throw new RangeError(`costMultipliers must include 1 and ${STRESS_MULTIPLIER}`);
  if (candidates.length === 0) throw new RangeError('at least one candidate is required');
  if (new Set(candidates.map((c) => c.id)).size !== candidates.length) throw new RangeError('candidate ids must be unique');
  if (new Set(sessions.map((s) => s.id)).size !== sessions.length) throw new RangeError('session ids must be unique');
  for (const s of sessions) checkHeader(s);
  for (let i = 1; i < sessions.length; i++) {
    const prev = sessions[i - 1]!;
    const cur = sessions[i]!;
    if (cur.fixture.header.startTime < prev.fixture.header.endTime) {
      throw new RangeError(`sessions must be in time order without overlap: ${cur.id} starts before ${prev.id} ends`);
    }
    checkNothingShared(prev, cur);
  }
}

/**
 * What two consecutive sessions both hold would count in training and again in the test. A session includes both of its
 * ends, so one may start where the other ends, but only one of them may hold what was observed at that moment. A feed
 * that repeats its latest trades or book after a reconnect puts them into the next session as well, observed anew. That
 * book would also count as an observation of a window in which nothing new was seen.
 */
function checkNothingShared(prev: Session, cur: Session): void {
  const end = prev.fixture.header.endTime;
  const atEnd = (s: Session): boolean => s.fixture.events.some((e) => e.obsTime === end);
  if (cur.fixture.header.startTime === end && atEnd(prev) && atEnd(cur)) throw new RangeError(`${prev.id} and ${cur.id} both hold what was observed at ${end}, where one ends and the other starts: keep it in one of them`);
  const earlier = cur.fixture.events.filter((e) => e.marketTime <= end);
  const times = new Set(earlier.map((e) => e.marketTime));
  const side = (levels: readonly Level[]): string => levels.map((l) => `${l.price}x${l.size}`).join(' ');
  // Not by eventId: that is the recorder's own, and each file may count from the start.
  const key = (e: MarketEvent): string => `${e.type} ${e.marketTime} ${e.type === 'trade' ? `${e.price}x${e.size} ${e.tradeId}` : `${side(e.bids)} / ${side(e.asks)}`}`;
  const known = new Set(prev.fixture.events.filter((e) => times.has(e.marketTime)).map(key));
  const repeated = earlier.find((e) => known.has(key(e)));
  if (repeated) throw new RangeError(`${prev.id} and ${cur.id} both hold the ${repeated.type} of event ${repeated.eventId} in ${cur.id}`);
}

const isName = (x: unknown): boolean => typeof x === 'string' && x.trim() !== '';

/** The candidate these training scores select: the highest score not ruled out, the first one on a tie. Null if the scores are not possible. */
function winner(scores: Fold['scores']): string | null {
  const able = scores.filter((s) => s.excluded === null);
  if (new Set(scores.map((s) => s.candidate)).size !== scores.length || able.some((s) => s.score === null)) return null;
  // An impossible number discredits the scores even in a row that was ruled out.
  // Without a fill there is no profit to score.
  if (!scores.every((s) => isCount(s.fills) && (s.score === null || (Number.isFinite(s.score) && (s.fills > 0 || s.score <= 0))))) return null;
  return able.reduce<Fold['scores'][number] | null>((best, s) => (best === null || s.score! > best.score! ? s : best), null)?.candidate ?? null;
}

/** Checked before the first replay, so a session that cannot be used does not surface halfway through a long run. */
function validateSessionsAgainstCandidates(sessions: readonly Session[], candidates: readonly Candidate[]): void {
  const configs = candidates.map((c) => ({ id: c.id, config: c.build().config }));
  const first = sessions[0]!;
  for (const { id, fixture: { header, events } } of sessions) {
    for (const key of ['symbol', 'venue'] as const) {
      if (!isName(header[key])) throw new RangeError(`${id} has no ${key} in its header`);
      if (header[key] !== first.fixture.header[key]) {
        throw new RangeError(`sessions must share one instrument: ${id} has ${key} ${header[key]}, ${first.id} has ${first.fixture.header[key]}`);
      }
    }
    // The engine refuses events of another symbol, but not of another venue.
    const foreign = events.find((e) => e.venue !== header.venue);
    if (foreign) throw new RangeError(`${id} is a recording of ${header.venue}, but its event ${foreign.eventId} is from ${foreign.venue}`);
    // The loader turns a missing id into the text "undefined"; only `parseRecording` can catch that.
    const unnamed = events.findIndex((e) => !isName(e.eventId) || !isName(e.symbol) || (e.type === 'trade' && !isName(e.tradeId)));
    if (unnamed >= 0) throw new RangeError(`${id} has an event without an eventId or symbol, or a trade without a tradeId: number ${unnamed + 1}`);
    // The engine knows a repeated event by its eventId only. A trade sent twice under two of them would fill us twice.
    const trades = new Set<string>();
    for (const e of events) {
      if (e.type !== 'trade') continue;
      if (trades.has(e.tradeId)) throw new RangeError(`${id} has the trade ${e.tradeId} more than once, again in event ${e.eventId}`);
      trades.add(e.tradeId);
    }
    // The loader turns a missing seq into NaN. The engine lets that through, and its order check then passes everything after it.
    const unnumbered = events.find((e) => !Number.isSafeInteger(e.seq));
    if (unnumbered) throw new RangeError(`${id} has an event without a whole-number seq: ${unnumbered.eventId}`);
    // The engine checks orders against the candidate's grid only. On another grid they would rest at prices the
    // venue does not have, where the queue model sees nobody ahead.
    const [tick, lot] = [parsePrice(header.tickSize), parseQty(header.lotSize)];
    let common: { candidate: string; windows: number; windowMs: number } | null = null;
    for (const { id: candidate, config } of configs) {
      for (const grid of [config.execution, config.risk]) {
        if (grid.tickSize !== tick || grid.lotSize !== lot) {
          throw new RangeError(`${candidate} uses tick ${fmtPrice(grid.tickSize)} and lot ${fmtQty(grid.lotSize)}, but ${id} was recorded with tick ${header.tickSize} and lot ${header.lotSize}`);
        }
      }
      let windows: number;
      try {
        windows = validateReplayConfigAgainstFixture(config, header);
      } catch (err) {
        throw new RangeError(`${candidate} cannot replay ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Checked here because the engine would run out of memory before its first event.
      const ticks = (windows * config.windowMs) / config.policyTickMs;
      if (ticks > MAX_TICKS) {
        throw new RangeError(`${candidate} cannot replay ${id}: it spans ${(windows * config.windowMs) / 3_600_000} hours, or ${ticks} policy ticks, and at most ${MAX_TICKS} are supported. Are its times in milliseconds?`);
      }
      // Scores per window are compared between candidates, and the windows of different winners are pooled.
      common ??= { candidate, windows, windowMs: config.windowMs };
      if (windows !== common.windows || config.windowMs !== common.windowMs) {
        throw new RangeError(`candidates must be measured over the same windows: on ${id} ${candidate} has ${windows} of ${config.windowMs} ms, ${common.candidate} has ${common.windows} of ${common.windowMs} ms`);
      }
    }
    // The engine stops reading at the first event after the end. Later arrivals may follow the last window, but an event
    // of the session behind one would be dropped without being counted as refused.
    const end = header.startTime + common!.windows * common!.windowMs;
    const past = events.findIndex((e) => e.obsTime > end);
    const cutOff = past < 0 ? 0 : events.slice(past).filter((e) => e.obsTime <= end).length;
    if (cutOff > 0) throw new RangeError(`${id} has an event observed after the end of the replay, ${events[past]!.eventId}, ahead of ${cutOff} observed before it`);
    // The engine does not hold the recording to its own header either. A wrong tick lets orders rest between its prices.
    const onGrid = (x: { price: bigint; size: bigint }): boolean => x.price % tick === 0n && x.size % lot === 0n;
    const offGrid = events.find((e) => !(e.type === 'trade' ? onGrid(e) : e.bids.every(onGrid) && e.asks.every(onGrid)));
    if (offGrid) throw new RangeError(`${id} declares tick ${header.tickSize} and lot ${header.lotSize}, but its event ${offGrid.eventId} has a price or size that is not a multiple of them`);
  }
}

/** What is kept of a replay. Its ledger is dropped: holding every ledger exhausts memory on hour-long sessions. */
interface Run {
  fills: RunSummary['fills'];
  portfolio: RunSummary['portfolio'];
  killed: boolean;
  headHash: string;
  windows: WindowObservation[];
  /** Null unless asked for, or when the candidate measures no markout horizon. */
  shadow: TestSessionRow['shadow'];
}

export async function walkForward(sessions: readonly Session[], candidates: readonly Candidate[], options: WalkForwardOptions): Promise<WalkForwardReport> {
  validate(sessions, candidates, options);
  const plan = planFolds(sessions.length, options);
  if (plan.length === 0) throw new RangeError(`${sessions.length} sessions are too few for one fold`);
  validateSessionsAgainstCandidates(sessions, candidates);

  const cache = new Map<string, Run>();
  const observations = new Map<string, NonNullable<SessionRow['observations']>>();
  const run = async (session: Session, candidate: Candidate, multiplier: number, withShadow = false): Promise<Run> => {
    const key = JSON.stringify([session.id, candidate.id, multiplier]);
    let hit = cache.get(key);
    // A session is tested before any later fold trains on it, so the shadow report never costs a second replay.
    if (!hit || (withShadow && hit.shadow === null)) {
      const spec = candidate.build();
      const config = {
        ...spec.config,
        runId: `${session.id}/${candidate.id}/cost${multiplier}x`,
        execution: scaleCosts(spec.config.execution, multiplier),
      };
      const result = await replay({ fixture: session.fixture, policy: spec.policy, controller: spec.controller, config });
      const { fills, portfolio, risk, observations: seen } = result.summary;
      const horizon = config.outcomeHorizonsMs[0];
      let shadow: Run['shadow'] = null;
      if (withShadow && horizon !== undefined) {
        const { orders: _orders, ...totals } = shadowReport(result.ledger.all(), horizon);
        shadow = totals;
      }
      hit = { fills, portfolio, killed: risk.killSwitchTripped, headHash: result.ledger.headHash, windows: windowObservations(result), shadow };
      cache.set(key, hit);
      const worst = observations.get(session.id);
      if (multiplier === 1 && (!worst || seen.rejected > worst.rejected)) observations.set(session.id, { accepted: seen.accepted, rejected: seen.rejected, windows: hit.windows.length, observedWindows: hit.windows.filter((w) => w.volBps !== null).length });
    }
    return hit;
  };
  /** One replay at a time: started together, they would all hold their ledgers at once. */
  const runAll = async (list: readonly Session[], candidate: Candidate, withShadow = false): Promise<Run[]> => {
    const runs: Run[] = [];
    for (const session of list) runs.push(await run(session, candidate, 1, withShadow));
    return runs;
  };

  const folds: Fold[] = [];
  const picks: Array<{ session: Session; candidate: Candidate }> = [];
  /** Per selected candidate: labelled windows of its first training set and of every session it was tested on. */
  const regimeSets = new Map<string, { threshold: number | null; train: LabelledWindow[][]; test: LabelledWindow[][] }>();
  /** Training P&L by session, then by the candidate selected on it. */
  const trainPnl = new Map<string, Map<string, number[]>>();
  const testRows: TestSessionRow[] = [];

  for (const [index, p] of plan.entries()) {
    const train = p.train.map((i) => sessions[i]!);
    const test = p.test.map((i) => sessions[i]!);
    const scores: Fold['scores'] = [];
    let best: { candidate: Candidate; score: number } | null = null;
    for (const candidate of candidates) {
      const runs = await runAll(train, candidate);
      const fills = runs.reduce((n, r) => n + r.fills.count, 0);
      const score = sharpe(runs.flatMap((r) => r.windows.map((w) => w.pnl)));
      const killed = runs.some((r) => r.killed);
      const excluded = killed ? 'loss limit tripped in training' : fills < options.minTrainFills ? `fewer than ${options.minTrainFills} training fills` : score === null ? 'no variation in training P&L' : null;
      scores.push({ candidate: candidate.id, fills, score, excluded });
      // Strictly greater: ties go to the candidate listed first.
      if (excluded === null && score !== null && (best === null || score > best.score)) best = { candidate, score };
    }
    if (best) {
      const chosen = best.candidate;
      const trainRuns = await runAll(train, chosen);
      const testRuns = await runAll(test, chosen, true);
      const label = (r: Run, threshold: number | null): LabelledWindow[] => r.windows.map((w) => ({ regime: labelRegime(w, threshold), pnl: w.pnl }));
      let regimeSet = regimeSets.get(chosen.id);
      if (!regimeSet) {
        const threshold = fitVolThreshold(trainRuns.map((r) => r.windows));
        regimeSet = { threshold, train: trainRuns.map((r) => label(r, threshold)), test: [] };
        regimeSets.set(chosen.id, regimeSet);
      }
      for (const [i, session] of train.entries()) {
        const byCandidate = trainPnl.get(session.id) ?? new Map<string, number[]>();
        trainPnl.set(session.id, byCandidate.set(chosen.id, trainRuns[i]!.windows.map((w) => w.pnl)));
      }
      const trainMean = mean(trainRuns.flatMap((r) => r.windows.map((w) => w.pnl)));
      for (const [i, session] of test.entries()) {
        const testRun = testRuns[i]!;
        picks.push({ session, candidate: chosen });
        regimeSet.test.push(label(testRun, regimeSet.threshold));
        const pnl = testRun.windows.map((w) => w.pnl);
        const interval = blockBootstrap([pnl])?.mean90 ?? null;
        testRows.push({
          session: session.id,
          candidate: chosen.id,
          windows: pnl.length,
          trainMean,
          testMean: mean(pnl),
          testMean90: interval,
          status: interval === null || pnl.length < MIN_REGIME_WINDOWS ? 'insufficient_data' : interval[1] < trainMean ? 'degraded' : 'no_degradation_detected',
          shadow: testRun.shadow,
        });
      }
    }
    const ids = (xs: number[]): string[] => xs.map((i) => sessions[i]!.id);
    folds.push({ index, train: ids(p.train), embargo: ids(p.embargo), test: ids(p.test), selected: best?.candidate.id ?? null, scores });
  }

  const costs: CostRow[] = [];
  let baseSeries: number[][] = [];
  for (const multiplier of [...options.costMultipliers].sort((a, b) => a - b)) {
    const runs: Run[] = [];
    for (const x of picks) runs.push(await run(x.session, x.candidate, multiplier));
    const series = runs.map((r) => r.windows.map((w) => w.pnl));
    const flat = series.flat();
    if (multiplier === 1) baseSeries = series;
    const sum = (f: (r: Run) => Decimal): Decimal => fmtMoney(runs.reduce((s, r) => s + parseMoney(f(r)), 0n));
    costs.push({
      multiplier,
      sessions: runs.length,
      windows: flat.length,
      fills: runs.reduce((n, r) => n + r.fills.count, 0),
      uncertainPrints: runs.reduce((n, r) => n + r.fills.uncertain, 0),
      netPnl: sum((r) => r.portfolio.netPnl),
      feesPaid: sum((r) => r.portfolio.feesPaid),
      txCostsPaid: sum((r) => r.portfolio.txCostsPaid),
      meanPerWindow: flat.length > 0 ? mean(flat) : null,
      sharpePerWindow: sharpe(flat),
      bootstrap: blockBootstrap(series),
      killSwitchSessions: runs.flatMap((r, i) => (r.killed ? [picks[i]!.session.id] : [])),
      ledgerHeads: runs.map((r) => r.headHash),
    });
  }

  const trials = candidates.length + options.priorTrials;
  const basePnl = baseSeries.flat();
  const effective = effectiveObservations(baseSeries);
  // The spread of training scores is not used for the hurdle: those cover a different number of windows, so their
  // sampling noise is on another scale. The default, the variance under no edge, matches the test windows.
  const sr = sharpe(basePnl);
  const sh = shape(basePnl);
  const dsr = sr !== null && sh !== null ? deflatedSharpe({ sharpe: sr, observations: effective, skew: sh.skew, kurtosis: sh.kurtosis, trials }) : null;
  const trainMean = trainingMeanOnce([...trainPnl.values()].map((byCandidate) => [...byCandidate.values()]));
  const regimes = [...regimeSets].flatMap(([id, s]) => compareRegimes(id, s.train, s.test));
  const sessionRows = sessions.map(({ id, fixture }): SessionRow => ({
    id,
    symbol: fixture.header.symbol,
    venue: fixture.header.venue,
    contentHash: fixtureContentHash(fixture),
    synthetic: fixture.header.synthetic,
    events: fixture.events.length,
    tradesWithoutSide: fixture.events.filter((e) => e.type === 'trade' && e.aggressor !== 'buy' && e.aggressor !== 'sell').length,
    observations: observations.get(id) ?? null,
  }));
  const { verdict, reasons } = judge({ sessions, observed: sessionRows, folds, costs, dsr: dsr?.dsr ?? null, effectiveObservations: effective, regimes, parameterBasis: options.parameterBasis });

  return {
    notice: WALK_FORWARD_NOTICE,
    verdict,
    reasons,
    sessions: sessionRows,
    options,
    trials,
    candidates: candidates.map((c) => ({ id: c.id, strategy: c.strategy ?? null, config: configToWire(c.build().config) })),
    folds,
    costs,
    walkForwardEfficiency: trainMean !== null && trainMean > 0 && basePnl.length > 0 ? mean(basePnl) / trainMean : null,
    deflatedSharpe: dsr && { ...dsr, observations: basePnl.length, effectiveObservations: effective },
    regimes,
    testSessions: testRows,
  };
}

/**
 * Missing data outranks a bad result, and synthetic input outranks both: neither can say anything about a strategy.
 * One exception: few fills at a cost level where the loss limit tripped are a result of the loss, not missing data.
 * A count or statistic outside its possible range is a gap: nothing is concluded from it. Not part of the library's
 * interface: only `walkForward` knows that its inputs belong together, and it is exported for the tests.
 */
export function judge(i: {
  sessions: readonly Session[];
  observed: ReadonlyArray<Pick<SessionRow, 'id' | 'observations' | 'tradesWithoutSide'>>;
  folds: readonly Fold[];
  costs: readonly CostRow[];
  dsr: number | null;
  effectiveObservations: number;
  regimes: readonly RegimeRow[];
  parameterBasis: WalkForwardOptions['parameterBasis'];
}): { verdict: Verdict; reasons: string[] } {
  const gaps: string[] = [];
  const failures: string[] = [];
  if (i.folds.length < MIN_FOLDS) gaps.push(`${i.folds.length} folds, at least ${MIN_FOLDS} needed`);
  const idle = i.folds.filter((f) => f.selected === null).length;
  if (idle > 0) gaps.push(`${idle} of ${i.folds.length} folds had no selectable candidate`);
  if (i.parameterBasis !== 'caller_attested') {
    gaps.push(`fees, latencies and limits are ${i.parameterBasis === 'unvalidated_config' ? 'unvalidated claims from a config file: nothing shows they match a venue or account' : 'unvalidated defaults, not those of a venue or account'}`);
  }
  // The project's loader replaces missing fields, so what it returns cannot show that the file was complete.
  const unchecked = i.sessions.filter((s) => !isSynthetic(s.fixture.header) && !isCheckedRecording(s.fixture)).map((s) => s.id);
  if (unchecked.length > 0) gaps.push(`not read with parseRecording, so missing fields would not show: ${unchecked.join(', ')}`);
  if (i.sessions.length !== i.observed.length || i.sessions.some((s, n) => s.id !== i.observed[n]!.id)) gaps.push('the observation rows do not match the sessions');
  const observationsOf = new Map(i.observed.map((s) => [s.id, s.observations]));
  const windowsOf = (ids: readonly string[]): number => ids.reduce((n, id) => n + (observationsOf.get(id)?.windows ?? 0), 0);
  /** Observations left for trades once every observed window has its two books. */
  const roomForTrades = (ids: readonly string[]): number => ids.reduce((n, id) => { const o = observationsOf.get(id); return n + (o ? o.accepted - 2 * o.observedWindows : 0); }, 0);
  const tested = i.folds.flatMap((f) => (f.selected === null ? [] : f.test));
  const used = new Set(i.folds.flatMap((f) => f.train).concat(tested));
  if (new Set(tested).size !== tested.length) gaps.push('a session is tested twice');
  const position = new Map(i.sessions.map((s, n) => [s.id, n]));
  // An unknown session has no position, so its comparison fails. Every fold checked has at least two sessions.
  const inOrder = (ids: readonly string[]): boolean => ids.every((id, n) => n === 0 || position.get(ids[n - 1]!)! < position.get(id)!);
  if (!i.folds.every((f) => f.train.length > 0 && f.test.length > 0 && inOrder([...f.train, ...f.embargo, ...f.test]))) gaps.push('a fold is not training, embargo and test sessions in time order');
  if (!i.folds.every((f) => f.selected === null || f.selected === winner(f.scores))) gaps.push('a fold did not select the best candidate of its training scores');
  if (i.folds.some((f) => f.scores.some((s) => s.fills > 0) && roomForTrades(f.train) <= 0)) gaps.push('a fold has training fills, but its observations leave no room for a trade');
  if (new Set(i.costs.map((c) => c.multiplier)).size !== i.costs.length) gaps.push('there is more than one result for a cost level');
  const unseen = [...used].filter((id) => !observationsOf.get(id));
  if (unseen.length > 0) gaps.push(`no observation counts for ${unseen.join(', ')}`);
  const eventsIn = new Map(i.sessions.map((s) => [s.id, s.fixture.events.length]));
  // An event may go unread, after the end, but none is counted twice.
  const badObserved = i.observed.filter(({ id, observations: o }) => o !== null && !(o.accepted + o.rejected <= (eventsIn.get(id) ?? 0) && [o.accepted, o.rejected, o.windows, o.observedWindows].every(isCount) && o.observedWindows <= o.windows && o.windows > 0 && o.accepted >= 2 * o.observedWindows)).map((s) => s.id);
  if (badObserved.length > 0) gaps.push(`the observation counts are not valid in ${badObserved.join(', ')}`);
  // Not a share of the fills: one such print can move the queue of several orders, and the ledger does not name them all.
  const sideless = i.observed.filter((s) => used.has(s.id) && s.tradesWithoutSide !== 0).map((s) => `${s.id} (${s.tradesWithoutSide})`);
  if (sideless.length > 0) gaps.push(`trades without an aggressor side in ${sideless.join(', ')}`);
  // The 1% is criterion I6 of docs/M2_EVALUATION_PROTOCOL.md.
  const refused = i.observed.filter(({ observations: o }) => o !== null && o.rejected * 100 > o.accepted).map((s) => s.id);
  if (refused.length > 0) gaps.push(`refused observations exceed 1% of the accepted ones in ${refused.join(', ')}`);
  // Windows nobody observed would count as quiet ones with a result of zero.
  const sparse = i.observed.filter(({ observations: o }) => o !== null && o.observedWindows * 100 < o.windows * MIN_OBSERVED_WINDOWS_PCT).map((s) => s.id);
  if (sparse.length > 0) gaps.push(`fewer than ${MIN_OBSERVED_WINDOWS_PCT}% of the windows hold two different order books in ${sparse.join(', ')}`);
  const testWindows = windowsOf(tested);
  const hasCounts = (c: CostRow): boolean => [c.sessions, c.windows, c.fills, c.uncertainPrints].every(isCount);
  // Every level that is reported has to be possible, also those that no gate below looks at.
  for (const c of i.costs) {
    const at = `at ${c.multiplier}x costs`;
    if (!hasCounts(c)) {
      gaps.push(`${at} the counts are not valid: ${c.sessions} sessions, ${c.windows} windows, ${c.fills} fills, ${c.uncertainPrints} undecidable prints`);
      continue;
    }
    if (!(Number.isSafeInteger(c.multiplier) && c.multiplier >= 1)) gaps.push(`${c.multiplier} is not a cost level`);
    const stopped = c.killSwitchSessions;
    if (new Set(stopped).size !== stopped.length || !stopped.every((id) => tested.includes(id))) gaps.push(`${at} the loss limit is said to trip in ${stopped.join(', ')}, which are not all different test sessions`);
    if (c.fills > 0 && roomForTrades(tested) <= 0) gaps.push(`${at} there are ${c.fills} fills, but the observations leave no room for a trade`);
    // Sessions start flat, so without a fill there is no fee and nothing to gain or lose but the charges per order.
    if (c.fills === 0 && (parseMoney(c.feesPaid) !== 0n || parseMoney(c.netPnl) !== -parseMoney(c.txCostsPaid))) gaps.push(`${at} a net P&L of ${c.netPnl} with fees of ${c.feesPaid} is not possible without fills`);
    // The engine has no rebates.
    if (parseMoney(c.feesPaid) < 0n || parseMoney(c.txCostsPaid) < 0n) gaps.push(`${at} fees of ${c.feesPaid} and charges of ${c.txCostsPaid} cannot be negative`);
    // Window results add up to the net P&L exactly, so the mean must be the same number and not only a close one.
    if (c.meanPerWindow !== (c.windows === 0 ? null : Number(parseMoney(c.netPnl)) / c.windows / 1e6)) {
      gaps.push(`${at} a mean of ${c.meanPerWindow} over ${c.windows} windows does not give the net P&L of ${c.netPnl}`);
    }
    if (c.sharpePerWindow !== null && !(Number.isFinite(c.sharpePerWindow) && Math.sign(c.sharpePerWindow) === Math.sign(c.meanPerWindow ?? 0))) gaps.push(`${at} a Sharpe of ${c.sharpePerWindow} does not fit a mean of ${c.meanPerWindow}`);
    if (c.meanPerWindow !== null && c.meanPerWindow <= 0 && c.bootstrap !== null && c.bootstrap.mean90[0] > 0) gaps.push(`${at} the interval of mean P&L per window is above zero, but the mean itself is not`);
    if (c.sessions !== tested.length || c.windows !== testWindows) gaps.push(`${at} the result covers ${c.sessions} sessions and ${c.windows} windows, the test folds ${tested.length} and ${testWindows}`);
    if (c.bootstrap !== null && !isInterval(c.bootstrap.mean90)) gaps.push(`${at} the interval of mean P&L per window is not valid: ${c.bootstrap.mean90.join(' to ')}`);
    else if (c.bootstrap !== null && !isDrawdown(c.bootstrap.drawdown)) gaps.push(`${at} the drawdown percentiles are not valid: ${Object.values(c.bootstrap.drawdown).join(', ')}`);
  }
  // Costs change behaviour, so each level is its own replay and has to hold up on its own.
  for (const multiplier of [1, STRESS_MULTIPLIER]) {
    const c = i.costs.find((row) => row.multiplier === multiplier);
    if (!c) throw new RangeError(`no result at ${multiplier}x costs`);
    if (!hasCounts(c)) continue;
    const at = `at ${multiplier}x costs`;
    if (c.fills < MIN_TEST_FILLS) (c.killSwitchSessions.length > 0 ? failures : gaps).push(`${at} ${c.fills} test fills, at least ${MIN_TEST_FILLS} needed`);
    if (c.uncertainPrints * 20 > c.fills) gaps.push(`${at} ${c.uncertainPrints} undecidable prints exceed 5% of ${c.fills} fills`);
    if (c.bootstrap === null) gaps.push(`${at} too little test data to estimate an interval`);
    else if (c.bootstrap.mean90[0] <= 0) failures.push(`${at} the 90% interval of mean P&L per window reaches zero or below`);
    if (c.killSwitchSessions.length > 0) failures.push(`${at} the loss limit tripped in ${c.killSwitchSessions.join(', ')}`);
  }
  for (const r of i.regimes) if (!isValidRow(r)) gaps.push(`the numbers of ${r.candidate} in regime ${r.regime} are not valid`);
  const selected = new Set(i.folds.flatMap((f) => (f.selected === null ? [] : [f.selected])));
  // Regimes split the same windows, so in money units their totals add up to the net P&L at base costs.
  const units = (m: number | null, windows: number): number => Math.round((m ?? 0) * windows * 1e6);
  const isMoney = (m: number | null, windows: number): boolean => m === null || m === units(m, windows) / windows / 1e6;
  for (const r of i.regimes) if (!isMoney(r.trainMean, r.trainWindows) || !isMoney(r.testMean, r.testWindows)) gaps.push(`the means of ${r.candidate} in regime ${r.regime} are not sums of money over their windows`);
  const byRegime = sum(i.regimes.filter((r) => selected.has(r.candidate)).map((r) => units(r.testMean, r.testWindows)));
  if (byRegime !== Number(parseMoney(i.costs.find((row) => row.multiplier === 1)!.netPnl))) gaps.push('the regime means do not add up to the net P&L at 1x costs');
  for (const id of selected) {
    const rows = i.regimes.filter((r) => r.candidate === id);
    const chosen = i.folds.filter((f) => f.selected === id);
    // Every window has one regime, `no_data` included. Training counts from the first fold that chose the candidate.
    const [train, test] = [windowsOf(chosen[0]!.train), windowsOf(chosen.flatMap((f) => f.test))];
    if (new Set(rows.map((r) => r.regime)).size !== rows.length || rows.reduce((n, r) => n + r.trainWindows, 0) !== train || rows.reduce((n, r) => n + r.testWindows, 0) !== test) {
      gaps.push(`the regimes of ${id} do not add up to its ${train} training and ${test} test windows`);
    }
    const regimes = new Set(rows.filter(isTestable).map((r) => r.regime));
    if (regimes.size < 2) gaps.push(`${id} was testable in ${regimes.size} regimes, at least 2 needed with ${MIN_REGIME_WINDOWS} windows in both training and test`);
  }
  const base = i.costs.find((row) => row.multiplier === 1)!;
  if (i.dsr === null) gaps.push('too little test variation for a deflated Sharpe');
  else if (base.sharpePerWindow === null) gaps.push('there is a deflated Sharpe, but no Sharpe that it could come from');
  else if (!(i.dsr >= 0 && i.dsr <= 1)) gaps.push(`deflated Sharpe ${i.dsr} is not a probability`);
  const baseWindows = base.windows;
  if (!(i.effectiveObservations >= 0 && i.effectiveObservations <= baseWindows)) gaps.push(`the effective number of test windows is not valid: ${i.effectiveObservations} of ${baseWindows}`);
  else if (i.dsr !== null && i.effectiveObservations < MIN_EFFECTIVE_WINDOWS) gaps.push(`test windows are worth ${i.effectiveObservations.toFixed(1)} independent ones, at least ${MIN_EFFECTIVE_WINDOWS} needed`);

  if (i.dsr !== null && i.dsr < MIN_DSR) failures.push(`deflated Sharpe ${i.dsr.toFixed(3)} is below ${MIN_DSR}`);
  for (const r of i.regimes) if (r.status === 'degraded') failures.push(`${r.candidate} degraded in regime ${r.regime}`);

  const reasons = [...gaps, ...failures];
  if (i.sessions.some((s) => isSynthetic(s.fixture.header))) return { verdict: 'mechanics_only', reasons: ['synthetic sessions: this checks the tooling and says nothing about a strategy', ...reasons] };
  if (gaps.length > 0) return { verdict: 'inconclusive', reasons };
  return failures.length > 0 ? { verdict: 'rejected', reasons } : { verdict: 'not_rejected', reasons: [] };
}
