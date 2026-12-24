/**
 * Plain-language summary of a walk-forward report. It only restates the report: every number comes from there,
 * and it draws no conclusion of its own.
 */
import { dec, table } from '../cli/format.js';
import type { EvaluationConfig } from './config.js';
import type { MissReason, ShadowOutcome } from './shadow.js';
import type { Verdict, WalkForwardReport } from './walk-forward.js';

/** The parameters behind a report. `source` says whether a config file supplied them. */
export interface ReportConfig {
  source: 'project_defaults' | 'config_file';
  /** `evaluationConfigHash` of `values`. */
  sha256: string;
  values: EvaluationConfig;
}

const VERDICTS: Record<Verdict, string> = {
  mechanics_only: 'This run checks the tooling only. It says nothing about any strategy.',
  inconclusive: 'The data or the assumptions cannot support a conclusion, good or bad.',
  rejected: 'The strategy failed at least one check on these sessions.',
  not_rejected: 'No check failed. That is not evidence of profitability.',
};

const OUTCOMES: Record<ShadowOutcome, string> = {
  filled: 'filled in full',
  partial: 'filled in part, then cancelled',
  missed: 'cancelled without a fill',
  open_at_end: 'still open when the recording ended',
  rejected_by_venue: 'refused by the modelled venue',
  never_live: 'not yet live when the recording ended',
};

const MISS_REASONS: Record<MissReason, string> = {
  price_not_traded: 'nothing traded at our price while the order was in play',
  queue_not_cleared: 'the assumed queue ahead of us took the volume',
  exhausted_ahead: 'the volume ran out before reaching us',
  insufficient_volume: 'filled in part, then no more volume came',
  outside_live_interval: 'the volume came while the order was on its way in or just after its cancel',
  undecidable_stale_print: 'a trade was reported too late to tell',
};

/** Numbers for reading; the JSON has them in full. */
const num = (x: number | null | undefined): string => (x === null || x === undefined ? '-' : x.toFixed(4));
const range = (r: readonly [number, number] | null | undefined): string => (r ? `${num(r[0])} to ${num(r[1])}` : '-');

function dataLines(r: WalkForwardReport): string[] {
  const first = r.sessions[0]!;
  const synthetic = r.sessions.filter((s) => s.synthetic).length;
  const kind = synthetic === r.sessions.length ? 'all synthetic' : synthetic === 0 ? 'none marked synthetic' : `${synthetic} of them synthetic`;
  const used = new Set(r.folds.flatMap((f) => [...f.train, ...f.test]));
  const unused = r.sessions.filter((s) => !used.has(s.id)).map((s) => s.id);
  const seen = r.sessions.flatMap((s) => (s.observations ? [s.observations] : []));
  const total = (f: (o: { accepted: number; rejected: number }) => number): number => seen.reduce((n, o) => n + f(o), 0);
  return [
    `  ${r.sessions.length} sessions of ${first.symbol} on ${first.venue}, ${kind}. "Not synthetic" is what the file says; nothing here checks it.`,
    `  ${total((o) => o.accepted)} observations used, ${total((o) => o.rejected)} refused as late, out of order or malformed.`,
    `  ${r.folds.length} folds, ${r.testSessions.length} test sessions with ${r.costs[0]!.windows} windows.${unused.length > 0 ? ` Not used by any fold: ${unused.join(', ')}.` : ''}`,
  ];
}

/** Why candidates could not be chosen: without this, a fold that chose nothing looks like a fault. */
function excludedLines(r: WalkForwardReport): string[] {
  const folds = new Map<string, number>();
  for (const s of r.folds.flatMap((f) => f.scores)) {
    if (s.excluded !== null) folds.set(`${s.candidate}: ${s.excluded}`, (folds.get(`${s.candidate}: ${s.excluded}`) ?? 0) + 1);
  }
  return [...folds].map(([what, n]) => `  ${what} (${n} of ${r.folds.length} folds)`);
}

function parameterLines(r: WalkForwardReport, c: ReportConfig, grid: string): string[] {
  const v = c.values;
  const attested = r.options.parameterBasis === 'caller_attested';
  return [
    c.source === 'config_file'
      ? `  From a config file (sha256 ${c.sha256.slice(0, 12)}). These values are ${attested ? 'attested by the caller, not checked here' : 'your claim; not validated against any venue or account'}.`
      : '  This project\'s synthetic defaults, not validated against any venue or account. Use --config to supply your own.',
    `  note: ${v.note.replace(/\s+/g, ' ').trim()}`,
    `  maker fee ${v.makerFeeBps} bps, placement ${v.placementCost}, cancel ${v.cancelCost}, order/cancel latency ${v.orderLatencyMs}/${v.cancelLatencyMs} ms, trades and books more than ${v.maxStalenessMs} ms late refused`,
    `  order size ${v.orderQty}, max position ${v.maxPosition}, loss limit ${v.maxLoss}; ${grid} from the sessions`,
    `  ${r.trials} strategy variants counted: ${v.candidates.length} here and ${r.options.priorTrials} tried before`,
  ];
}

function fillLines(r: WalkForwardReport): string[] {
  const shadows = r.testSessions.flatMap((t) => (t.shadow ? [t.shadow] : []));
  const sum = <K extends string>(names: Record<K, string>, pick: (s: (typeof shadows)[number]) => Record<K, number>): Array<{ name: string; n: number }> =>
    (Object.keys(names) as K[]).map((k) => ({ name: names[k], n: shadows.reduce((n, s) => n + pick(s)[k], 0) })).filter((x) => x.n > 0);
  const lines = (rows: Array<{ name: string; n: number }>): string[] => rows.map((x) => `  ${String(x.n).padStart(7)}  ${x.name}`);
  const outcomes = sum(OUTCOMES, (s) => s.counts);
  const unfollowed = r.testSessions.length - shadows.length;
  const gap = unfollowed > 0 ? [`  Orders are not known for ${unfollowed} of ${r.testSessions.length} test sessions: the candidate chosen there sets no outcome horizon.`] : [];
  if (outcomes.length === 0) return [...(unfollowed > 0 ? [] : ['  No orders were placed in a test session.']), ...gap];
  const reasons = sum(MISS_REASONS, (s) => s.missReasons);
  const unknowable = shadows.reduce((n, s) => n + s.unknowableOrders, 0);
  return [
    ...lines(outcomes),
    ...(reasons.length > 0 ? ['  Why quantity went unfilled, one reason per order:', ...lines(reasons)] : []),
    `  For ${unknowable} orders the data cannot settle what would have happened; the replay made an assumption.`,
    ...gap,
  ];
}

export function summarize(r: WalkForwardReport, c: ReportConfig, grid: string): string {
  const v = c.values;
  const free = v.makerFeeBps === 0 && Number(v.placementCost) === 0 && Number(v.cancelCost) === 0;
  const excluded = excludedLines(r);
  return [
    `!! ${r.notice}`,
    '',
    `Verdict: ${r.verdict}`,
    `  ${VERDICTS[r.verdict]}`,
    ...(r.reasons.length > 0 ? ['', 'Reasons', ...r.reasons.map((x) => `  - ${x}`)] : []),
    '',
    'Data',
    ...dataLines(r),
    '',
    'Parameters',
    ...parameterLines(r, c, grid),
    ...(excluded.length > 0 ? ['', 'Candidates ruled out in training', ...excluded] : []),
    '',
    'Orders in the test sessions, base costs',
    ...fillLines(r),
    '',
    'Test sessions at higher costs, each level replayed in full',
    table(r.costs, [
      { header: 'costs', get: (x) => `${x.multiplier}x`, align: 'right' },
      { header: 'fills', get: (x) => String(x.fills), align: 'right' },
      { header: 'fees', get: (x) => dec(x.feesPaid, 4), align: 'right' },
      { header: 'net P&L', get: (x) => dec(x.netPnl, 4), align: 'right' },
      { header: 'mean per window', get: (x) => num(x.meanPerWindow), align: 'right' },
      { header: '90% interval', get: (x) => range(x.bootstrap?.mean90), align: 'right' },
      { header: 'loss limit hit', get: (x) => (x.killSwitchSessions.length > 0 ? `${x.killSwitchSessions.length} of ${x.sessions}` : 'no'), align: 'right' },
    ]),
    ...(free ? ['  All assumed costs are zero, so the higher levels repeat the first and test nothing.'] : []),
    '',
    'By market regime, base costs (mean P&L per window)',
    ...(r.regimes.length > 0
      ? [
          table(r.regimes, [
            { header: 'candidate', get: (x) => x.candidate },
            { header: 'regime', get: (x) => x.regime },
            { header: 'train n', get: (x) => String(x.trainWindows), align: 'right' },
            { header: 'test n', get: (x) => String(x.testWindows), align: 'right' },
            { header: 'train mean', get: (x) => num(x.trainMean), align: 'right' },
            { header: 'test mean', get: (x) => num(x.testMean), align: 'right' },
            { header: 'status', get: (x) => x.status },
          ]),
        ]
      : ['  No candidate was selected, so there is nothing to compare.']),
    '',
    'Limits',
    '  - Fills are assumed by a back-of-queue model that has never been checked against real orders.',
    '  - Our orders do not move the replayed market, and latency is a fixed number.',
    '  - Regime labels use the whole window, so they are hindsight.',
    '  - Thresholds are conventions; intervals only resample what these sessions contain.',
    ...(r.sessions.some((s) => !s.synthetic) ? ['  - Output computed from recorded data stays private until the owner clears it (docs/OWNER_GATE_STATUS.md, C2).'] : []),
    '',
  ].join('\n');
}
