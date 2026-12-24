// Full runs through the evaluator: orders that never rested, fold designs, the loss limit under stress, sparse
// books, and the checks made before the first replay.
import { describe, expect, it } from 'vitest';
import { MAX_PRIOR_TRIALS, parseRecording, shadowReport, shape, sharpe, walkForward, windowObservations, type Candidate, type Session, type WalkForwardOptions } from '../src/evaluation/index.js';
import { DEFAULT_BASE, DEFAULT_POLICY, DeterministicController, MarketMakerPolicy, ScriptedPolicy, baselineParams, generateSyntheticFixture, parseFixture, parseMoney, parsePrice, parseQty, replay, serializeFixture, type Fixture, type PolicyDecision, type PolicyInput, type ReplayConfig } from '../src/index.js';
import { T0, book, fixedQuotePolicy, flatBooks, makeFixture, testConfig, trade } from './helpers.js';

const DAY = 86_400_000;
const synthetic = (n: number, seed = 42): Session[] =>
  Array.from({ length: n }, (_, i) => {
    const p = baselineParams();
    return { id: `s${i}`, fixture: generateSyntheticFixture({ ...p, seed: seed + i, startTime: p.startTime + i * DAY }) };
  });
const maker = (bps: bigint, o: { steered?: boolean; config?: Partial<ReplayConfig> } = {}): Candidate => ({
  id: `mm${bps}`,
  build: () => ({
    policy: new MarketMakerPolicy({ ...DEFAULT_POLICY, baseHalfSpreadBps: bps }),
    controller: o.steered ? new DeterministicController() : null,
    config: testConfig({ steering: o.steered ? 'enabled' : 'disabled', ...o.config }),
  }),
});
const options = (o: Partial<WalkForwardOptions> = {}): WalkForwardOptions => ({
  trainSessions: 2, testSessions: 1, embargoSessions: 0, mode: 'rolling', costMultipliers: [1, 2, 3], priorTrials: 0, minTrainFills: 1, parameterBasis: 'caller_attested', ...o,
});
const edited = (s: Session, header: Partial<Fixture['header']>): Session => ({ ...s, fixture: { ...s.fixture, header: { ...s.fixture.header, ...header } } });
/** The replay `walkForward` makes of one session at base cost, made directly. */
const alone = (s: Session, c: Candidate) => {
  const spec = c.build();
  return replay({ fixture: s.fixture, ...spec, config: { ...spec.config, runId: `${s.id}/${c.id}/cost1x` } });
};

describe('orders that never rested on the book', () => {
  const pull: PolicyDecision = { intent: 'pull', bid: null, ask: null, reason: 'test' };
  const bidAt = (ticks: Record<number, string>) => new ScriptedPolicy((i: PolicyInput): PolicyDecision => {
    const price = ticks[i.tick];
    return price === undefined ? pull : { intent: 'quote', bid: { price: parsePrice(price), qty: parseQty('1') }, ask: null, reason: 'test' };
  });
  const run = async (fixture: Fixture, policy: ScriptedPolicy, orderLatencyMs = 50) => {
    const base = testConfig({ steering: 'disabled' });
    const r = await replay({ fixture, policy, controller: null, config: { ...base, execution: { ...base.execution, orderLatencyMs } } });
    return { r, report: shadowReport(r.ledger.all(), 1000) };
  };
  const never = { filledQty: '0.000000', missReason: null, liveAt: null, queueAheadAtLive: null, unknowable: [], missedQty: '0.000000', untradedQty: '0.000000', missedMarkout: null, untradedMarkout: null };

  it('reports a venue rejection as such, and leaves it out of the fill rate and the misses', async () => {
    // Bid 100.00 at 600 crosses the book that has fallen to 99.90 by 650. The bid at 1200 rests; 2.5 trades behind a queue of 2.
    const books = [...flatBooks(0, 600, '100.00', '100.10'), ...flatBooks(620, 6000, '99.80', '99.90')];
    const { r, report } = await run(makeFixture([...books, trade(1400, '99.80', '2.5', 'sell')], { durationMs: 6000 }), bidAt({ 2: '100.00', 4: '99.80' }));
    expect(r.ledger.ofType('order_rejected').map((e) => e.reason)).toEqual(['post_only_would_cross']);
    expect(report.orders[0]).toMatchObject({ outcome: 'rejected_by_venue', ...never });
    expect(report.orders[1]).toMatchObject({ outcome: 'partial', filledQty: '0.500000' });
    expect(report.counts).toMatchObject({ rejected_by_venue: 1, partial: 1, missed: 0 });
    expect(report).toMatchObject({ submittedQty: '2.000000', fillRateBps: { pessimistic: '5000', frontOfQueue: '10000' } });
  });

  it('reports an order sent before any book as rejected', async () => {
    const { r, report } = await run(makeFixture([book(1000, '100.00', '100.10')], { durationMs: 6000 }), bidAt({ 0: '100.00' }));
    expect(r.ledger.ofType('order_rejected').map((e) => e.reason)).toEqual(['no_book']);
    expect(report.orders).toHaveLength(1);
    expect(report.orders[0]).toMatchObject({ outcome: 'rejected_by_venue', ...never });
  });

  it('reports an order the recording ended on as never live, not as missed or open', async () => {
    // Sent at 5700 with 500 ms latency; the recording ends at 6000. The print would have filled it.
    const { report } = await run(makeFixture([...flatBooks(0, 6000, '100.00', '100.10'), trade(5900, '100.00', '9', 'sell')], { durationMs: 6000 }), bidAt({ 19: '100.00' }), 500);
    expect(report.orders).toHaveLength(1);
    expect(report.orders[0]).toMatchObject({ outcome: 'never_live', ...never, frontOfQueueQty: '0.000000' });
    expect(report).toMatchObject({ counts: { never_live: 1, open_at_end: 0, missed: 0 }, eligiblePrintQty: '0.000000', openResidualQty: '0.000000', fillRateBps: { pessimistic: '0', frontOfQueue: '0' } });
  });
});

describe('fold designs through full runs', () => {
  it('keeps an embargoed session out of every result', async () => {
    const a = synthetic(4);
    const b = [a[0]!, a[1]!, synthetic(4, 900)[2]!, a[3]!];
    const results = async (sessions: Session[], embargoSessions: number) => {
      const { sessions: rows, ...rest } = await walkForward(sessions, [maker(5n), maker(12n)], options({ embargoSessions }));
      return { rows, rest };
    };
    const [ea, eb] = [await results(a, 1), await results(b, 1)];
    expect(ea.rest.folds.map((f) => [f.train, f.embargo, f.test])).toEqual([[['s0', 's1'], ['s2'], ['s3']]]);
    expect(eb.rows[2]!.contentHash).not.toBe(ea.rows[2]!.contentHash);
    expect(eb.rest).toEqual(ea.rest);
    expect(ea.rows.map((s) => s.observations === null)).toEqual([false, false, true, false]);
    // Guard: without the embargo the same swap does change the result.
    expect((await results(b, 0)).rest).not.toEqual((await results(a, 0)).rest);
  });

  it('scores an anchored fold on every earlier session, and a rolling one on the latest only', async () => {
    const s = synthetic(4);
    const c = maker(8n);
    const pnl = await Promise.all(s.map(async (x) => windowObservations(await alone(x, c)).map((w) => w.pnl)));
    const scores = async (mode: 'anchored' | 'rolling') => (await walkForward(s, [c], options({ mode }))).folds.map((f) => f.scores[0]!.score);
    expect(await scores('anchored')).toEqual([sharpe(pnl.slice(0, 2).flat()), sharpe(pnl.slice(0, 3).flat())]);
    expect(await scores('rolling')).toEqual([sharpe(pnl.slice(0, 2).flat()), sharpe(pnl.slice(1, 3).flat())]);
  });

  it('really steers a steered candidate, with nothing carried over from other sessions', async () => {
    const s = synthetic(4);
    const steered = maker(5n, { steered: true });
    const r = await walkForward(s, [steered], options());
    const direct = await Promise.all([s[2]!, s[3]!].map((x) => alone(x, steered)));
    expect(r.costs[0]!.ledgerHeads).toEqual(direct.map((d) => d.ledger.headHash));
    for (const d of direct) expect(d.summary.instructions.finalVersion).toBeGreaterThan(0);
    const unsteered = await walkForward(s, [maker(5n)], options());
    expect(r.costs[0]!.netPnl).not.toBe(unsteered.costs[0]!.netPnl);
    expect(r.candidates[0]!.config).toMatchObject({ steering: 'enabled' });
  });

  it('runs one replay at a time, so that only one ledger is in memory', async () => {
    const sequence: number[] = [];
    let builds = 0;
    const c: Candidate = {
      id: 'c',
      build: () => {
        const me = builds++;
        const inner = new MarketMakerPolicy(DEFAULT_POLICY);
        return { policy: { id: 'counted', decide: (i: PolicyInput) => { if (sequence.at(-1) !== me) sequence.push(me); return inner.decide(i); } }, controller: null, config: testConfig({ steering: 'disabled' }) };
      },
    };
    await walkForward(synthetic(4), [c], options());
    expect(sequence.length).toBeGreaterThan(4);
    expect(new Set(sequence).size).toBe(sequence.length);
  });
});

describe('a loss limit that trips only under stressed costs', () => {
  it('stops trading at 2x, is reported at 2x, and leaves the base run alone', async () => {
    const risk = { ...DEFAULT_BASE.risk, maxLoss: parseMoney('4') };
    const r = await walkForward(synthetic(5), [maker(5n, { config: { risk } })], options());
    const [one, two] = r.costs;
    expect(r.folds.every((f) => f.selected === 'mm5')).toBe(true);
    expect(one!.killSwitchSessions).toEqual([]);
    expect(two!.killSwitchSessions).toEqual(['s2', 's3', 's4']);
    // Rescaling the 1x result would keep every fill; a replay at 2x stops at the limit and has fewer.
    expect(two!.fills).toBeLessThan(one!.fills);
    expect(r.reasons).toContain('at 2x costs the loss limit tripped in s2, s3, s4');
    expect(r.reasons.join()).not.toMatch(/at 1x costs the loss limit/);
  });
});

/** Without the fields that only generated files have. */
const recordedProvenance = ({ description, timeBasis }: Fixture['header']['provenance']): Fixture['header']['provenance'] => ({ source: 'recorded', description, timeBasis });

describe('sessions in which nothing was recorded', () => {
  /** Made up. Wide quotes, prints on both sides, and a book pair in every window; the last `empty` sessions hold no event. */
  const run = (empty: number, sideless: (session: number, n: number) => boolean = () => false, read: (text: string, session: number) => Fixture = parseRecording) => {
    const sessions = Array.from({ length: 8 }, (_, i): Session => {
      const events = Array.from({ length: 100 }, (_, j) => {
        const t = j * 3000 + 10;
        return [book(t, '100', '101'), book(t + 50, j % 2 ? '100.10' : '100', '101'), ...(j % 4 === 0 ? [] : [trade(t + 500, '100', '4', sideless(i, j) ? 'unknown' : 'sell'), trade(t + 600, '101', '4', 'buy')])];
      }).flat();
      const f = makeFixture(i >= 8 - empty ? [] : events, { durationMs: 300_000 });
      const { syntheticLabel: _label, ...header } = f.header;
      const shift = i * DAY;
      const recorded: Fixture = { header: { ...header, synthetic: false, provenance: recordedProvenance(header.provenance), startTime: T0 + shift, endTime: T0 + shift + 300_000 }, events: f.events.map((e) => ({ ...e, obsTime: e.obsTime + shift, marketTime: e.marketTime + shift })) };
      return { id: `s${i}`, fixture: read(serializeFixture(recorded), i) };
    });
    const candidate: Candidate = { id: 'wide', build: () => ({ policy: fixedQuotePolicy({ bid: '100', ask: '101' }), controller: null, config: testConfig({ steering: 'disabled' }) }) };
    return walkForward(sessions, [candidate], options({ trainSessions: 3, mode: 'anchored' }));
  };

  it('does not take them for quiet ones', async () => {
    const r = await run(4);
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons).toEqual(['fewer than 90% of the windows hold two different order books in s4, s5, s6, s7']);
    expect(r.sessions.at(-1)!.observations).toEqual({ accepted: 0, rejected: 0, windows: 100, observedWindows: 0 });
  });

  it('does not take a book that was sent again for a second one', async () => {
    // In 11 of the 100 windows of s6 the second book is the first one again, observed 50 ms later under its own event id.
    const resend = (text: string, session: number): Fixture => {
      if (session !== 6) return parseRecording(text);
      const { header, events } = parseFixture(text);
      const books = events.filter((e) => e.type === 'book');
      for (let n = 0; n < 11; n++) Object.assign(books[2 * n + 1]!, { bids: books[2 * n]!.bids, asks: books[2 * n]!.asks, marketTime: books[2 * n]!.marketTime });
      return parseRecording(serializeFixture({ header, events }));
    };
    const r = await run(0, undefined, resend);
    expect(r).toMatchObject({ verdict: 'inconclusive', reasons: ['fewer than 90% of the windows hold two different order books in s6'] });
    expect(r.sessions[6]!.observations).toMatchObject({ rejected: 0, windows: 100, observedWindows: 89 });
  });

  it('does not trust fills that rest on prints without an aggressor side', async () => {
    // One such print in a training session, two in a test session. However few, they can move the queue of any order.
    const r = await run(0, (session, n) => (session === 1 && n === 5) || (session === 6 && (n === 5 || n === 6)));
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons).toEqual(['trades without an aggressor side in s1 (1), s6 (2)']);
    expect(r.sessions.map((s) => s.tradesWithoutSide)).toEqual([0, 1, 0, 0, 0, 0, 2, 0]);
  });

  it('is the only thing wrong with them', async () => {
    expect(await run(0)).toMatchObject({ verdict: 'not_rejected', reasons: [] });
  });

  it.each([
    ['a null seq', '"seq":0,', '"seq":null,', /^line 2: seq must be a whole number, got null$/],
    ['no eventId', /"eventId":"[^"]*",/, '', /^line 2: eventId must be a text that is not blank, got nothing$/],
  ])('refuses %s, which the ordinary loader would hide', async (_name, field, damaged, message) => {
    const damage = (text: string): string => {
      const out = text.replace(field, damaged);
      expect(out).not.toBe(text);
      return out;
    };
    expect(() => run(0, undefined, (text, i) => parseRecording(i === 3 ? damage(text) : text))).toThrow(message);
    const r = await run(0, undefined, (text, i) => (i === 3 ? parseFixture(damage(text)) : parseRecording(text)));
    expect(r).toMatchObject({ verdict: 'inconclusive', reasons: ['not read with parseRecording, so missing fields would not show: s3'] });
  });

  it.each<[string, (h: Fixture['header']) => unknown, string]>([
    ['symbol', (h) => ({ ...h, symbol: ' ' }), '" "'],
    ['venue', (h) => ({ ...h, venue: '' }), '""'],
    ['provenance.description', ({ provenance: { description: _d, ...p }, ...h }) => ({ ...h, provenance: p }), 'nothing'],
    ['provenance.timeBasis.obsTime', ({ provenance: { timeBasis: _t, ...p }, ...h }) => ({ ...h, provenance: p }), 'nothing'],
    ['provenance.timeBasis.obsTime', (h) => ({ ...h, provenance: { ...h.provenance, timeBasis: { ...h.provenance.timeBasis, obsTime: ' ' } } }), '" "'],
    ['provenance.timeBasis.marketTime', (h) => ({ ...h, provenance: { ...h.provenance, timeBasis: { ...h.provenance.timeBasis, marketTime: 5 } } }), '5'],
  ])('refuses a header without a usable %s', async (name, change, got) => {
    const [first, ...rest] = serializeFixture(makeFixture([book(10, '100', '101')])).split('\n');
    const text = [JSON.stringify(change(JSON.parse(first!) as Fixture['header'])), ...rest].join('\n');
    expect(() => parseRecording(text)).toThrow(`header: ${name} must be a text that is not blank, got ${got}`);
  });

  it.each([
    ['blockNumber', '"type":"book"', '"blockNumber":null,"type":"book"', 'line 2: blockNumber must be a whole number, got null'],
    ['blockNumber', '"type":"book"', '"blockNumber":"7","type":"book"', 'line 2: blockNumber must be a whole number, got "7"'],
    ['priceScale', '"priceScale":1000000', '"priceScale":[1000000]', 'header: priceScale must be a number, got [1000000]'],
    ['qtyScale', '"qtyScale":1000000', '"qtyScale":"1000000"', 'header: qtyScale must be a number, got "1000000"'],
  ])('refuses a %s the ordinary loader would convert: %s to %s', async (_name, from, to, message) => {
    const text = serializeFixture(makeFixture([book(10, '100', '101')]));
    expect(text).toContain(from);
    expect(() => parseRecording(text.replace(from, to))).toThrow(message);
    expect(parseRecording(text.replace('"type":"book"', '"blockNumber":7,"type":"book"')).events[0]!.blockNumber).toBe(7);
  });

  it('hands out checked recordings that cannot be changed afterwards', async () => {
    let first: Fixture | undefined;
    await run(0, undefined, (text) => { const f = parseRecording(text); first ??= f; return f; });
    expect(() => { first!.events = []; }).toThrow(TypeError);
    expect(() => { first!.events.pop(); }).toThrow(TypeError);
    expect(() => { first!.events[0]!.seq = 9; }).toThrow(TypeError);
    expect(() => { first!.header.synthetic = true; }).toThrow(TypeError);
    expect(() => { first!.header.provenance.description = ''; }).toThrow(TypeError);
    const b = first!.events.find((e) => e.type === 'book')!;
    expect(() => { b.bids[0]!.size = 1n; }).toThrow(TypeError);
    expect(() => { b.asks.pop(); }).toThrow(TypeError);
  });
});

describe('books too sparse to label a market', () => {
  it('runs to the end, labels nothing, and stays inconclusive', async () => {
    // One book per 12 s session of four windows, and one print: no window sees two books to compare.
    const sessions = Array.from({ length: 7 }, (_, i): Session => {
      const f = makeFixture([book(100, '100.00', '100.10'), trade(800, '100.00', '2.5', 'sell')], { durationMs: 12_000 });
      const shift = i * DAY;
      const { syntheticLabel: _label, ...unlabelled } = f.header;
      const header = { ...unlabelled, synthetic: false, provenance: recordedProvenance(f.header.provenance), startTime: T0 + shift, endTime: T0 + shift + 12_000 };
      return { id: `s${i}`, fixture: { header, events: f.events.map((e) => ({ ...e, obsTime: e.obsTime + shift, marketTime: e.marketTime + shift })) } };
    });
    const candidate: Candidate = { id: 'fixed', build: () => ({ policy: fixedQuotePolicy({ bid: '100.00' }), controller: null, config: testConfig({ steering: 'disabled' }) }) };
    const r = await walkForward(sessions, [candidate], options());
    expect(r.folds).toHaveLength(5);
    expect(r.costs[0]).toMatchObject({ windows: 20, fills: 5 });
    expect(r.regimes).toHaveLength(1);
    expect(r.regimes[0]).toMatchObject({ regime: 'no_data', trainWindows: 8, testWindows: 20, status: 'insufficient_data' });
    // The book at 100 ms is the latest one, so no mid is known at the print's horizon or later.
    expect(r.testSessions[0]!.shadow).toMatchObject({ missedMarkout: { measured: 0 }, untradedMarkout: { measured: 0 } });
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons).toContain('fixed was testable in 0 regimes, at least 2 needed with 30 windows in both training and test');
  });
});

describe('sessions that follow each other without a pause', () => {
  const LENGTH = 12_000;
  /** Session `i` starts where the one before it ends. Times are relative to its own start. */
  const go = (specs: Record<number, Parameters<typeof makeFixture>[0]>, tradeId = (price: bigint) => String(price)) => {
    const sessions = Array.from({ length: 4 }, (_, i): Session => {
      const f = makeFixture(specs[i] ?? [book(100, '100.00', '100.10')], { durationMs: LENGTH });
      const shift = i * LENGTH;
      return { id: `s${i}`, fixture: { header: { ...f.header, startTime: T0 + shift, endTime: T0 + shift + LENGTH }, events: f.events.map((e) => ({ ...e, ...(e.type === 'trade' ? { tradeId: tradeId(e.price) } : {}), obsTime: e.obsTime + shift, marketTime: e.marketTime + shift })) } };
    });
    return walkForward(sessions, [maker(5n)], options());
  };
  const last = book(LENGTH, '100.00', '100.10');
  const first = book(0, '100.00', '100.10');
  const both = /^s2 and s3 both hold what was observed at \d+, where one ends and the other starts: keep it in one of them$/;

  it('lets only one of them hold what was observed in between', async () => {
    await expect(go({ 2: [last], 3: [first] })).rejects.toThrow(both);
    await expect(go({ 2: [trade(LENGTH, '100.00', '1', 'sell')], 3: [first] })).rejects.toThrow(both);
    expect((await go({ 2: [last] })).verdict).toBe('mechanics_only');
    expect((await go({ 3: [first] })).verdict).toBe('mechanics_only');
    expect((await go({ 2: [book(LENGTH - 1, '100.00', '100.10')], 3: [first] })).verdict).toBe('mechanics_only');
  });

  it('does not let the next one repeat a book', async () => {
    const seen = book(LENGTH - 10, '100.00', '100.10');
    // Observed again 10 ms into the next session, at the venue time of the first.
    const again = (o: { t?: number; bid?: string; ask?: string; bidSize?: string; askSize?: string } = {}) => book(o.t ?? -10, o.bid ?? '100.00', o.ask ?? '100.10', { lag: 20, ...(o.bidSize ? { bidSize: o.bidSize } : {}), ...(o.askSize ? { askSize: o.askSize } : {}) });
    await expect(go({ 2: [seen], 3: [again()] })).rejects.toThrow(/^s2 and s3 both hold the book of event \S+ in s3$/);
    // Late, but another book, or one that the session before does not have.
    for (const other of [{ t: -9 }, { bid: '99.99' }, { ask: '100.11' }, { bidSize: '7' }, { askSize: '7' }]) {
      expect((await go({ 2: [seen], 3: [again(other)] })).verdict).toBe('mechanics_only');
    }
    expect((await go({ 3: [again()] })).verdict).toBe('mechanics_only');
    // The session before has the same book, but at the venue time of another late one.
    const other = book(LENGTH - 9, '99.99', '100.11');
    expect((await go({ 2: [seen, other], 3: [again({ t: -10, bid: '99.98' }), again({ t: -9 })] })).verdict).toBe('mechanics_only');
  });

  it('does not take a trade for a book, whatever its id says', async () => {
    const seen = book(LENGTH - 10, '100.00', '101.00', { levels: 1, bidSize: '2', askSize: '2' });
    const r = await go({ 2: [seen], 3: [trade(-10, '100.00', '2', 'sell', { lag: 20 })] }, () => '/ 101000000x2000000');
    expect(r.verdict).toBe('mechanics_only');
  });

  it('does not let the next one repeat a trade', async () => {
    const seen = trade(LENGTH - 20, '100.00', '1', 'sell');
    // Observed again 50 ms into the next session, at the venue time of the first.
    const again = (price: string, size: string, lag = 70) => trade(50 - lag, price, size, 'sell', { lag });
    await expect(go({ 2: [seen], 3: [again('100.00', '1')] })).rejects.toThrow(/^s2 and s3 both hold the trade of event \S+ in s3$/);
    await expect(go({ 2: [trade(LENGTH, '100.00', '1', 'sell')], 3: [again('100.00', '1', 50)] })).rejects.toThrow(/both hold the trade/);
    // Late, but another trade: by size, by id and price, by venue time.
    for (const other of [again('100.00', '2'), again('100.10', '1'), again('100.00', '1', 69)]) {
      expect((await go({ 2: [seen], 3: [other] })).verdict).toBe('mechanics_only');
    }
  });
});

describe('sessions that cannot be evaluated', () => {
  const s = synthetic(3);
  /** Fails if a single replay starts. */
  const untouched: Candidate = { id: 'c', build: () => ({ ...maker(5n).build(), policy: { id: 'none', decide: () => { throw new Error('replayed'); } } }) };
  /** The first trade once more at the end, with an event id and seq of its own. */
  const resent = (x: Session): Session => {
    const { header, events } = x.fixture;
    const first = events.find((e) => e.type === 'trade')!;
    return { ...x, fixture: { header: { ...header, eventCount: events.length + 1 }, events: [...events, { ...first, eventId: 'again', seq: events.at(-1)!.seq + 1 }] } };
  };
  const all = (header: Partial<Fixture['header']>) => s.map((x) => edited(x, header));

  it.each<[string, Session[], RegExp]>([
    ['a price grid the candidate does not use', all({ tickSize: '0.100000' }), /^c uses tick 0\.010000 and lot 0\.001000, but s0 was recorded with tick 0\.100000 and lot 0\.001000$/],
    ['a size grid the candidate does not use', all({ lotSize: '0.000100' }), /recorded with tick 0\.010000 and lot 0\.000100$/],
    ['another symbol in one session', [s[0]!, edited(s[1]!, { symbol: 'OTHER' }), s[2]!], /^sessions must share one instrument: s1 has symbol OTHER, s0 has SYN-USD$/],
    ['another venue in one session', [s[0]!, s[1]!, edited(s[2]!, { venue: 'elsewhere' })], /s2 has venue elsewhere/],
    ['generated data marked as not synthetic', all({ synthetic: false }), /^s0: non-synthetic fixture provenance\.source must be "recorded"$/],
    ['a synthetic label on data marked as recorded', all({ synthetic: false, provenance: { ...s[0]!.fixture.header.provenance, source: 'recorded' } }), /^s0: marked synthetic: false but carries syntheticLabel, provenance\.generator, provenance\.generatorVersion, provenance\.seed, which only generated data has$/],
    ['a seed on data marked as recorded', all({ synthetic: false, syntheticLabel: undefined as never, provenance: { ...recordedProvenance(s[0]!.fixture.header.provenance), seed: 42 } }), /^s0: marked synthetic: false but carries provenance\.seed, which only generated data has$/],
    ['a synthetic session with a recorded source', [s[0]!, edited(s[1]!, { provenance: { ...s[1]!.fixture.header.provenance, source: 'recorded' } }), s[2]!], /^s1: synthetic fixture provenance\.source must be "synthetic"$/],
    ['a session with times in another unit', [s[0]!, s[1]!, edited(s[2]!, { endTime: s[2]!.fixture.header.startTime * 1000 })], /^c cannot replay s2: it spans [\d.]+ hours, or \d+ policy ticks, and at most 1000000 are supported\. Are its times in milliseconds\?$/],
    ['events of another venue', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e) => (e.type === 'trade' ? { ...e, venue: 'elsewhere' } : e)) } }, s[2]!], /^s1 is a recording of \S+, but its event \S+ is from elsewhere$/],
    ['a header that declares more events than there are', [s[0]!, edited(s[1]!, { eventCount: s[1]!.fixture.events.length + 1000 }), s[2]!], /^s1: the header declares \d+ events, but there are \d+$/],
    ['an event without an id', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (n === 5 ? { ...e, eventId: '' } : e)) } }, s[2]!], /^s1 has an event without an eventId or symbol, or a trade without a tradeId: number 6$/],
    ['a blank symbol everywhere', s.map((x) => ({ ...x, fixture: { header: { ...x.fixture.header, symbol: ' ' }, events: x.fixture.events.map((e) => ({ ...e, symbol: ' ' })) } })), /^s0 has no symbol in its header$/],
    ['a blank venue everywhere', s.map((x) => ({ ...x, fixture: { header: { ...x.fixture.header, venue: ' ' }, events: x.fixture.events.map((e) => ({ ...e, venue: ' ' })) } })), /^s0 has no venue in its header$/],
    ['an event with a blank symbol', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (n === 5 ? { ...e, symbol: ' ' } : e)) } }, s[2]!], /^s1 has an event without an eventId or symbol, or a trade without a tradeId: number 6$/],
    ['an event with a blank id', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (n === 5 ? { ...e, eventId: ' ' } : e)) } }, s[2]!], /^s1 has an event without an eventId or symbol, or a trade without a tradeId: number 6$/],
    ['a trade sent twice under two event ids', [s[0]!, resent(s[1]!), s[2]!], /^s1 has the trade \S+ more than once, again in event again$/],
    ['a trade without an id', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e) => (e.type === 'trade' ? { ...e, tradeId: undefined as never } : e)) } }, s[2]!], /^s1 has an event without an eventId or symbol, or a trade without a tradeId: number \d+$/],
    ['an event after the end in the middle of a session', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (n === 5 ? { ...e, obsTime: s[1]!.fixture.header.endTime + 1 } : e)) } }, s[2]!], /^s1 has an event observed after the end of the replay, \S+, ahead of \d+ observed before it$/],
    ['an event without a sequence number', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (n === 5 ? { ...e, seq: Number.NaN } : e)) } }, s[2]!], /^s1 has an event without a whole-number seq: \S+$/],
    ['a trade between the price steps', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e) => (e.type === 'trade' ? { ...e, price: e.price + 1n } : e)) } }, s[2]!], /^s1 declares tick 0\.010000 and lot 0\.001000, but its event \S+ has a price or size that is not a multiple of them$/],
    ['a trade size between the lots', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e) => (e.type === 'trade' ? { ...e, size: e.size + 1n } : e)) } }, s[2]!], /^s1 declares tick 0\.010000 and lot 0\.001000, but its event \S+ has a price or size that is not a multiple of them$/],
    ['a deep bid between the price steps', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (e.type === 'book' && n > 5 ? { ...e, bids: e.bids.map((l, k) => (k === e.bids.length - 1 ? { ...l, price: l.price + 1n } : l)) } : e)) } }, s[2]!], /^s1 declares tick 0\.010000 and lot 0\.001000, but its event \S+ has a price or size that is not a multiple of them$/],
    ['a deep ask size between the lots', [s[0]!, { ...s[1]!, fixture: { ...s[1]!.fixture, events: s[1]!.fixture.events.map((e, n) => (e.type === 'book' && n > 5 ? { ...e, asks: e.asks.map((l, k) => (k === e.asks.length - 1 ? { ...l, size: l.size + 1n } : l)) } : e)) } }, s[2]!], /^s1 declares tick 0\.010000 and lot 0\.001000, but its event \S+ has a price or size that is not a multiple of them$/],
    ['a session shorter than one window', [s[0]!, s[1]!, edited(s[2]!, { endTime: s[2]!.fixture.header.startTime + 2999 })], /^c cannot replay s2: fixture covers 0 full windows/],
  ])('refuses %s before replaying anything', async (_name, sessions, message) => {
    const err = await walkForward(sessions, [untouched], options()).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(message);
  });

  it.each<[string, Partial<ReplayConfig>, RegExp]>([
    ['another window length', { windowMs: 2700 }, /^candidates must be measured over the same windows: on s0 b has \d+ of 2700 ms, a has 13 of 3000 ms$/],
    ['as many windows of another length', { windowMs: 2700, numWindows: 13 }, /on s0 b has 13 of 2700 ms, a has 13 of 3000 ms$/],
    ['another number of windows', { numWindows: 5 }, /^candidates must be measured over the same windows: on s0 b has 5 of 3000 ms, a has 13 of 3000 ms$/],
  ])('refuses candidates with %s before replaying anything', async (_name, config, message) => {
    const b: Candidate = { id: 'b', build: () => { const x = untouched.build(); return { ...x, config: { ...x.config, ...config } }; } };
    const err = await walkForward(s, [{ ...untouched, id: 'a' }, b], options()).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(message);
  });

  it('accepts a window count that names what the fixture covers anyway', async () => {
    const r = await walkForward(s, [maker(5n), maker(8n, { config: { numWindows: 13 } })], options());
    expect(r.costs[0]!.windows).toBe(13);
  });

  it('compares grids by value, so 0.01 and 0.010000 are the same tick', async () => {
    const r = await walkForward([s[0]!, edited(s[1]!, { tickSize: '0.01', lotSize: '0.001' }), s[2]!], [maker(5n)], options());
    expect(r.folds).toHaveLength(1);
  });

  it('refuses a trial count the deflated Sharpe cannot use', async () => {
    await expect(walkForward(s, [maker(5n)], options({ priorTrials: MAX_PRIOR_TRIALS + 1 }))).rejects.toThrow(/priorTrials must be at most/);
    expect((await walkForward(s, [maker(5n)], options({ priorTrials: MAX_PRIOR_TRIALS }))).deflatedSharpe).not.toBeNull();
  });

  it('counts refused observations and does not judge a session where they exceed 1% of the accepted ones', async () => {
    const sessions = synthetic(3);
    const f = sessions[1]!.fixture;
    // Every tenth event claims to have happened after it was seen.
    sessions[1] = { ...sessions[1]!, fixture: { ...f, events: f.events.map((e, i) => (i % 10 === 0 ? { ...e, marketTime: e.obsTime + 1 } : e)) } };
    const r = await walkForward(sessions, [maker(5n)], options());
    const refused = Math.ceil(f.events.length / 10);
    expect(r.sessions.map((x) => x.observations!.rejected)).toEqual([0, refused, 0]);
    expect(r.sessions[1]!.observations!.accepted).toBeLessThanOrEqual(f.events.length - refused);
    expect(r.reasons).toContain('refused observations exceed 1% of the accepted ones in s1');
  });
});

describe('a series without variation', () => {
  it('has no Sharpe or shape, even when rounding gives it a tiny spread', () => {
    expect(sharpe([0.1, 0.1, 0.1])).toBeNull();
    expect(shape([0.1, 0.1, 0.1])).toBeNull();
    expect(sharpe([0.1, 0.1, 0.2])).toBeGreaterThan(0);
  });
});
