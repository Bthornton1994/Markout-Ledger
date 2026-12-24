import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../src/core/rng.js';
import {
  STRESS_MULTIPLIER,
  blockBootstrap,
  blockLength,
  compareRegimes,
  deflatedSharpe,
  effectiveObservations,
  fitVolThreshold,
  labelRegime,
  maxDrawdown,
  normalCdf,
  normalInv,
  parseFixtureList,
  parseRecording,
  planFolds,
  scaleCosts,
  shape,
  shadowReport,
  sharpe,
  trainingMeanOnce,
  walkForward,
  windowObservations,
  type Candidate,
  type CostRow,
  type Fold,
  type RegimeRow,
  type Session,
  type SessionRow,
  type WalkForwardOptions,
} from '../src/evaluation/index.js';
import * as evaluation from '../src/evaluation/index.js';
import { judge } from '../src/evaluation/walk-forward.js';
import { parseJson } from '../src/evaluation/json.js';
import { mean } from '../src/evaluation/stats.js';
import { DEFAULT_EXECUTION, DEFAULT_POLICY, DeterministicController, MarketMakerPolicy, ScriptedPolicy, baselineParams, generateSyntheticFixture, parseMoney, parsePrice, parseQty, replay, serializeFixture, type LedgerEntry, type PolicyDecision } from '../src/index.js';
import { T0, book, fixedQuotePolicy, flatBooks, makeFixture, testConfig, trade, type EvSpec } from './helpers.js';

const DAY = 86_400_000;
const synthetic = (n: number, seed = 42): Session[] =>
  Array.from({ length: n }, (_, i) => {
    const p = baselineParams();
    return { id: `s${i}`, fixture: generateSyntheticFixture({ ...p, seed: seed + i, startTime: p.startTime + i * DAY }) };
  });
const maker = (bps: bigint): Candidate => ({
  id: `mm${bps}`,
  build: () => ({ policy: new MarketMakerPolicy({ ...DEFAULT_POLICY, baseHalfSpreadBps: bps }), controller: null, config: testConfig({ steering: 'disabled' }) }),
});
const options = (o: Partial<WalkForwardOptions> = {}): WalkForwardOptions => ({
  trainSessions: 2, testSessions: 1, embargoSessions: 0, mode: 'rolling', costMultipliers: [1, 2, 3], priorTrials: 0, minTrainFills: 1, parameterBasis: 'caller_attested', ...o,
});

describe('statistics', () => {
  it('normal CDF and inverse match known values', () => {
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normalInv(0.95)).toBeCloseTo(1.644854, 4);
  });

  it('deflated Sharpe matches the published worked example (about 0.82) and falls as trials rise', () => {
    const input = { sharpe: 2.1 / Math.sqrt(252), observations: 756, skew: -0.6, kurtosis: 7.5 };
    expect(deflatedSharpe({ ...input, trials: 150 })!.dsr).toBeCloseTo(0.82, 2);
    expect(deflatedSharpe({ ...input, trials: 1 })!.dsr).toBeGreaterThan(0.99);
    expect(deflatedSharpe({ ...input, trials: 5000 })!.dsr).toBeLessThan(0.82);
  });

  it('drawdown counts a fall from the zero start and from a later peak', () => {
    expect(maxDrawdown([-1, -2, 5])).toBe(3);
    expect(maxDrawdown([4, -1, -2, 1])).toBe(3);
    expect(maxDrawdown([1, 1])).toBe(0);
  });

  it('sharpe is null without variation', () => {
    expect(sharpe([1, 1, 1])).toBeNull();
    expect(sharpe([1])).toBeNull();
  });

  it('bootstrap is deterministic, brackets the mean, and uses the protocol block length', () => {
    const xs = Array.from({ length: 60 }, (_, i) => Math.sin(i * 1.7) + 0.2);
    const a = blockBootstrap([xs])!;
    expect(blockBootstrap([xs])).toEqual(a);
    const m = xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(a.mean90[0]).toBeLessThan(m);
    expect(a.mean90[1]).toBeGreaterThan(m);
    expect([blockLength(3), blockLength(27), blockLength(28)]).toEqual([2, 3, 4]);
    expect(blockBootstrap([[1, 2]])).toBeNull();
  });

  it('bootstrap drawdown can exceed the observed one, because a losing block can repeat', () => {
    expect(maxDrawdown([-1, -1, 1, 1])).toBe(2);
    expect(blockBootstrap([[-1, -1, 1, 1]])!.drawdown.p95).toBe(4);
  });
});

describe('serial dependence', () => {
  const xs = Array.from({ length: 60 }, (_, i) => Math.sin(i * 1.7) + 0.2);
  const repeated = xs.flatMap((x) => Array<number>(8).fill(x));

  it('gives repeated values far less weight than independent ones, and no bonus for alternation', () => {
    expect(effectiveObservations([repeated])).toBeLessThan(repeated.length / 4);
    expect(effectiveObservations([Array.from({ length: 50 }, (_, i) => (i % 2 ? 1 : -1))])).toBe(50);
    expect(effectiveObservations([[1, 1, 1]])).toBe(3);
    expect(effectiveObservations([])).toBe(0);
  });

  it('sees a level that differs between sessions as dependence', () => {
    const level = (m: number) => Array.from({ length: 30 }, (_, i) => m + (i % 2 ? 0.1 : -0.1));
    expect(effectiveObservations([level(1), level(-1)])).toBeLessThan(30);
  });

  it('keeps the deflated Sharpe from treating copies as evidence', () => {
    const dsr = (observations: number) => deflatedSharpe({ sharpe: sharpe(repeated)!, observations, skew: 0, kurtosis: 3, trials: 5 })!.dsr;
    expect(dsr(repeated.length)).toBeGreaterThan(0.99);
    expect(dsr(effectiveObservations([repeated]))).toBeLessThan(0.95);
  });
});

describe('shadow execution', () => {
  // One buy of 1 at 100.00 behind the displayed 2; the book then moves to `lateBid`.
  const run = async (prints: EvSpec[], lateBid = '100.00', lateAsk = '100.10', orders = 1) => {
    const fixture = makeFixture([...flatBooks(0, 1500, '100.00', '100.10'), ...flatBooks(1600, 6000, lateBid, lateAsk), ...prints], { durationMs: 6000 });
    const r = await replay({ fixture, policy: fixedQuotePolicy({ bid: '100.00', pullFromTick: 5 }), controller: null, config: testConfig({ steering: 'disabled' }) });
    const report = shadowReport(r.ledger.all(), 1000);
    expect(report.orders).toHaveLength(orders);
    return { r, report, order: report.orders[0]! };
  };

  it('reports a miss when nothing trades at the price, with a hypothetical markout only', async () => {
    const { report, order } = await run([]);
    expect(order).toMatchObject({ outcome: 'missed', missReason: 'price_not_traded', filledQty: '0.000000', frontOfQueueQty: '0.000000' });
    expect(report.missedMarkout).toMatchObject({ qty: '0.000000', measured: 0, unmeasured: 0 });
    expect(report.untradedMarkout).toMatchObject({ qty: '1.000000', measured: 1, unmeasured: 0 });
    // Mid 100.05 one second after going live, against a buy at 100.00 for 1 unit.
    expect(order.missedMarkout).toBeNull();
    expect(Number(order.untradedMarkout)).toBeCloseTo(0.05, 9);
    expect(report.fillRateBps).toEqual({ pessimistic: '0', frontOfQueue: '0' });
  });

  it('separates a queue miss from a price miss and shows what front of queue would have filled', async () => {
    const { report, order } = await run([trade(800, '100.00', '0.6', 'sell')]);
    expect(order).toMatchObject({ outcome: 'missed', missReason: 'queue_not_cleared', filledQty: '0.000000', frontOfQueueQty: '0.600000' });
    expect(report.fillRateBps).toEqual({ pessimistic: '0', frontOfQueue: '6000' });
  });

  it('counts the print that clears the queue once, capped at the order size', async () => {
    const { report, order } = await run([trade(800, '100.00', '2.4', 'sell')]);
    expect(order).toMatchObject({ outcome: 'partial', filledQty: '0.400000', frontOfQueueQty: '1.000000' });
    expect(report.fillRateBps).toEqual({ pessimistic: '4000', frontOfQueue: '10000' });
  });

  it('agrees with the ledger on a full fill', async () => {
    const { r, report, order } = await run([trade(800, '100.00', '5', 'sell')], '100.00', '100.10', 2); // the policy re-quotes after the fill
    expect(order).toMatchObject({ outcome: 'filled', missReason: null, missedMarkout: null, untradedMarkout: null });
    expect(r.summary.fills.count).toBe(1);
    expect(report.filledMarkout.measured).toBe(1);
  });

  it('leaves the markout unmeasured when the recording ends first', async () => {
    const { r } = await run([]);
    const report = shadowReport(r.ledger.all(), 60_000);
    expect(report.untradedMarkout).toMatchObject({ measured: 0, unmeasured: 1, sum: '0.000000' });
  });

  // Bids at 100.00 by tick; null pulls. Returns the ledger so each case can be checked against it.
  const bids = async (qtys: Array<string | null>, prints: EvSpec[], cancelLatencyMs = 50, books = flatBooks(0, 6000, '100.00', '100.10')) => {
    const base = testConfig({ steering: 'disabled' });
    const policy = new ScriptedPolicy((i): PolicyDecision => {
      const qty = qtys[Math.min(i.tick, qtys.length - 1)] ?? null;
      return qty === null ? { intent: 'pull', bid: null, ask: null, reason: 'test' } : { intent: 'quote', bid: { price: parsePrice('100.00'), qty: parseQty(qty) }, ask: null, reason: 'test' };
    });
    const config = { ...base, execution: { ...base.execution, cancelLatencyMs }, risk: { ...base.risk, maxOrderQty: parseQty('5'), maxPosition: parseQty('20') } };
    const r = await replay({ fixture: makeFixture([...books, ...prints], { durationMs: 6000 }), policy, controller: null, config });
    const entries = r.ledger.all();
    return { entries, report: shadowReport(entries, 1000) };
  };

  it('counts each print once when a late print reorders the queue', async () => {
    // The 1 traded first but was seen second: queue 2, prints 1 + 1.5, so 0.5 fills and 2.5 is all that traded.
    const { report } = await bids(['5'], [trade(200, '100.00', '1.5', 'sell'), trade(100, '100.00', '1', 'sell', { lag: 150 })]);
    expect(report.orders).toHaveLength(1);
    expect(report.orders[0]).toMatchObject({ outcome: 'open_at_end', missReason: 'insufficient_volume', filledQty: '0.500000', frontOfQueueQty: '2.500000', sharedFrontQty: '2.500000', missedQty: '2.000000', untradedQty: '2.500000' });
    expect(report).toMatchObject({ eligiblePrintQty: '2.500000', openResidualQty: '4.500000', fillRateBps: { pessimistic: '1000', frontOfQueue: '5000' } });
  });

  it('shares one print over two own orders and does not call the second one untraded', async () => {
    // o1 (2) is still live under a slow cancel when o2 (2.5) joins. Queue 2, print 2.2: o1 gets 0.2, o2 nothing.
    const { report } = await bids(['2', '2.5', '2.5', '2.5', null], [trade(500, '100.00', '2.2', 'sell')], 2000);
    const [o1, o2] = report.orders;
    expect(o1).toMatchObject({ outcome: 'partial', missReason: 'insufficient_volume', filledQty: '0.200000', frontOfQueueQty: '2.000000', sharedFrontQty: '2.000000' });
    expect(o2).toMatchObject({ outcome: 'missed', missReason: 'exhausted_ahead', filledQty: '0.000000', frontOfQueueQty: '2.200000', sharedFrontQty: '0.200000' });
    // Individually 2 + 2.2 would exceed the 2.2 that traded; the shared total does not.
    expect(report.eligiblePrintQty).toBe('2.200000');
    expect(report.missedMarkout).toMatchObject({ qty: '2.000000', measured: 2 });
  });

  it('gives an order still open at the end a provisional reason', async () => {
    expect((await bids(['1'], [trade(800, '100.00', '0.6', 'sell')])).report).toMatchObject({ counts: { open_at_end: 1 }, openResidualQty: '1.000000', missReasons: { queue_not_cleared: 1 } });
    expect((await bids(['1'], [])).report.missReasons.price_not_traded).toBe(1);
  });

  it('blames the live interval when the only other prints came too early or too late', async () => {
    const early = await bids(['1', '1', '1', null], [trade(40, '100.00', '5', 'sell', { lag: 100 })]);
    expect(early.report.orders[0]).toMatchObject({ outcome: 'missed', missReason: 'outside_live_interval', unknowable: [] });
    // 2.4 fills 0.4 while live; the cancel takes effect at 950 and the next print trades at 1000.
    const late = await bids(['1', '1', '1', null], [trade(500, '100.00', '2.4', 'sell'), trade(1000, '100.00', '5', 'sell')]);
    expect(late.report.orders[0]).toMatchObject({ outcome: 'partial', missReason: 'outside_live_interval', filledQty: '0.400000', missedQty: '0.600000' });
  });

  it('separates prints in play but not live from prints that have nothing to do with the order', async () => {
    // Sent at 600, live at 650, cancel in effect at 1550 and final 500 ms later.
    const quotes = [null, null, '1', '1', '1', null];
    const reason = async (t: number, aggressor: 'buy' | 'sell' = 'sell', lag = 0) => {
      const { entries, report } = await bids(quotes, [trade(t, '100.00', '1', aggressor, { lag })]);
      const at = (type: LedgerEntry['type']) => entries.find((e) => e.type === type)!.simTime - T0;
      expect([at('order_submitted'), at('order_live'), at('cancel_effective')]).toEqual([600, 650, 1550]);
      return report.orders[0]!.missReason;
    };
    for (const t of [10, 599, 2051, 5000]) expect([t, await reason(t)]).toEqual([t, 'price_not_traded']);
    for (const t of [600, 649, 650, 1551, 2050]) expect([t, await reason(t)]).toEqual([t, 'outside_live_interval']);
    // Seen after the order went live, but made before it was sent.
    expect(await reason(500, 'sell', 300)).toBe('price_not_traded');
    expect(await reason(1600, 'buy')).toBe('price_not_traded');
    expect(await reason(1550)).toBe('queue_not_cleared');
  });

  it('flags a print in the activation millisecond whenever it was seen', async () => {
    const at = async (t: number, lag: number, orderLatencyMs: number) => {
      const base = testConfig({ steering: 'disabled' });
      const r = await replay({ fixture: makeFixture([...flatBooks(0, 6000, '100.00', '100.10'), trade(t, '100.00', '1', 'sell', { lag })], { durationMs: 6000 }), policy: fixedQuotePolicy({ bid: '100.00', pullFromTick: 5 }), controller: null, config: { ...base, execution: { ...base.execution, orderLatencyMs } } });
      const [order] = shadowReport(r.ledger.all(), 1000).orders;
      return [order!.liveAt! - T0, order!.missReason, order!.unknowable];
    };
    // Without latency the order is live in the millisecond it is sent: a print seen at once came before it in the replay.
    expect(await at(0, 0, 0)).toEqual([0, 'outside_live_interval', ['activation_tie']]);
    expect(await at(0, 1, 0)).toEqual([0, 'outside_live_interval', ['activation_tie']]);
    expect(await at(50, 0, 50)).toEqual([50, 'outside_live_interval', ['activation_tie']]);
    expect(await at(49, 0, 50)).toEqual([50, 'outside_live_interval', []]);
    expect(await at(51, 0, 50)).toEqual([50, 'queue_not_cleared', []]);
  });

  it('flags a print in the millisecond the cancel takes effect, unless the order was complete by then', async () => {
    // Queue 2. Cancel requested at 1500 and in effect at 1550.
    const at = async (t: number, size: string, ...earlier: EvSpec[]) => {
      const [o] = (await bids(['1', '1', '1', '1', '1', null], [...earlier, trade(t, '100.00', size, 'sell')])).report.orders;
      return [o!.filledQty, o!.unknowable];
    };
    expect(await at(1549, '5')).toEqual(['1.000000', []]);
    expect(await at(1550, '5')).toEqual(['1.000000', ['cancel_tie']]);
    expect(await at(1551, '5')).toEqual(['0.000000', []]);
    // It fills nothing here, but whether it counts as missed hangs on the same tie.
    expect(await at(1550, '1')).toEqual(['0.000000', ['cancel_tie']]);
    expect(await at(1550, '5', trade(500, '100.00', '5', 'sell'))).toEqual(['1.000000', []]);
    // Completed after the cancel was requested, before it took effect.
    expect(await at(1550, '5', trade(1520, '100.00', '5', 'sell'))).toEqual(['1.000000', []]);
  });

  it('flags what the data cannot decide', async () => {
    const flags = async (prints: EvSpec[], qtys: Array<string | null> = ['1', '1', '1', null], books?: EvSpec[]) => {
      const { report } = await bids(qtys, prints, 50, books);
      return { flags: report.orders[0]!.unknowable, reason: report.orders[0]!.missReason, count: report.unknowableOrders };
    };
    expect(await flags([trade(200, '100.00', '5', 'sell', { lag: 600 })])).toEqual({ flags: ['stale_print'], reason: 'undecidable_stale_print', count: 1 });
    expect(await flags([trade(50, '100.00', '5', 'sell', { lag: 30 })])).toEqual({ flags: ['activation_tie'], reason: 'outside_live_interval', count: 1 });
    expect(await flags([trade(200, '100.00', '1', 'unknown')])).toEqual({ flags: ['aggressor_unknown'], reason: 'queue_not_cleared', count: 1 });
    // Pulled on the last ticks: the recording ends before a late print could be ruled out.
    expect(await flags([], [...Array<string>(19).fill('1'), null])).toEqual({ flags: ['cancel_not_final'], reason: 'price_not_traded', count: 1 });
    expect(await flags([])).toEqual({ flags: [], reason: 'price_not_traded', count: 0 });
  });

  it('anchors a queue miss to the print and an untraded remainder to going live', async () => {
    // Mid 100.05 until 1500, then 101.05. The print at 800 is marked at 1800; going live at 50 is marked at 1050.
    const { report } = await bids(['1', '1', '1', null], [trade(800, '100.00', '0.6', 'sell')], 50, [...flatBooks(0, 1500, '100.00', '100.10'), ...flatBooks(1600, 6000, '101.00', '101.10')]);
    expect(report.orders[0]).toMatchObject({ missedQty: '0.600000', missedMarkout: '0.630000', untradedQty: '0.400000', untradedMarkout: '0.020000' });
  });

  it('marks filled and missed quantity of one print alike, with the books seen by the horizon', async () => {
    // Queue 2, print 2.5 at 800: 0.5 fills, 0.5 is missed. The book of 1700 is only seen at 1900, after the horizon at 1800.
    const books = [...flatBooks(0, 1600, '100.00', '100.10'), book(1700, '101.00', '101.10', { lag: 200 }), ...flatBooks(1950, 6000, '101.00', '101.10', 50)];
    const { entries, report } = await bids(['1', '1', '1', '1', null], [trade(800, '100.00', '2.5', 'sell')], 50, books);
    expect(entries.some((e) => e.type === 'observation' && e.kind === 'book' && e.simTime - e.marketTime === 200)).toBe(true);
    expect(report.orders[0]).toMatchObject({ filledQty: '0.500000', missedQty: '0.500000', missedMarkout: '0.025000' });
    expect(report.filledMarkout).toEqual({ sum: '0.025000', avgBps: '5', measured: 1 });
    expect(report.missedMarkout).toMatchObject({ sum: '0.025000', avgBps: '5', measured: 1 });
  });

  it('rounds filled and missed quantity alike', async () => {
    // One millionth at 100.40, marked at 100.60: worth 0.000100 and 0.000101 rounded, although 0.2 millionths apart.
    const base = testConfig({ steering: 'disabled' });
    const lotSize = 1n;
    const config = { ...base, execution: { ...base.execution, lotSize }, risk: { ...base.risk, lotSize } };
    const policy = new ScriptedPolicy((i): PolicyDecision => (i.tick === 0 ? { intent: 'quote', bid: { price: parsePrice('100.40'), qty: 2n }, ask: null, reason: 'test' } : { intent: 'pull', bid: null, ask: null, reason: 'test' }));
    const f = makeFixture([...flatBooks(0, 6000, '100.40', '100.80'), trade(100, '100.40', '2.000001', 'sell')], { durationMs: 6000 });
    const r = await replay({ fixture: { ...f, header: { ...f.header, lotSize: '0.000001' } }, policy, controller: null, config });
    const report = shadowReport(r.ledger.all(), 1000);
    expect(report.orders[0]).toMatchObject({ filledQty: '0.000001', missedQty: '0.000001' });
    expect([report.filledMarkout.sum, report.missedMarkout.sum]).toEqual(['0.000001', '0.000001']);
  });

  /** A bid of `qty` millionths behind a displayed queue of 2 millionths, and one print of a millionth at each time. */
  const small = async (qty: bigint, times: number[], bid: string, ask: string, lastBook = 6000) => {
    const base = testConfig({ steering: 'disabled' });
    const config = { ...base, execution: { ...base.execution, lotSize: 1n }, risk: { ...base.risk, lotSize: 1n } };
    const policy = new ScriptedPolicy((i): PolicyDecision => (i.tick === 0 ? { intent: 'quote', bid: { price: parsePrice(bid), qty }, ask: null, reason: 'test' } : { intent: 'pull', bid: null, ask: null, reason: 'test' }));
    const f = makeFixture([...flatBooks(0, lastBook, bid, ask, 100, { bidSize: '0.000002' }), ...times.map((t) => trade(t, bid, '0.000001', 'sell'))], { durationMs: 6000 });
    const r = await replay({ fixture: { ...f, header: { ...f.header, lotSize: '0.000001' } }, policy, controller: null, config });
    return shadowReport(r.ledger.all(), 1000);
  };

  it('averages over several prints alike', async () => {
    // Two prints for the queue, two for us. Each millionth at 1.40 is worth 1 rounded; two together would be 3.
    const report = await small(4n, [100, 120, 140, 160], '1.40', '1.80');
    expect(report.orders[0]).toMatchObject({ filledQty: '0.000002', missedQty: '0.000002' });
    expect(report.filledMarkout).toEqual({ sum: '0.000002', avgBps: '10000', measured: 2 });
    expect(report.missedMarkout).toMatchObject({ sum: '0.000002', avgBps: '10000', measured: 2 });
  });

  it('gives no average where every amount is too small to have a rounded value', async () => {
    const report = await small(4n, [100, 120, 140, 160], '0.40', '0.80');
    expect(report.filledMarkout).toEqual({ sum: '0.000002', avgBps: null, measured: 2 });
    expect(report.missedMarkout).toMatchObject({ sum: '0.000002', avgBps: null, measured: 2 });
  });

  it('does not count a print that filled the order as the one it missed', async () => {
    // o1 bids 2 at 100.00 and fills 1 at 100. o2 bids 1 at 100.01 while o1 outlives a slow cancel. The print at 400 goes to
    // the queue of o2, the one at 500 trades through its price and fills it. Without a queue o2 takes the first and o1 the
    // second. The one at 500 did fill us, so what we missed is the one at 400: marked at 1400, against the price of o1.
    const base = testConfig({ steering: 'disabled' });
    const config = { ...base, execution: { ...base.execution, cancelLatencyMs: 2000 } };
    const quote = (price: string, qty: string): PolicyDecision => ({ intent: 'quote', bid: { price: parsePrice(price), qty: parseQty(qty) }, ask: null, reason: 'test' });
    const policy = new ScriptedPolicy((i) => (i.tick === 0 ? quote('100.00', '2') : i.tick === 1 ? quote('100.01', '1') : { intent: 'pull', bid: null, ask: null, reason: 'test' }));
    const books = [
      ...flatBooks(0, 190, '99.99', '100.10', 10), // nobody ahead at 100.00
      ...flatBooks(200, 1490, '100.01', '100.11', 10),
      ...flatBooks(1500, 6000, '98.95', '99.05'),
    ];
    const prints = [trade(100, '100.00', '1', 'sell'), trade(400, '100.01', '1', 'sell'), trade(500, '100.00', '1', 'sell')];
    const r = await replay({ fixture: makeFixture([...books, ...prints], { durationMs: 6000 }), policy, controller: null, config });
    const { orders, missedMarkout } = shadowReport(r.ledger.all(), 1000);
    expect(orders[0]).toMatchObject({ qty: '2.000000', filledQty: '1.000000', sharedFrontQty: '2.000000', missedQty: '1.000000', missedMarkout: '0.060000' });
    expect(orders[1]).toMatchObject({ price: '100.010000', filledQty: '1.000000', missedQty: '0.000000' });
    expect(missedMarkout).toEqual({ qty: '1.000000', sum: '0.060000', avgBps: '6', measured: 1, unmeasured: 0 });
  });

  it('does not count a print that filled one order as missed by another', async () => {
    // Queue 2. The print at 500 clears it, the one at 800 fills o1. Without a queue o1 takes the first and o2 the second.
    const books = [...flatBooks(0, 1500, '100.00', '100.10', 10), ...flatBooks(1510, 6000, '98.95', '99.05')];
    const { report } = await bids(['2', '2.5', '2.5', null], [trade(500, '100.00', '2', 'sell'), trade(800, '100.00', '2', 'sell')], 2000, books);
    expect(report.orders.map((o) => [o.filledQty, o.sharedFrontQty, o.missedQty, o.missedMarkout])).toEqual([
      ['2.000000', '2.000000', '0.000000', null],
      ['0.000000', '2.000000', '2.000000', '0.100000'],
    ]);
    expect(report.filledMarkout).toEqual({ sum: '-2.000000', avgBps: '-100', measured: 1 });
    expect(report.missedMarkout).toEqual({ qty: '2.000000', sum: '0.100000', avgBps: '5', measured: 1, unmeasured: 0 });
  });

  it('does not take volume as missed that no order of ours would have used', async () => {
    // Queue 2. The print at 250 clears it and the one at 1350 fills o1 with 2 of its 4. Without a queue o1 takes the first
    // and o2 takes 1 of the second. We got more of the second than that, so what we missed is in the first.
    const books = [...flatBooks(0, 1500, '100.00', '100.10', 10), ...flatBooks(1510, 6000, '98.95', '99.05')];
    const { report } = await bids(['2', '1', null], [trade(250, '100.00', '2', 'sell'), trade(1350, '100.00', '4', 'sell')], 2000, books);
    expect(report.orders.map((o) => [o.filledQty, o.sharedFrontQty, o.missedQty, o.missedMarkout])).toEqual([
      ['2.000000', '2.000000', '0.000000', null],
      ['0.000000', '1.000000', '1.000000', '0.050000'],
    ]);
  });

  it('drops only the prints whose horizon no book reaches, for missed quantity as for fills', async () => {
    // The last book is at 1200: the prints at 100 and 150 are covered, those at 250 and 300 are not.
    const report = await small(4n, [100, 150, 250, 300], '1.40', '1.80', 1200);
    expect(report.filledMarkout.measured).toBe(0);
    expect(report.missedMarkout).toEqual({ qty: '0.000002', sum: '0.000002', avgBps: '10000', measured: 2, unmeasured: 0 });
    // With only the queue's first print covered, the other missed one is counted as unmeasured and the first is kept.
    const split = await small(4n, [100, 250, 260, 300], '1.40', '1.80', 1200);
    expect(split.missedMarkout).toEqual({ qty: '0.000002', sum: '0.000001', avgBps: '10000', measured: 1, unmeasured: 1 });
    expect(split.orders[0]!.missedMarkout).toBeNull();
    const none = await small(4n, [250, 260, 300, 320], '1.40', '1.80', 1200);
    expect(none.missedMarkout).toEqual({ qty: '0.000002', sum: '0.000000', avgBps: null, measured: 0, unmeasured: 2 });
  });

  it('leaves filled and missed quantity unmeasured alike when no book reaches the horizon', async () => {
    const { entries, report } = await bids(['1', null], [trade(100, '100.00', '2.5', 'sell')], 50, flatBooks(0, 1000, '100.00', '100.10'));
    // The engine marks the fill at the last book it has, which is older than the horizon at 1100.
    expect(entries.filter((e) => e.type === 'outcome' && e.horizonMs === 1000 && e.status === 'measured')).toHaveLength(1);
    expect(report.filledMarkout).toEqual({ sum: '0.000000', avgBps: null, measured: 0 });
    expect(report.missedMarkout).toMatchObject({ measured: 0, unmeasured: 1 });
  });

  it('keeps an order eligible until it really fills, not until front-of-queue volume runs out', async () => {
    // Queue 2: the 1 only shortens it, the unknown 2 clears it and fills us. Without a queue the first print was enough.
    const { report } = await bids(['1', null], [trade(100, '100.00', '1', 'sell'), trade(200, '100.00', '2', 'unknown')]);
    expect(report.orders).toHaveLength(1);
    expect(report.orders[0]).toMatchObject({ outcome: 'filled', filledQty: '1.000000', sharedFrontQty: '1.000000', frontOfQueueQty: '1.000000', missedQty: '0.000000', unknowable: ['aggressor_unknown'] });
    expect(report).toMatchObject({ eligiblePrintQty: '3.000000', unknowableOrders: 1, fillRateBps: { pessimistic: '10000', frontOfQueue: '10000' } });
  });

  it.each<[string, EvSpec[], string, string[]]>([
    ['a print after the fill', [trade(100, '100.00', '3', 'sell'), trade(200, '100.00', '2', 'unknown')], '3.000000', []],
    ['a print in the same millisecond, sequenced after the fill', [trade(200, '100.00', '3', 'sell'), trade(200, '100.00', '2', 'unknown')], '3.000000', []],
    ['a print in the same millisecond, sequenced before the fill', [trade(200, '100.00', '2', 'unknown'), trade(200, '100.00', '1', 'sell')], '3.000000', ['aggressor_unknown']],
    ['a print at the cancel instant', [trade(100, '100.00', '1', 'sell'), trade(350, '100.00', '0.5', 'unknown')], '1.500000', ['aggressor_unknown', 'cancel_tie']],
    ['a print after the cancel', [trade(100, '100.00', '1', 'sell'), trade(351, '100.00', '0.5', 'unknown')], '1.000000', []],
    ['a fill moved wholly to an earlier, late-seen print', [trade(200, '100.00', '3', 'unknown'), trade(100, '100.00', '3', 'sell', { lag: 150 })], '3.000000', []],
    ['a fill moved partly to an earlier, late-seen print', [trade(200, '100.00', '3', 'unknown'), trade(100, '100.00', '2.5', 'sell', { lag: 150 })], '5.500000', ['aggressor_unknown']],
  ])('decides eligibility in final venue order: %s', async (name, prints, eligible, flags) => {
    const { entries, report } = await bids(['1', null], prints);
    expect(entries.some((e) => e.type === 'fill_reattributed')).toBe(name.startsWith('a fill moved'));
    expect(report.orders).toHaveLength(1);
    expect(report.orders[0]!.unknowable).toEqual(flags);
    expect(report).toMatchObject({ eligiblePrintQty: eligible, unknowableOrders: flags.length > 0 ? 1 : 0 });
  });

  it('counts a print that fills both sides while one side is out of front-of-queue volume', async () => {
    // The ask at 100.10 outlives a slow cancel; the book moves up and a bid joins at 100.20. The 100.15 print reaches both.
    const base = testConfig({ steering: 'disabled' });
    const quote = (price: string) => ({ price: parsePrice(price), qty: parseQty('1') });
    const policy = new ScriptedPolicy((i): PolicyDecision => {
      if (i.tick < 3) return { intent: 'quote', bid: null, ask: quote('100.10'), reason: 'test' };
      return i.tick === 3 ? { intent: 'quote', bid: quote('100.20'), ask: null, reason: 'test' } : { intent: 'pull', bid: null, ask: null, reason: 'test' };
    });
    const fixture = makeFixture([...flatBooks(0, 500, '100.00', '100.10'), ...flatBooks(600, 6000, '100.20', '100.30'), trade(200, '100.10', '1', 'buy'), trade(1100, '100.15', '5', 'unknown')], { durationMs: 6000 });
    const r = await replay({ fixture, policy, controller: null, config: { ...base, execution: { ...base.execution, cancelLatencyMs: 2000 } } });
    const report = shadowReport(r.ledger.all(), 1000);
    expect(report.orders.map((o) => [o.side, o.filledQty, o.sharedFrontQty, o.unknowable])).toEqual([
      ['sell', '1.000000', '1.000000', ['aggressor_unknown']],
      ['buy', '1.000000', '1.000000', ['aggressor_unknown']],
    ]);
    expect(report).toMatchObject({ bothSidesPrints: 1, eligiblePrintQty: '6.000000', unknowableOrders: 2 });
  });

  it('conserves volume on random tapes with late prints, both sides and overlapping orders', async () => {
    let lateReorders = 0;
    let overlaps = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const rng = mulberry32(seed);
      const price = (n: number): string => (100 + n / 100).toFixed(2);
      const prints = Array.from({ length: 40 }, () => trade(rng.int(1, 5400), price(rng.int(-3, 13)), String(rng.int(1, 30) / 10), (['buy', 'sell', 'unknown'] as const)[rng.int(0, 2)]!, { lag: rng.int(0, 450) }));
      const quotes = Array.from({ length: 20 }, () => ({ bid: rng.int(-2, 0), ask: rng.int(10, 12), qty: String(rng.int(1, 4)) }));
      const policy = new ScriptedPolicy((i): PolicyDecision => {
        const q = quotes[i.tick % quotes.length]!;
        return { intent: 'quote', bid: { price: parsePrice(price(q.bid)), qty: parseQty(q.qty) }, ask: { price: parsePrice(price(q.ask)), qty: parseQty(q.qty) }, reason: 'random' };
      });
      const base = testConfig({ steering: 'disabled' });
      const config = { ...base, execution: { ...base.execution, cancelLatencyMs: 900 }, risk: { ...base.risk, maxOrderQty: parseQty('5'), maxPosition: parseQty('100'), maxLoss: parseMoney('10000') } };
      const r = await replay({ fixture: makeFixture([...flatBooks(0, 6000, '100.00', '100.10'), ...prints], { durationMs: 6000 }), policy, controller: null, config });
      const report = shadowReport(r.ledger.all(), 500);
      lateReorders += r.ledger.all().filter((e) => e.type === 'fill_reattributed').length;
      for (const side of ['buy', 'sell'] as const) {
        const own = report.orders.filter((o) => o.side === side);
        const shared = own.reduce((s, o) => s + parseQty(o.sharedFrontQty), 0n);
        expect(shared).toBeLessThanOrEqual(parseQty(report.eligiblePrintQty));
        if (own.reduce((s, o) => s + parseQty(o.frontOfQueueQty), 0n) > shared) overlaps++;
      }
      // Whatever print a fill finally rests on must count as eligible, and pass on its missing aggressor.
      const printsById = new Map(r.ledger.all().flatMap((e) => (e.type === 'observation' && e.kind === 'trade' ? [[e.eventId, e] as const] : [])));
      const booked = new Map<string, bigint>();
      const book = (orderId: string, eventId: string, qty: bigint) => booked.set(`${orderId}|${eventId}`, (booked.get(`${orderId}|${eventId}`) ?? 0n) + qty);
      for (const e of r.ledger.all()) {
        if (e.type === 'fill') book(e.orderId, e.sourceTradeEventId, parseQty(e.qty));
        if (e.type === 'fill_reattributed') {
          book(e.orderId, e.fromTradeEventId, -parseQty(e.qty));
          book(e.orderId, e.toTradeEventId, parseQty(e.qty));
        }
      }
      const sources = new Set<string>();
      for (const [key, qty] of booked) {
        if (qty === 0n) continue;
        const [orderId, eventId] = key.split('|') as [string, string];
        sources.add(eventId);
        if (printsById.get(eventId)!.aggressor === 'unknown') expect(report.orders.find((o) => o.orderId === orderId)!.unknowable).toContain('aggressor_unknown');
      }
      expect(parseQty(report.eligiblePrintQty)).toBeGreaterThanOrEqual([...sources].reduce((s, id) => s + parseQty(printsById.get(id)!.size!), 0n));
      for (const o of report.orders) {
        expect(parseQty(o.filledQty)).toBeLessThanOrEqual(parseQty(o.sharedFrontQty));
        expect(parseQty(o.sharedFrontQty)).toBeLessThanOrEqual(parseQty(o.frontOfQueueQty));
        if (o.outcome !== 'rejected_by_venue' && o.outcome !== 'never_live') expect(parseQty(o.filledQty) + parseQty(o.missedQty) + parseQty(o.untradedQty)).toBe(parseQty(o.qty));
      }
    }
    // The tapes really did exercise both hard cases.
    expect(lateReorders).toBeGreaterThan(0);
    expect(overlaps).toBeGreaterThan(0);
  });

  it('refuses a ledger whose fills exceed the prints that could have made them', async () => {
    const { entries } = await bids(['1', '1', '1', null], [trade(800, '100.00', '5', 'sell')]);
    const without = entries.filter((e: LedgerEntry) => !(e.type === 'observation' && e.kind === 'trade'));
    expect(() => shadowReport(without, 1000)).toThrow(/eligible prints/);
  });
});

describe('regimes', () => {
  it('labels by training median volatility and by trend strength', () => {
    const w = (volBps: number | null, moveBps: number | null) => ({ pnl: 0, volBps, moveBps });
    expect(fitVolThreshold([[w(1, 0), w(3, 0)], [w(null, null), w(10, 0)]])).toBe(3);
    expect(labelRegime(w(3, 1), 3)).toBe('calm_range');
    expect(labelRegime(w(3, -5), 3)).toBe('calm_trend');
    expect(labelRegime(w(4, 1), 3)).toBe('volatile_range');
    expect(labelRegime(w(4, 7), 3)).toBe('volatile_trend');
    expect(labelRegime(w(null, null), 3)).toBe('no_data');
  });

  it('does not let rounding decide between equal averages, or between zero and a profit', () => {
    const windows = (n: number) => Array.from({ length: n }, () => 0.9498);
    expect([mean(windows(63)), mean(windows(105))]).toEqual([0.9498, 0.9498]);
    expect(blockBootstrap([windows(21), windows(21)])!.mean90).toEqual([0.9498, 0.9498]);
    const label = (xs: number[]) => xs.map((pnl) => ({ regime: 'calm_range' as const, pnl }));
    expect(compareRegimes('x', [label(windows(63))], [label(windows(21)), label(windows(84))])[0]).toMatchObject({ status: 'no_degradation_detected' });
    // Added as fractions, 0.1 + 0.2 - 0.3 is slightly above zero, which would pass for a profit. Blocks are 3 long here.
    const flat = Array.from({ length: 27 }, (_, i) => [0.1, 0.2, -0.3][i % 3]!);
    expect(mean(flat)).toBe(0);
    expect(blockBootstrap([flat])!.mean90).toEqual([0, 0]);
    // Partial sums here are too large to hold a money unit.
    const large = [5e9, 5e9, -0.000001, -5e9, -5e9, 0.000001];
    expect([mean(large), mean([...large].reverse())]).toEqual([0, 0]);
    // Values finer than a money unit are left as they are, and equal ones still have no Sharpe.
    expect(sharpe(Array.from({ length: 49 }, () => 1 / 3))).toBeNull();
    expect(mean([1e-9, 3e-9])).toBeCloseTo(2e-9, 15);
  });

  it('flags degradation only with enough data, and only in the regime that degraded', () => {
    const rows = (regime: 'calm_range' | 'volatile_trend', level: number, n: number) => Array.from({ length: n }, (_, i) => ({ regime, pnl: level + (i % 2 ? 0.1 : -0.1) }));
    const train = [[...rows('calm_range', 1, 40), ...rows('volatile_trend', 1, 40)]];
    const status = (test: ReturnType<typeof rows>) => Object.fromEntries(compareRegimes('x', train, [test]).map((r) => [r.regime, r.status]));
    expect(status([...rows('calm_range', 1, 40), ...rows('volatile_trend', -1, 40)])).toEqual({ calm_range: 'no_degradation_detected', volatile_trend: 'degraded' });
    expect(status(rows('volatile_trend', -1, 29))).toMatchObject({ volatile_trend: 'insufficient_data' });
  });

  it('puts a book seen exactly at a window end in the closing window, as the engine does', async () => {
    const fixture = makeFixture([...flatBooks(0, 2900, '100.00', '100.10'), ...flatBooks(3000, 6000, '105.00', '105.10')], { durationMs: 6000 });
    const r = await replay({ fixture, policy: fixedQuotePolicy({}), controller: null, config: testConfig({ steering: 'disabled' }) });
    expect(r.summary.windowRows.map((w) => Number(w.midChangeBps) !== 0)).toEqual([true, false]);
    expect(windowObservations(r).map((w) => w.moveBps !== 0)).toEqual([true, false]);
  });

  it('labels books too sparse to measure volatility as no_data', async () => {
    const r = await replay({ fixture: makeFixture([book(100, '100.00', '100.10')], { durationMs: 6000 }), policy: fixedQuotePolicy({}), controller: null, config: testConfig({ steering: 'disabled' }) });
    const windows = windowObservations(r);
    const threshold = fitVolThreshold([windows]);
    expect(threshold).toBeNull();
    expect(windows.map((w) => labelRegime(w, threshold))).toEqual(['no_data', 'no_data']);
    expect(labelRegime({ pnl: 0, volBps: 5, moveBps: 1 }, null)).toBe('no_data');
  });

  it('needs two books inside a window, not one compared with the window before', async () => {
    const at = async (...times: number[]) => {
      const books = times.map((t, i) => book(t, i % 2 ? '100.10' : '100.00', i % 2 ? '100.20' : '100.10'));
      return windowObservations(await replay({ fixture: makeFixture(books, { durationMs: 6000 }), policy: fixedQuotePolicy({}), controller: null, config: testConfig({ steering: 'disabled' }) })).map((w) => w.volBps !== null && w.moveBps !== null);
    };
    expect(await at(0, 1700, 3100)).toEqual([true, false]);
    expect(await at(0, 1700, 3100, 3200)).toEqual([true, true]);
  });

  it('does not count a book that was sent again', async () => {
    const run = async (...books: EvSpec[]) =>
      windowObservations(await replay({ fixture: makeFixture(books, { durationMs: 6000 }), policy: fixedQuotePolicy({}), controller: null, config: testConfig({ steering: 'disabled' }) }));
    const first = book(1000, '100.00', '100.10', { bidSize: '1', askSize: '1' });
    /** The venue time of the first, observed 50 ms later. */
    const again = (o: Parameters<typeof book>[3] = {}, bid = '100.00', ask = '100.10') => book(1000, bid, ask, { bidSize: '1', askSize: '1', lag: 50, ...o });
    const measured = async (...books: EvSpec[]) => (await run(...books)).map((w) => w.volBps !== null);
    expect(await measured(first, again())).toEqual([false, false]);
    expect(await measured(first, again(), again({ lag: 60 }))).toEqual([false, false]);
    for (const other of [book(1001, '100.00', '100.10', { bidSize: '1', askSize: '1', lag: 50 }), again({ bidSize: '2' }), again({ askSize: '2' }), again({}, '99.99'), again({}, '100.00', '100.11')]) {
      expect(await measured(first, other)).toEqual([true, false]);
    }
    // In the next window as well, where it would otherwise be one of two.
    const late = book(2990, '100.00', '100.10');
    expect(await measured(late, book(2990, '100.00', '100.10', { lag: 20 }), book(4000, '100.02', '100.12'))).toEqual([false, false]);
    // Behind a newer book it would look like a move there and back.
    const newer = book(1020, '101.00', '101.10');
    expect(await run(first, newer, again())).toEqual(await run(first, newer));
  });

  it('window P&L adds up to the replay total', async () => {
    const [s] = synthetic(1);
    const r = await replay({ fixture: s!.fixture, ...maker(5n).build() });
    const sum = windowObservations(r).reduce((x, w) => x + w.pnl, 0);
    expect(sum).toBeCloseTo(Number(parseMoney(r.summary.portfolio.netPnl)) / 1e6, 5);
  });
});

describe('walk-forward', () => {
  it('plans folds with training strictly before the embargo and test, and no test session reused', () => {
    expect(planFolds(6, options({ embargoSessions: 1 }))).toEqual([
      { train: [0, 1], embargo: [2], test: [3] },
      { train: [1, 2], embargo: [3], test: [4] },
      { train: [2, 3], embargo: [4], test: [5] },
    ]);
    expect(planFolds(4, options({ mode: 'anchored' })).map((f) => f.train)).toEqual([[0, 1], [0, 1, 2]]);
  });

  it.each<[string, number, Partial<WalkForwardOptions>, RegExp]>([
    ['no training sessions', 8, { trainSessions: 0 }, /^trainSessions must be an integer >= 1, got 0$/],
    ['a negative embargo', 8, { embargoSessions: -1 }, /^embargoSessions must be an integer >= 0, got -1$/],
    ['an unknown mode', 8, { mode: 'other' as never }, /^mode must be rolling or anchored, got other$/],
    ['a fractional session count', 7.5, {}, /^sessionCount must be an integer >= 0, got 7\.5$/],
    ['no test sessions', 8, { testSessions: 0 }, /^testSessions must be an integer >= 1, got 0$/],
    ['endless sessions', Number.POSITIVE_INFINITY, {}, /^sessionCount must be an integer >= 0, got Infinity$/],
  ])('refuses to plan folds with %s', (_name, count, o, message) => {
    expect(() => planFolds(count, options(o))).toThrow(message);
  });

  it('chooses from training only: changing the test session cannot change the choice', async () => {
    const a = synthetic(3);
    const swapped = synthetic(3, 900);
    const b = [a[0]!, a[1]!, swapped[2]!];
    const candidates = [maker(5n), maker(12n)];
    const [ra, rb] = [await walkForward(a, candidates, options()), await walkForward(b, candidates, options())];
    expect(rb.folds).toEqual(ra.folds);
    expect(rb.costs[0]!.ledgerHeads).not.toEqual(ra.costs[0]!.ledgerHeads);
  });

  it('is deterministic and always reports mechanics_only on synthetic sessions', async () => {
    const run = () => walkForward(synthetic(4), [maker(5n), maker(8n)], options({ priorTrials: 7 }));
    const a = await run();
    expect(await run()).toEqual(a);
    expect(a.verdict).toBe('mechanics_only');
    expect(a.trials).toBe(9);
    expect(a.testSessions.map((t) => t.session)).toEqual(['s2', 's3']);
    expect(a.candidates.map((c) => c.id)).toEqual(['mm5', 'mm8']);
    expect(a.candidates[0]!.config).toMatchObject({ execution: { makerFeeBps: '2' } });
  });

  it('compares each selected candidate with its own earlier training, each window once', async () => {
    const r = await walkForward(synthetic(8), [maker(5n), maker(8n), maker(12n)], options({ trainSessions: 1 }));
    // Guard: these seeds must make the choice change between folds and repeat, or the test shows nothing.
    expect(new Set(r.folds.map((f) => f.selected)).size).toBeGreaterThan(1);
    expect(r.folds.length).toBeGreaterThan(new Set(r.folds.map((f) => f.selected)).size);
    const perSession = 13;
    for (const id of new Set(r.folds.map((f) => f.selected!))) {
      const mine = r.folds.filter((f) => f.selected === id);
      const rows = r.regimes.filter((x) => x.candidate === id);
      // Reference: the first fold that chose it. Later folds re-train on the same sessions and add nothing.
      expect(rows.reduce((n, x) => n + x.trainWindows, 0)).toBe(mine[0]!.train.length * perSession);
      expect(rows.reduce((n, x) => n + x.testWindows, 0)).toBe(mine.length * perSession);
      expect(mine.flatMap((f) => f.test).some((s) => mine[0]!.train.includes(s))).toBe(false);
    }
    expect([...new Set(r.regimes.map((x) => x.candidate))].sort()).toEqual([...new Set(r.folds.map((f) => f.selected))].sort());
  });

  it('sizes the reported deflated Sharpe by the effective test windows, not by their number', async () => {
    const s = synthetic(6);
    const r = await walkForward(s, [maker(12n)], options({ minTrainFills: 0 }));
    const tested = await Promise.all(s.slice(2).map(async (x) => windowObservations(await replay({ fixture: x.fixture, ...maker(12n).build() })).map((w) => w.pnl)));
    const effective = effectiveObservations(tested);
    expect(effective).toBeLessThan(40);
    expect(r.deflatedSharpe).toMatchObject({ observations: 52, effectiveObservations: effective });
    const xs = tested.flat();
    expect(r.deflatedSharpe!.dsr).toBe(deflatedSharpe({ sharpe: sharpe(xs)!, observations: effective, ...shape(xs)!, trials: 1 })!.dsr);
  });

  it('counts each training session once, however many folds reuse it', () => {
    // Pooled over anchored folds the first session would count twice and give 7; once each it is 5.5.
    expect(trainingMeanOnce([[[10, 10]], [[1, 1]]])).toBe(5.5);
    // Two candidates trained on one session: average them instead of doubling that session's weight.
    expect(trainingMeanOnce([[[2, 2], [4, 4]], [[0, 0]]])).toBe(1.5);
    expect(trainingMeanOnce([])).toBeNull();
    // Added as fractions these are slightly above zero, and the efficiency would divide by that.
    expect(trainingMeanOnce([[[0.1]], [[0.2]], [[-0.3]]])).toBe(0);
    expect(trainingMeanOnce([[[0.1], [0], [0]], [[0.1], [0.1]], [[-0.133333], [-0.133333], [-0.133334]]])).toBe(0);
    for (const uneven of [[[1], [1, 2]], [[1], []], [[], [1]]]) expect(() => trainingMeanOnce([uneven])).toThrow(/must cover the same windows/);
    expect(trainingMeanOnce([[], [[]], [[3, 5]]])).toBe(4);
    // Thirds, sevenths and twenty-firsts of a unit that cancel; divided one by one they leave a rest.
    const runsOf = (n: number, first: number) => Array.from({ length: n }, (_, i) => [i === 0 ? first : 0]);
    expect(trainingMeanOnce([runsOf(3, 0.100002), runsOf(7, 0.100007), runsOf(21, -1.000035)])).toBe(0);
    // 1 to 27 candidates: the common weight is so large that the products no longer fit a floating-point number.
    expect(trainingMeanOnce(Array.from({ length: 27 }, (_, n) => Array.from({ length: n + 1 }, () => [[100.000001, 200.000002, -300.000003][n] ?? 0])))).toBe(0);
    expect(trainingMeanOnce([[[1e-9]], [[3e-9], [5e-9]]])).toBeCloseTo(2.5e-9, 15);
    // The common weight of 1 to 750 candidates is beyond the largest floating-point number.
    expect(trainingMeanOnce(Array.from({ length: 750 }, (_, n) => Array.from({ length: n + 1 }, () => [1])))).toBe(1);
    expect(trainingMeanOnce([runsOf(3, -0.000001), runsOf(2, 0)])).toBeCloseTo(-1e-6 / 6, 20);
  });

  it('runs steered candidates, anchored training and an embargo together', async () => {
    const steered: Candidate = { id: 'steered', build: () => ({ ...maker(5n).build(), controller: new DeterministicController(), config: testConfig({ steering: 'enabled' }) }) };
    const r = await walkForward(synthetic(5), [steered], options({ mode: 'anchored', embargoSessions: 1 }));
    expect(r.folds.map((f) => [f.train, f.embargo, f.test])).toEqual([[['s0', 's1'], ['s2'], ['s3']], [['s0', 's1', 's2'], ['s3'], ['s4']]]);
    expect(r.testSessions.map((t) => t.candidate)).toEqual(['steered', 'steered']);
    expect(r.deflatedSharpe!.observations).toBe(26);
    expect(r.deflatedSharpe!.effectiveObservations).toBeLessThanOrEqual(26);
  });

  it('re-runs the replay with scaled costs and holds the choice fixed', async () => {
    expect(scaleCosts(DEFAULT_EXECUTION, 2)).toEqual({
      ...DEFAULT_EXECUTION,
      makerFeeBps: DEFAULT_EXECUTION.makerFeeBps * 2n,
      placementCost: DEFAULT_EXECUTION.placementCost * 2n,
      cancelCost: DEFAULT_EXECUTION.cancelCost * 2n,
    });
    const { costs } = await walkForward(synthetic(3), [maker(5n)], options());
    const [one, two, three] = costs as [CostRow, CostRow, CostRow];
    expect([one, two, three].map((c) => c.multiplier)).toEqual([1, 2, 3]);
    expect(two.fills).toBe(one.fills);
    expect(parseMoney(two.txCostsPaid)).toBe(parseMoney(one.txCostsPaid) * 2n);
    expect(parseMoney(three.txCostsPaid)).toBe(parseMoney(one.txCostsPaid) * 3n);
    expect(parseMoney(two.netPnl)).toBeLessThan(parseMoney(one.netPnl));
  });

  it.each([[-1], [0], [1.5], [Number.NaN], [2 ** 60]])('refuses cost multiplier %s before running anything', async (bad) => {
    let builds = 0;
    const counted: Candidate = { id: 'c', build: () => { builds++; return maker(5n).build(); } };
    await expect(walkForward(synthetic(3), [counted], options({ costMultipliers: [1, 2, bad] }))).rejects.toThrow(/cost multiplier must be an integer >= 1/);
    expect(builds).toBe(0);
  });

  it('stands aside when no candidate is selectable', async () => {
    const r = await walkForward(synthetic(3), [maker(5n)], options({ minTrainFills: 1_000_000 }));
    expect(r.folds[0]!.selected).toBeNull();
    expect(r.testSessions).toEqual([]);
    expect(r.costs[0]).toMatchObject({ sessions: 0, netPnl: '0.000000', meanPerWindow: null });
    expect(r.deflatedSharpe).toBeNull();
  });

  it('refuses unordered or overlapping sessions, a missing stress multiplier, and bad trial counts', async () => {
    const s = synthetic(3);
    const go = (sessions: Session[], o: Partial<WalkForwardOptions> = {}) => walkForward(sessions, [maker(5n)], options(o));
    await expect(go([s[1]!, s[0]!, s[2]!])).rejects.toThrow(/time order/);
    await expect(go([s[0]!, { ...s[0]!, id: 'copy' }, s[2]!])).rejects.toThrow(/time order/);
    await expect(go(s, { costMultipliers: [1, 3] })).rejects.toThrow(/must include 1 and 2/);
    await expect(go(s, { priorTrials: -1 })).rejects.toThrow(/priorTrials/);
    await expect(go(s, { parameterBasis: 'trust me' as never })).rejects.toThrow(/parameterBasis/);
    await expect(go(s.slice(0, 2))).rejects.toThrow(/too few/);
  });
});

describe('JSON in which a field may be given only once', () => {
  it.each([
    '{"a":1,"b":[{"a":2},{"a":3}],"c":{"a":{"a":4}}}',
    '{"a":"\\"a\\": 1, \\\\","b":"\\\\"}',
    '{"a" : ["a", "b"], "b":"a:"}',
    '{"a":"{","b":{"a":"}"},"c":1}',
    '{"__proto__":1,"constructor":2,"":3}',
    '[]', 'null', '"a"', '7',
  ])('reads %s as usual', (text) => {
    expect(parseJson(text)).toEqual(JSON.parse(text));
  });

  it.each([
    ['{"a":1,"a":1}', 'a'],
    ['{"x":{"a":1,"b":2,"a" : 3}}', 'a'],
    ['[{"a":1},{"b":1,"b":2}]', 'b'],
    ['{"a":1,"\\u0061":2}', 'a'],
    ['{"a":{"b":1},"a":{"c":2}}', 'a'],
    ['{"b":{"a":1},"c":"}","b":2}', 'b'],
    ['{"__proto__":1,"__proto__":2}', '__proto__'],
  ])('refuses %s', (text, name) => {
    expect(() => parseJson(text)).toThrow(`the field ${name} is given more than once`);
  });
});

describe('verdict on non-synthetic sessions', () => {
  // As many events as the observation counts below claim, the largest of them included.
  const fixture = makeFixture(flatBooks(0, 101_000, '100.00', '100.10'), { durationMs: 102_000 });
  const { syntheticLabel: _label, ...unlabelled } = fixture.header;
  // Made up, and marked as recorded only to reach the verdicts behind the synthetic one.
  const { generator: _generator, generatorVersion: _version, ...provenance } = fixture.header.provenance;
  const header = { ...unlabelled, synthetic: false, provenance: { ...provenance, source: 'recorded' as const } };
  // One training session, and one test session of 100 windows for each of five folds.
  const recorded = parseRecording(serializeFixture({ ...fixture, header }));
  const real: Session[] = ['r', 't0', 't1', 't2', 't3', 't4'].map((id) => ({ id, fixture: recorded }));
  type Counts = NonNullable<SessionRow['observations']>;
  const observed = (first: Partial<Counts> | null = {}) => ({
    observed: real.map(({ id }, n) => ({ id, tradesWithoutSide: 0, observations: n === 0 && first === null ? null : { accepted: 1000, rejected: 10, windows: 100, observedWindows: 100, ...(n === 0 ? first : {}) } })),
  });
  const cost = (multiplier: number, o: Partial<CostRow> = {}): CostRow => ({
    multiplier, sessions: 5, windows: 500, fills: 100, uncertainPrints: 0, netPnl: '500', feesPaid: '0', txCostsPaid: '0', meanPerWindow: 1, sharpePerWindow: 1,
    bootstrap: { mean90: [0.5, 1.5], drawdown: { p50: 0, p95: 0, p99: 0 } }, killSwitchSessions: [], ledgerHeads: [], ...o,
  });
  const folds = Array.from({ length: 5 }, (_, index) => ({ index, train: ['r'], embargo: [], test: [`t${index}`], selected: 'x', scores: [{ candidate: 'x', fills: 100, score: 1, excluded: null }] }));
  const withScores = (...scores: Fold['scores']) => ({ folds: folds.map((f, n) => (n === 2 ? { ...f, scores } : f)) });
  /** The same test sessions in one fold less. */
  const fourFolds = [...folds.slice(0, 3), { ...folds[3]!, test: ['t3', 't4'] }];
  const regime = (name: 'calm_range' | 'volatile_range', status: RegimeRow['status'] = 'no_degradation_detected', o: Partial<RegimeRow> = {}): RegimeRow => ({
    candidate: 'x', regime: name, trainWindows: 50, testWindows: 250, trainMean: 1, testMean: status === 'degraded' ? 0.2 : 1, testMean90: status === 'degraded' ? [0, 0.5] : [0.5, 1.5], status, ...o,
  });
  const good = { sessions: real, ...observed(), folds, costs: [cost(1), cost(STRESS_MULTIPLIER)], dsr: 0.99, effectiveObservations: 400, parameterBasis: 'caller_attested' as const, regimes: [regime('calm_range'), regime('volatile_range')] };

  it('is reached through walkForward only', () => {
    expect(Object.keys(evaluation)).toContain('walkForward');
    expect(Object.keys(evaluation)).not.toContain('judge');
  });

  it('needs two books in 90% of the windows of a session', () => {
    expect(judge({ ...good, ...observed({ observedWindows: 90 }) }).verdict).toBe('not_rejected');
    expect(judge({ ...good, ...observed({ observedWindows: 89 }) })).toEqual({ verdict: 'inconclusive', reasons: ['fewer than 90% of the windows hold two different order books in r'] });
  });

  it('trusts only recordings whose fields were checked before they were converted', () => {
    const copy = real.map((s, n) => (n === 1 ? { ...s, fixture: { ...s.fixture } } : s));
    expect(judge({ ...good, sessions: copy })).toEqual({ verdict: 'inconclusive', reasons: ['not read with parseRecording, so missing fields would not show: t0'] });
    // Generated sessions have no file that could lack a field.
    const generated = real.map((s) => ({ ...s, fixture }));
    expect(judge({ ...good, sessions: generated })).toEqual({ verdict: 'mechanics_only', reasons: ['synthetic sessions: this checks the tooling and says nothing about a strategy'] });
  });

  it('takes the first of two equally good candidates for the winner, and any order of the rest', () => {
    const s = (candidate: string, score: number | null, excluded: string | null = null) => ({ candidate, fills: 100, score, excluded });
    expect(judge({ ...good, ...withScores(s('y', 9, 'loss limit tripped in training'), s('w', 0.5), s('x', 1), s('z', 1), s('v', null, 'no variation in training P&L')) }).verdict).toBe('not_rejected');
  });

  it.each([
    ['a winner that was ruled out', withScores({ candidate: 'x', fills: 100, score: 1, excluded: 'loss limit tripped in training' })],
    ['a winner without a score row', withScores()],
    ['a winner with a lower score than another', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 100, score: 1.1, excluded: null })],
    ['a winner listed after an equal one', withScores({ candidate: 'y', fills: 100, score: 1, excluded: null }, { candidate: 'x', fills: 100, score: 1, excluded: null })],
    ['a winner without a score', withScores({ candidate: 'x', fills: 100, score: null, excluded: null })],
    ['a rival without a number for a score', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 100, score: NaN, excluded: null })],
    ['a winner with impossible fills', withScores({ candidate: 'x', fills: -1, score: 1, excluded: null })],
    ['impossible fills of a rival that was ruled out', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 1.5, score: 1, excluded: 'loss limit tripped in training' })],
    ['a score that is not a number of a rival that was ruled out', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 9, score: NaN, excluded: 'loss limit tripped in training' })],
    ['a winner with a profit but no fills', withScores({ candidate: 'x', fills: 0, score: 0.5, excluded: null })],
    ['a rival that was ruled out with a profit but no fills', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 0, score: 0.5, excluded: 'fewer than 30 training fills' })],
    ['a rival in the running without a score', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'y', fills: 100, score: null, excluded: null })],
    ['two score rows for the winner', withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, { candidate: 'x', fills: 100, score: 0.5, excluded: null })],
  ])('does not accept %s', (_name, change) => {
    expect(judge({ ...good, ...change })).toEqual({ verdict: 'inconclusive', reasons: ['a fold did not select the best candidate of its training scores'] });
  });

  it.each([
    ['negative fees', cost(1, { feesPaid: '-1' }), 'at 1x costs fees of -1 and charges of 0 cannot be negative'],
    ['negative charges at 3x', cost(3, { txCostsPaid: '-0.000001' }), 'at 3x costs fees of 0 and charges of -0.000001 cannot be negative'],
    ['a gain without fills', cost(3, { fills: 0 }), 'at 3x costs a net P&L of 500 with fees of 0 is not possible without fills'],
    ['fees without fills', cost(3, { fills: 0, netPnl: '0', meanPerWindow: 0, sharpePerWindow: null, feesPaid: '1', bootstrap: null }), 'at 3x costs a net P&L of 0 with fees of 1 is not possible without fills'],
    ['free costs', cost(0), '0 is not a cost level'],
    ['a fraction of the costs', cost(1.5), '1.5 is not a cost level'],
    ['a loss limit in a session that was not tested', cost(3, { killSwitchSessions: ['t0', 'r'] }), 'at 3x costs the loss limit is said to trip in t0, r, which are not all different test sessions'],
    ['a loss limit that trips twice in a session', cost(3, { killSwitchSessions: ['t0', 't0'] }), 'at 3x costs the loss limit is said to trip in t0, t0, which are not all different test sessions'],
    ['impossible counts at 3x', cost(3, { fills: -1 }), 'at 3x costs the counts are not valid: 5 sessions, 500 windows, -1 fills, 0 undecidable prints'],
    ['a mean at 3x that is not the net', cost(3, { meanPerWindow: 2 }), 'at 3x costs a mean of 2 over 500 windows does not give the net P&L of 500'],
    ['a backward interval at 3x', cost(3, { bootstrap: { mean90: [1.5, 0.5], drawdown: { p50: 0, p95: 0, p99: 0 } } }), 'at 3x costs the interval of mean P&L per window is not valid: 1.5 to 0.5'],
    ['a negative drawdown at 3x', cost(3, { bootstrap: { mean90: [0.5, 1.5], drawdown: { p50: -1, p95: 0, p99: 0 } } }), 'at 3x costs the drawdown percentiles are not valid: -1, 0, 0'],
  ])('does not accept %s', (_name, row, reason) => {
    expect(judge({ ...good, costs: [...good.costs.filter((c) => c.multiplier !== row.multiplier), row] })).toEqual({ verdict: 'inconclusive', reasons: [reason] });
  });

  it('does not ask for a good result at 3x', () => {
    const row = cost(3, { netPnl: '-500', meanPerWindow: -1, sharpePerWindow: -1, fills: 3, bootstrap: null, killSwitchSessions: ['t0'] });
    expect(judge({ ...good, costs: [...good.costs, row] }).verdict).toBe('not_rejected');
  });

  it('accepts a level without fills that lost only its charges', () => {
    const row = cost(3, { fills: 0, netPnl: '-500', txCostsPaid: '500', meanPerWindow: -1, sharpePerWindow: null, bootstrap: null });
    expect(judge({ ...good, costs: [...good.costs, row] }).verdict).toBe('not_rejected');
  });

  it('does not count a regime nobody defined', () => {
    const v = judge({ ...good, regimes: [regime('bogus' as never), regime('volatile_range')] });
    expect(v).toEqual({ verdict: 'inconclusive', reasons: ['the numbers of x in regime bogus are not valid'] });
  });

  it('accepts scores of rivals that never filled and paid charges or nothing', () => {
    const idle = (candidate: string, score: number | null) => ({ candidate, fills: 0, score, excluded: 'fewer than 30 training fills' });
    expect(judge({ ...good, ...withScores({ candidate: 'x', fills: 100, score: 1, excluded: null }, idle('y', -0.5), idle('z', 0), idle('v', null)) }).verdict).toBe('not_rejected');
  });

  it('needs as many events as were observed', () => {
    const events = recorded.events.length;
    expect(events).toBe(1011);
    expect(judge({ ...good, ...observed({ accepted: events - 10 }) }).verdict).toBe('not_rejected');
    expect(judge({ ...good, ...observed({ accepted: events - 9 }) })).toEqual({ verdict: 'inconclusive', reasons: ['the observation counts are not valid in r'] });
  });

  it('needs an observation for a trade where there are fills', () => {
    const full = (ids: string[], accepted: number) => ({ observed: good.observed.map((o) => (ids.includes(o.id) ? { ...o, observations: { ...o.observations!, accepted, rejected: 0 } } : o)) });
    const tests = ['t0', 't1', 't2', 't3', 't4'];
    // 100 observed windows need 200 books.
    expect(judge({ ...good, ...full(tests, 200) })).toEqual({ verdict: 'inconclusive', reasons: [
      'at 1x costs there are 100 fills, but the observations leave no room for a trade', 'at 2x costs there are 100 fills, but the observations leave no room for a trade'] });
    expect(judge({ ...good, ...full(['r'], 200) })).toEqual({ verdict: 'inconclusive', reasons: ['a fold has training fills, but its observations leave no room for a trade'] });
    expect(judge({ ...good, ...full(['r', ...tests], 201) }).verdict).toBe('not_rejected');
    // One trade in one test session is enough for this check.
    const one = full(tests, 200).observed.map((o) => (o.id === 't0' ? { ...o, observations: { ...o.observations!, accepted: 201 } } : o));
    expect(judge({ ...good, observed: one }).verdict).toBe('not_rejected');
    // Too few for the books of one session, whatever the others have.
    expect(judge({ ...good, ...full(['t0'], 199) })).toEqual({ verdict: 'inconclusive', reasons: ['the observation counts are not valid in t0'] });
  });

  it('never says more than not_rejected', () => {
    expect(judge(good)).toEqual({ verdict: 'not_rejected', reasons: [] });
  });

  it.each([
    ['doubled costs', { costs: [cost(1), cost(2, { bootstrap: { mean90: [-0.1, 1], drawdown: { p50: 0, p95: 0, p99: 0 } } })] }, /2x costs the 90% interval/],
    ['deflated Sharpe', { dsr: 0.9 }, /deflated Sharpe 0\.900/],
    ['base costs', { costs: [cost(1, { bootstrap: { mean90: [-0.1, 1], drawdown: { p50: 0, p95: 0, p99: 0 } } }), cost(2)] }, /1x costs the 90% interval/],
    ['loss limit at 1x', { costs: [cost(1, { killSwitchSessions: ['t0'] }), cost(2)] }, /1x costs the loss limit tripped/],
    ['loss limit at 2x', { costs: [cost(1), cost(2, { killSwitchSessions: ['t0'] })] }, /2x costs the loss limit tripped/],
    ['a degraded regime', { regimes: [regime('calm_range', 'degraded'), regime('volatile_range', 'no_degradation_detected', { testMean: 1.8, testMean90: [1.5, 2] })] }, /degraded in regime calm_range/],
  ])('rejects on %s', (_name, change, reason) => {
    const v = judge({ ...good, ...change });
    expect(v.verdict).toBe('rejected');
    expect(v.reasons.join()).toMatch(reason);
  });

  const tripped = { fills: 12, killSwitchSessions: ['t0'], bootstrap: { mean90: [-5, -1] as [number, number], drawdown: { p50: 50, p95: 50, p99: 50 } } };
  const costsWith = (at: number, o: Partial<CostRow>, other: Partial<CostRow> = {}) => [1, STRESS_MULTIPLIER].map((m) => cost(m, m === at ? o : other));

  describe.each([1, STRESS_MULTIPLIER])('a loss limit that stops trading early at %ix costs', (m) => {
    it('rejects and still reports the few fills', () => {
      const v = judge({ ...good, costs: costsWith(m, tripped) });
      expect(v.verdict).toBe('rejected');
      expect(v.reasons).toContain(`at ${m}x costs 12 test fills, at least 30 needed`);
      expect(v.reasons).toContain(`at ${m}x costs the loss limit tripped in t0`);
    });

    it.each([
      ['too few fills at the other cost level', { costs: costsWith(m, tripped, { fills: 12 }) }],
      ['undecidable prints', { costs: costsWith(m, { ...tripped, uncertainPrints: 1 }) }],
      ['no interval', { costs: costsWith(m, { ...tripped, bootstrap: null }) }],
      ['few folds', { folds: fourFolds }],
      ['a single regime', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 100, testWindows: 500 })] }],
      ['dependent test windows', { effectiveObservations: 29.9 }],
      ['unvalidated parameters', { parameterBasis: 'unvalidated_defaults' as const }],
      ['a config file, which is only a claim', { parameterBasis: 'unvalidated_config' as const }],
      ['refused observations', observed({ rejected: 11 })],
    ])('stays inconclusive with %s', (_name, change) => {
      expect(judge({ ...good, costs: costsWith(m, tripped), ...change }).verdict).toBe('inconclusive');
    });

    it('stays mechanics_only on synthetic sessions', () => {
      expect(judge({ ...good, sessions: [{ id: 'r', fixture }], costs: costsWith(m, tripped) }).verdict).toBe('mechanics_only');
    });
  });

  it.each([
    ['few folds', { folds: fourFolds }],
    ['few fills at 1x', { costs: [cost(1, { fills: 29 }), cost(2)] }],
    ['few fills at 2x', { costs: [cost(1), cost(2, { fills: 29 })] }],
    ['undecidable prints at 1x', { costs: [cost(1, { uncertainPrints: 6 }), cost(2)] }],
    ['one trade without a side', { observed: observed().observed.map((o, n) => (n === 0 ? { ...o, tradesWithoutSide: 1 } : o)) }],
    ['undecidable prints at 2x', { costs: [cost(1), cost(2, { uncertainPrints: 6 })] }],
    ['no interval at 1x', { costs: [cost(1, { bootstrap: null }), cost(2)] }],
    ['a single regime', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 100, testWindows: 500 })] }],
    ['regimes with too little data', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 85 }), regime('volatile_range', 'insufficient_data', { trainWindows: 15 })] }],
    ['too few training windows whatever the status says', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 71 }), regime('volatile_range', 'no_degradation_detected', { trainWindows: 29 })] }],
    ['unlabelled windows', { regimes: [regime('calm_range'), regime('volatile_range', 'no_degradation_detected', { regime: 'no_data' })] }],
    ['regimes tested only for another candidate', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 100, testWindows: 500 }), regime('volatile_range', 'no_degradation_detected', { candidate: 'y' })] }],
    ['dependent test windows', { effectiveObservations: 29.9 }],
    ['unvalidated parameters', { parameterBasis: 'unvalidated_defaults' as const }],
    ['a config file, which is only a claim', { parameterBasis: 'unvalidated_config' as const }],
    ['refused observations', observed({ rejected: 11 })],
    ['time without books', observed({ observedWindows: 89 })],
  ])('is inconclusive on %s, even when something also failed', (_name, change) => {
    expect(judge({ ...good, ...change }).verdict).toBe('inconclusive');
    expect(judge({ ...good, dsr: 0, ...change }).verdict).toBe('inconclusive');
  });

  it('ignores trades without a side in a session that no fold used', () => {
    const spare = { id: 'spare', tradesWithoutSide: 3, observations: null };
    expect(judge({ ...good, sessions: [...real, { ...real[0]!, id: 'spare' }], observed: [...good.observed, spare] })).toEqual(judge(good));
    expect(judge(good).verdict).toBe('not_rejected');
  });

  it.each<[string, Partial<Session['fixture']['header']>]>([
    ['a synthetic source', { provenance: { ...provenance, source: 'synthetic' } }],
    ['the name of a generator', { provenance: { ...header.provenance, generator: 'markout-ledger/synthetic' } }],
    ['the version of a generator', { provenance: { ...header.provenance, generatorVersion: '1.0.0' } }],
    ['a seed of zero', { provenance: { ...header.provenance, seed: 0 } }],
    ['the synthetic label', { syntheticLabel: fixture.header.syntheticLabel! }],
  ])('treats a session as synthetic when only %s says so', (_name, change) => {
    expect(judge({ ...good, sessions: [{ id: 'r', fixture: { ...fixture, header: { ...header, ...change } } }] }).verdict).toBe('mechanics_only');
  });

  const interval = (low: number, high: number) => ({ costs: [cost(1, { bootstrap: { mean90: [low, high], drawdown: { p50: 0, p95: 0, p99: 0 } } }), cost(2)] });
  it.each([
    ['deflated Sharpe that is not a number', { dsr: Number.NaN }],
    ['deflated Sharpe above 1', { dsr: 1.01 }],
    ['infinite deflated Sharpe', { dsr: Number.POSITIVE_INFINITY }],
    ['effective window count that is not a number', { effectiveObservations: Number.NaN }],
    ['infinite effective window count', { effectiveObservations: Number.POSITIVE_INFINITY }],
    ['lower bound that is not a number', interval(Number.NaN, 1)],
    ['infinite interval', interval(0.5, Number.POSITIVE_INFINITY)],
    ['interval in the wrong order', interval(1.5, 0.5)],
    ['infinite fill count', { costs: [cost(1, { fills: Number.POSITIVE_INFINITY }), cost(2)] }],
    ['negative undecidable print count', { costs: [cost(1, { uncertainPrints: -1 }), cost(2)] }],
    ['infinite session count', { costs: [cost(1, { sessions: Number.POSITIVE_INFINITY }), cost(2)] }],
    ['regime without an interval', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean90: null })] }],
    ['regime without a mean', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean: null })] }],
    ['regime status that hides a degradation', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean90: [0, 0.5] })] }],
    ['regime status that hides missing data', { regimes: [regime('volatile_range', 'no_degradation_detected', { testWindows: 471 }), regime('calm_range', 'no_degradation_detected', { testWindows: 29 })] }],
    ['session without observation counts', { observed: [] }],
    ['observation count of another session', { observed: observed().observed.map((o, n) => (n === 0 ? { ...o, id: 'other' } : o)) }],
    ['replayed session whose observations are unknown', observed(null)],
    ['result without sessions', { costs: [cost(1, { sessions: 0 }), cost(2)] }],
    ['result over more windows than the test sessions have', { costs: [cost(1), cost(2, { windows: 501 })] }],
    ['session with more observed windows than windows', observed({ observedWindows: 101 })],
    ['window count that is not a number', observed({ windows: Number.NaN })],
    ['empty list of sessions', { sessions: [], observed: [] }],
    ['empty list of sessions beside observation rows', { sessions: [] }],
    ['session with fewer observations than its windows need', observed({ accepted: 199, rejected: 0 })],
    ['session without windows', observed({ windows: 0, observedWindows: 0 })],
    ['count of trades without a side that is not a number', { observed: observed().observed.map((o) => ({ ...o, tradesWithoutSide: Number.NaN })) }],
    ['fractional window count', { costs: [cost(1, { windows: 499.5 }), cost(2)] }],
    ['infinite observation count', observed({ accepted: Number.POSITIVE_INFINITY })],
    ['negative refused count', observed({ rejected: -1 })],
    ['effective window count above the real one', { effectiveObservations: 501 }],
    ['infinite regime window count', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testWindows: Number.POSITIVE_INFINITY })] }],
    ['regime mean that is not a number', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean: Number.NaN })] }],
    ['regime interval in the wrong order', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean90: [2, 1] })] }],
    ['fill count that is not a number', { costs: [cost(1), cost(2, { fills: Number.NaN })] }],
    ['undecidable print count that is not a number', { costs: [cost(1, { uncertainPrints: Number.NaN }), cost(2)] }],
    ['observation count that is not a number', observed({ accepted: Number.NaN })],
  ])('is inconclusive on an unusable statistic: %s', (_name, change) => {
    const v = judge({ ...good, ...change });
    expect(v.verdict).toBe('inconclusive');
    expect(v.reasons).not.toEqual([]);
  });

  it('names the session whose observations are unknown or impossible', () => {
    expect(judge({ ...good, ...observed(null) }).reasons).toContain('no observation counts for r');
    expect(judge({ ...good, ...observed({ windows: 0, observedWindows: 0 }) }).reasons).toContain('the observation counts are not valid in r');
  });

  it('names the counts that are not valid', () => {
    expect(judge({ ...good, costs: [cost(1), cost(2, { fills: Number.NaN })] }).reasons).toEqual(['at 2x costs the counts are not valid: 5 sessions, 500 windows, NaN fills, 0 undecidable prints']);
  });

  it.each([
    ['a mean that is not a number', { costs: [cost(1, { meanPerWindow: Number.NaN, netPnl: '-500' }), cost(2)] }, 'at 1x costs a mean of NaN over 500 windows does not give the net P&L of -500'],
    ['a net P&L one unit off', { costs: [cost(1, { netPnl: '500.000001' }), cost(2)] }, 'at 1x costs a mean of 1 over 500 windows does not give the net P&L of 500.000001'],
    ['a net P&L too large for a number', { costs: [cost(1, { netPnl: '9'.repeat(320) }), cost(2)] }, `at 1x costs a mean of 1 over 500 windows does not give the net P&L of ${'9'.repeat(320)}`],
    ['a Sharpe that is not a number', { costs: [cost(1), cost(2, { sharpePerWindow: Number.NaN })] }, 'at 2x costs a Sharpe of NaN does not fit a mean of 1'],
    ['an infinite Sharpe', { costs: [cost(1), cost(2, { sharpePerWindow: Number.POSITIVE_INFINITY })] }, 'at 2x costs a Sharpe of Infinity does not fit a mean of 1'],
    ['a Sharpe of the other sign', { costs: [cost(1, { sharpePerWindow: -1 }), cost(2)] }, 'at 1x costs a Sharpe of -1 does not fit a mean of 1'],
    ['an interval above zero around a loss', { costs: [cost(1, { meanPerWindow: -1, netPnl: '-500', sharpePerWindow: -1 }), cost(2)] }, 'at 1x costs the interval of mean P&L per window is above zero, but the mean itself is not'],
    ['no mean although there are windows', { costs: [cost(1), cost(2, { meanPerWindow: null })] }, 'at 2x costs a mean of null over 500 windows does not give the net P&L of 500'],
    ['a net P&L that the mean does not give', { costs: [cost(1), cost(2, { netPnl: '499.99' })] }, 'at 2x costs a mean of 1 over 500 windows does not give the net P&L of 499.99'],
    ['more windows than the test sessions have', { costs: [cost(1), cost(2, { windows: 501 })] }, 'at 2x costs the result covers 5 sessions and 501 windows, the test folds 5 and 500'],
    ['regime windows without a mean', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean: null })] }, 'the numbers of x in regime calm_range are not valid'],
    ['a deflated Sharpe without a Sharpe', { costs: [cost(1, { sharpePerWindow: null }), cost(2)] }, 'there is a deflated Sharpe, but no Sharpe that it could come from'],
    ['regime means that give another total', { regimes: good.regimes.map((r) => ({ ...r, testMean: -1 })) }, 'the regime means do not add up to the net P&L at 1x costs'],
    ['a regime mean finer than money', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { testMean: 1.000000001 })] }, 'the means of x in regime calm_range are not sums of money over their windows'],
    ['a training mean finer than money', { regimes: [regime('volatile_range'), regime('calm_range', 'no_degradation_detected', { trainMean: 1.000000001 })] }, 'the means of x in regime calm_range are not sums of money over their windows'],
    ['a third regime with enough windows but no interval', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 35, testWindows: 200 }), regime('volatile_range', 'no_degradation_detected', { trainWindows: 35, testWindows: 200 }), { ...regime('calm_range', 'insufficient_data', { trainWindows: 30, testWindows: 100, testMean90: null }), regime: 'calm_trend' as const }] }, 'the numbers of x in regime calm_trend are not valid'],
    ['a drawdown percentile that is null', { costs: [cost(1, { bootstrap: { mean90: [0.5, 1.5], drawdown: { p50: null as never, p95: 1, p99: 2 } } }), cost(2)] }, 'at 1x costs the drawdown percentiles are not valid: , 1, 2'],
    ['a negative drawdown', { costs: [cost(1, { bootstrap: { mean90: [0.5, 1.5], drawdown: { p50: 0, p95: -1, p99: 0 } } }), cost(2)] }, 'at 1x costs the drawdown percentiles are not valid: 0, -1, 0'],
    ['an infinite drawdown', { costs: [cost(1), cost(2, { bootstrap: { mean90: [0.5, 1.5], drawdown: { p50: 0, p95: 1, p99: Number.POSITIVE_INFINITY } } })] }, 'at 2x costs the drawdown percentiles are not valid: 0, 1, Infinity'],
    ['observation rows in another order', { observed: [...good.observed].reverse() }, 'the observation rows do not match the sessions'],
    ['a fold trained on a later session', { folds: folds.map((f, n) => (n === 0 ? { ...f, train: ['t4'] } : f)) }, 'a fold is not training, embargo and test sessions in time order'],
    ['a fold without training', { folds: folds.map((f, n) => (n === 2 ? { ...f, train: [] } : f)) }, 'a fold is not training, embargo and test sessions in time order'],
    ['a fold that tests its embargoed session', { folds: folds.map((f, n) => (n === 2 ? { ...f, embargo: f.test } : f)) }, 'a fold is not training, embargo and test sessions in time order'],
    ['a fold without a test', { folds: [...folds, { ...folds[0]!, index: 5, test: [] }] }, 'a fold is not training, embargo and test sessions in time order'],
    ['a fold that tests an unknown session', { folds: folds.map((f, n) => (n === 0 ? { ...f, test: ['elsewhere'] } : f)) }, 'a fold is not training, embargo and test sessions in time order'],
    ['a fold trained on an unknown session', { folds: folds.map((f, n) => (n === 0 ? { ...f, train: ['elsewhere'] } : f)) }, 'a fold is not training, embargo and test sessions in time order'],
    ['two results for one cost level', { costs: [cost(1), cost(2), cost(1, { killSwitchSessions: ['t0'] })] }, 'there is more than one result for a cost level'],
    ['one test session in every fold', { folds: folds.map((f) => ({ ...f, test: ['t0'] })) }, 'a session is tested twice'],
    ['a fold tested on its training session', { folds: folds.map((f) => ({ ...f, train: ['t0'] })) }, 'a fold is not training, embargo and test sessions in time order'],
    ['more regime windows than test windows', { regimes: good.regimes.map((r) => ({ ...r, testWindows: 999_999 })) }, 'the regimes of x do not add up to its 100 training and 500 test windows'],
    ['test windows without a regime', { regimes: [regime('calm_range'), regime('volatile_range', 'no_degradation_detected', { testWindows: 249 })] }, 'the regimes of x do not add up to its 100 training and 500 test windows'],
    ['training windows without a regime', { regimes: [regime('calm_range'), regime('volatile_range', 'no_degradation_detected', { trainWindows: 49 })] }, 'the regimes of x do not add up to its 100 training and 500 test windows'],
    ['one regime twice', { regimes: [regime('calm_range', 'no_degradation_detected', { trainWindows: 35, testWindows: 125 }), regime('calm_range', 'no_degradation_detected', { trainWindows: 35, testWindows: 125 }), regime('volatile_range', 'no_degradation_detected', { trainWindows: 30 })] }, 'the regimes of x do not add up to its 100 training and 500 test windows'],
  ])('is inconclusive on evidence that contradicts itself: %s', (_name, change, reason) => {
    const v = judge({ ...good, ...change });
    expect(v.verdict).toBe('inconclusive');
    expect(v.reasons).toContain(reason);
  });

  it('accepts as many effective windows as there are', () => {
    expect(judge({ ...good, effectiveObservations: 500 }).verdict).toBe('not_rejected');
  });

  it('needs a result at both cost levels', () => {
    expect(() => judge({ ...good, costs: [cost(1)] })).toThrow(/no result at 2x/);
  });
});

describe('evaluation CLI', () => {
  it('trims fixture paths, refuses empty or repeated ones, and tells equal basenames apart', () => {
    expect(parseFixtureList(' d1/a.jsonl , d1/b.jsonl')).toEqual([{ id: 'a.jsonl', path: 'd1/a.jsonl' }, { id: 'b.jsonl', path: 'd1/b.jsonl' }]);
    expect(parseFixtureList('x/d1/a.jsonl,x/d2/a.jsonl').map((f) => f.id)).toEqual(['d1/a.jsonl', 'd2/a.jsonl']);
    expect(() => parseFixtureList('a.jsonl,,b.jsonl')).toThrow('fixture path 2 of 3 is empty');
    expect(() => parseFixtureList(' ')).toThrow(/is empty/);
    expect(() => parseFixtureList('d1/a.jsonl,d1/../d1/a.jsonl')).toThrow(/listed twice/);
  });

  it('runs end to end, states its assumptions, and fails cleanly on a bad path list', () => {
    const out = mkdtempSync(join(tmpdir(), 'ml-evaluate-'));
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/evaluate.ts', '--prior-trials', '0', '--out', out, ...args], { encoding: 'utf8' });
    try {
      const ok = cli('--sessions', '4');
      expect(ok.stderr).toBe('');
      expect(ok.status).toBe(0);
      expect(ok.stdout).toMatch(/Verdict: mechanics_only/);
      expect(ok.stdout).toMatch(/maker fee 2 bps/);
      const report = JSON.parse(readFileSync(join(out, 'walk-forward.json'), 'utf8')) as { options: WalkForwardOptions; reasons: string[] };
      expect(report.options.parameterBasis).toBe('unvalidated_defaults');
      expect(report.reasons.join()).toMatch(/unvalidated defaults/);
      const bad = cli('--fixtures', 'a.jsonl,,b.jsonl');
      expect(bad.status).toBe(1);
      expect(bad.stderr).toMatch(/fixture path 2 of 3 is empty/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
