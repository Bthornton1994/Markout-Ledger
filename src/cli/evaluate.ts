#!/usr/bin/env node
/**
 * Walk-forward evaluation CLI. Offline: reads fixtures (or generates synthetic ones) and writes one report.
 *
 *   npx tsx src/cli/evaluate.ts --prior-trials <n> [--sessions 8 | --fixtures a.jsonl,b.jsonl,...] [--config my.json]
 *                               [--train 3] [--test 1] [--embargo 0] [--anchored] [--out out/evaluation]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_WALK_FORWARD,
  candidatesFromConfig,
  defaultEvaluationConfig,
  describeGrid,
  evaluationConfigHash,
  parseEvaluationConfig,
  parseFixtureList,
  parseRecording,
  summarize,
  walkForward,
  type ReportConfig,
  type Session,
  type TestSessionRow,
  type WalkForwardReport,
} from '../evaluation/index.js';
import { checkNotInputs, checkPublishable, publishTogether } from '../evaluation/publish.js';
import { baselineParams, generateSyntheticFixture } from '../market/synthetic.js';
import { table } from './format.js';

const JSON_NAME = 'walk-forward.json';
const TEXT_NAME = 'summary.txt';
const DAY_MS = 86_400_000;
const MAX_SYNTHETIC_SESSIONS = 1000;

/** Different seeds of the baseline generator, one simulated day apart. */
function syntheticSessions(count: number): Session[] {
  if (count > MAX_SYNTHETIC_SESSIONS) throw new RangeError(`--sessions must be at most ${MAX_SYNTHETIC_SESSIONS}, got ${count}`);
  return Array.from({ length: count }, (_, i) => {
    const p = baselineParams();
    return { id: `synthetic-${i + 1}`, fixture: generateSyntheticFixture({ ...p, seed: p.seed + i, startTime: p.startTime + i * DAY_MS }) };
  });
}

/** Errors from the readers name a field or a line, not the file. */
function reading<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (err) {
    throw new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Per fold and per session: what the summary leaves out. */
function details(report: WalkForwardReport): string {
  const num = (x: number): string => x.toFixed(4);
  const d = report.deflatedSharpe;
  /** A dash where nothing was measured: a zero would read as a result. */
  const bps = (m: { avgBps: string | null } | undefined): string => (m && m.avgBps !== null ? `${m.avgBps}bps` : '-');
  const wentLive = (t: TestSessionRow): boolean => t.shadow !== null && t.shadow.counts.filled + t.shadow.counts.partial + t.shadow.counts.missed + t.shadow.counts.open_at_end > 0;
  return [
    'Folds',
    table(report.folds, [
      { header: 'fold', get: (f) => String(f.index + 1), align: 'right' },
      { header: 'train', get: (f) => `${f.train[0]}..${f.train[f.train.length - 1]}` },
      { header: 'test', get: (f) => f.test.join(' ') },
      { header: 'selected', get: (f) => f.selected ?? '(none)' },
    ]),
    ...(d ? [`Deflated Sharpe ${num(d.dsr)} on ${d.observations} windows worth ${d.effectiveObservations.toFixed(1)} independent ones (approximate; can only block)`] : []),
    '',
    'Test sessions in time order, base costs',
    table(report.testSessions, [
      { header: 'session', get: (t) => t.session },
      { header: 'train mean', get: (t) => num(t.trainMean), align: 'right' },
      { header: 'test mean', get: (t) => num(t.testMean), align: 'right' },
      { header: 'status', get: (t) => t.status },
      { header: 'fill bps', get: (t) => (wentLive(t) ? t.shadow!.fillRateBps.pessimistic : '-'), align: 'right' },
      { header: 'if front', get: (t) => (wentLive(t) ? t.shadow!.fillRateBps.frontOfQueue : '-'), align: 'right' },
      { header: 'filled markout', get: (t) => bps(t.shadow?.filledMarkout), align: 'right' },
      { header: 'missed markout', get: (t) => bps(t.shadow?.missedMarkout), align: 'right' },
      { header: 'untraded (hyp.)', get: (t) => bps(t.shadow?.untradedMarkout), align: 'right' },
    ]),
  ].join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string' },
      fixtures: { type: 'string' },
      config: { type: 'string' },
      train: { type: 'string' },
      test: { type: 'string' },
      embargo: { type: 'string' },
      anchored: { type: 'boolean', default: false },
      'prior-trials': { type: 'string' },
      out: { type: 'string', default: join('out', 'evaluation') },
    },
  });
  const count = (name: string, text: string | undefined, fallback: number): number => {
    if (text === undefined) return fallback;
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new RangeError(`--${name} must be a whole number, got ${text}`);
    return Number(text);
  };
  if (values['prior-trials'] === undefined) {
    throw new RangeError('--prior-trials is required: how many variants were already tried, discarded ones included (0 if none)');
  }
  if (values.fixtures !== undefined && values.sessions !== undefined) throw new RangeError('use either --fixtures or --sessions');
  const { config: configPath } = values;
  const fixtures = values.fixtures === undefined ? null : parseFixtureList(values.fixtures);
  const inputs = [...(configPath === undefined ? [] : [configPath]), ...(fixtures ?? []).map((f) => f.path)];
  // Found out now rather than after a long run.
  checkPublishable(values.out, [JSON_NAME, TEXT_NAME], undefined, inputs);
  checkNotInputs(values.out, [JSON_NAME, TEXT_NAME], inputs);
  const config = configPath === undefined ? defaultEvaluationConfig() : reading(`config ${configPath}`, () => parseEvaluationConfig(readFileSync(configPath, 'utf8')));
  const used: ReportConfig = { source: configPath === undefined ? 'project_defaults' : 'config_file', sha256: evaluationConfigHash(config), values: config };

  const sessions = fixtures !== null
    ? fixtures.map(({ id, path }): Session => ({ id, fixture: reading(`fixture ${path}`, () => parseRecording(readFileSync(path, 'utf8'))) }))
    : syntheticSessions(count('sessions', values.sessions, 8));
  const header = sessions[0]?.fixture.header;
  if (!header) throw new RangeError('--sessions must be at least 1');

  const report = await walkForward(sessions, candidatesFromConfig(config, header), {
    ...DEFAULT_WALK_FORWARD,
    trainSessions: count('train', values.train, DEFAULT_WALK_FORWARD.trainSessions),
    testSessions: count('test', values.test, DEFAULT_WALK_FORWARD.testSessions),
    embargoSessions: count('embargo', values.embargo, DEFAULT_WALK_FORWARD.embargoSessions),
    mode: values.anchored ? 'anchored' : 'rolling',
    priorTrials: count('prior-trials', values['prior-trials'], 0),
    // Never `caller_attested` here: a file on disk is a claim, so this command cannot reach `not_rejected`.
    parameterBasis: configPath === undefined ? 'unvalidated_defaults' : 'unvalidated_config',
  });

  const summary = summarize(report, used, describeGrid(header));
  // Printed only once it is on disk, so a failed run shows no verdict.
  const remark = publishTogether(values.out, { [JSON_NAME]: JSON.stringify({ ...report, config: used }, null, 2) + '\n', [TEXT_NAME]: summary }, { inputs });
  console.log(summary);
  console.log(details(report));
  console.log(`\nWrote ${join(values.out, JSON_NAME)} and ${join(values.out, TEXT_NAME)}`);
  if (remark !== null) console.error(`Note: ${remark}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
