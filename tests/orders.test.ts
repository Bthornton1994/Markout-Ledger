import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/core/hash.js';
import { parseMoney, parsePrice, parseQty, QTY_SCALE } from '../src/core/money.js';
import { OrderManager } from '../src/orders/manager.js';
import { SimulatedExchange } from '../src/orders/simulator.js';
import { supervise } from '../src/orders/supervisor.js';
import type { Limits, Quote } from '../src/orders/model.js';

const limits: Limits = {
  tickSize: parsePrice('0.01'), lotSize: parseQty('0.1'), feeBps: 10n,
  maxOrderQty: parseQty('2'), maxPosition: parseQty('3'), maxOrderValue: parseMoney('250'),
  minPrice: parsePrice('50'), maxPrice: parsePrice('150'), maxOpenOrders: 3, maxOrdersPerMinute: 5,
  maxLoss: parseMoney('25'), maxDrawdown: parseMoney('40'), maxAgeMs: 500, maxClockSkewMs: 50,
};
const buy = { clientId: 'decision-1', side: 'buy' as const, price: parsePrice('100'), qty: parseQty('1') };
const second = { ...buy, clientId: 'decision-2' };
const sell = { ...buy, clientId: 'sell', side: 'sell' as const, price: parsePrice('101') };
const quote = (now = 1000, bid = '100'): Quote => ({
  now, observedAt: now, venueTime: now, bestBid: parsePrice(bid), bestAsk: parsePrice(bid) + parsePrice('1'),
});

const roots: string[] = [];
function setup(overrides: Partial<Limits> = {}, cash = '1000') {
  const root = mkdtempSync(join(tmpdir(), 'ml-orders-'));
  roots.push(root);
  const exchange = SimulatedExchange.create(root, 'paper', parseMoney(cash), { ...limits, ...overrides });
  return { root, exchange };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function running(overrides: Partial<Limits> = {}, cash = '1000') {
  const { root, exchange } = setup(overrides, cash);
  const manager = new OrderManager(exchange);
  manager.reconcile(quote());
  return { root, exchange, manager };
}

describe('venue cancel timer', () => {
  function protectedAccount() {
    let now = 10_000;
    const { root } = setup({ cancelAfterMs: 100 });
    const open = () => SimulatedExchange.open(root, 'paper', () => now);
    const host = open();
    const venue = open();
    const manager = new OrderManager(host);
    return { root, open, host, venue, manager, at: (time: number) => { now = time; } };
  }

  it.each([0, -1, 1.25, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses invalid cancelAfterMs %s', cancelAfterMs => {
    expect(() => setup({ cancelAfterMs })).toThrow(/cancelAfterMs/);
  });

  it('requires arming before submission and renews only from a new validated observation', () => {
    const { manager, venue, at } = protectedAccount();
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/heartbeat/);
    expect(manager.view().orders).toEqual([]);
    expect(manager.heartbeat(quote())).toBe(10_100);
    manager.submit(buy, quote());
    at(10_080);
    expect(() => manager.heartbeat({ ...quote(), now: 1080 })).toThrow(/new observation/);
    expect(venue.tick()?.expiresAt).toBe(10_100);
    at(10_099);
    expect(manager.heartbeat(quote(1099))).toBe(10_199);
    at(10_100);
    expect(venue.snapshot().orders[0]?.state).toBe('acknowledged');
    at(10_199);
    expect(() => manager.heartbeat(quote(1199))).toThrow(/venue timeout/);
    expect(venue.snapshot().orders[0]?.state).toBe('cancelled');
  });

  it('expires at equality after a host outage and reconciles the partial fill exactly once', () => {
    const { manager, host, venue, open, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    manager.submit(second, quote());
    manager.cancel(second.clientId);
    host.connected = false;
    at(10_099);
    expect(() => manager.heartbeat(quote(1099))).toThrow(/disconnected/);
    venue.fill(buy.clientId, 'pre', parseQty('0.4'));
    expect(venue.snapshot().orders.map(o => o.state)).toEqual(['partially_filled', 'cancel_pending']);
    at(10_100);
    expect(() => venue.fill(buy.clientId, 'too-late', parseQty('0.1'))).toThrow(/venue timeout/);
    expect(venue.snapshot().orders.map(o => o.state)).toEqual(['cancelled', 'cancelled']);
    expect(manager.view().orders.map(o => o.state)).toEqual(['acknowledged', 'cancel_pending']);
    expect(manager.view().stopped).toBeNull();
    const recovered = new OrderManager(open(), { takeover: true });
    const view = recovered.reconcile(quote(1200));
    expect(view.stopped).toBe('venue timeout');
    expect(view.orders.map(o => o.state)).toEqual(['cancelled', 'cancelled']);
    expect(view.inventory).toBe(parseQty('0.4'));
    expect(view.fees).toBe(parseMoney('0.04'));
    expect(view.cash).toBe(parseMoney('959.96'));
    expect(recovered.reconcile(quote(1201)).fills).toHaveLength(1);
    expect(() => recovered.heartbeat(quote(1202))).toThrow(/venue timeout/);
    expect(() => recovered.submit(sell, quote(1203))).toThrow(/venue timeout/);
  });

  it('does not revive a dead timer or overwrite an earlier operator stop', () => {
    const { manager, host, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    host.connected = false;
    expect(() => manager.stop()).toThrow(/disconnected/);
    at(10_100);
    expect(venue.tick()?.trigger).toBe('venue timeout');
    expect(venue.snapshot().orders[0]?.state).toBe('cancelled');
    host.connected = true;
    expect(manager.reconcile(quote(1100)).stopped).toBe('operator stop');
  });

  it('reports venue expiry while the local watchdog still considers the quote fresh', () => {
    const { root, manager, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    at(10_100);
    const dir = join(root, 'account-paper');
    const revision = readdirSync(dir).length;
    expect(supervise(venue, { kind: 'check', now: 1100 })).toEqual({
      stopped: 'venue timeout', connected: true, openOrders: 0, pendingCancels: 0,
    });
    const frame = readFileSync(join(dir, (revision + 1) + '.frame'), 'utf8');
    expect(JSON.parse(frame.slice(65)).event).toBe('venue:timeout');
    expect(manager.reconcile(quote(1100)).orders[0]?.state).toBe('cancelled');
  });

  it('does not renew on a stale book and never enables an unconfigured timer', () => {
    const { manager, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    at(10_050);
    expect(() => manager.heartbeat({ ...quote(1001), now: 1502 })).toThrow(/stale quote/);
    expect(venue.tick()?.expiresAt).toBe(10_100);
    expect(venue.snapshot().orders[0]?.state).toBe('cancel_pending');
    at(10_100);
    expect(venue.snapshot().orders[0]?.state).toBe('cancelled');
    const legacy = running();
    expect(() => legacy.manager.heartbeat(quote())).toThrow(/timer disabled/);
    expect(legacy.exchange.tick()).toBeUndefined();
  });

  it('ignores a superseded writer and requires the replacement to arm under its own token', () => {
    const { manager, open, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    const replacement = new OrderManager(open(), { takeover: true });
    at(10_050);
    expect(() => manager.heartbeat(quote(1050))).toThrow(/stale account writer/);
    replacement.reconcile(quote(1050));
    expect(() => replacement.submit(second, quote(1050))).toThrow(/heartbeat/);
    expect(venue.tick()?.expiresAt).toBe(10_100);
    expect(replacement.heartbeat(quote(1051))).toBe(10_150);
    expect(replacement.submit(second, quote(1051)).state).toBe('acknowledged');
  });

  it('rechecks the deadline at dispatch after a durable intent', () => {
    const { host, venue, at } = protectedAccount();
    const manager = new OrderManager(host, { takeover: true, afterCommit(stage) {
      if (stage === 'intent') at(10_100);
    } });
    manager.heartbeat(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/venue timeout/);
    expect(venue.snapshot().orders).toHaveLength(0);
    expect(manager.reconcile(quote(1100)).orders[0]?.state).toBe('rejected');
    expect(manager.view().stopped).toBe('venue timeout');
  });

  it('preserves a fill between reconciliation and renewal and refuses to extend until reconciled', () => {
    const { manager, host, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    at(10_050);
    const renew = host.heartbeat.bind(host);
    vi.spyOn(host, 'heartbeat').mockImplementationOnce(writer => {
      venue.fill(buy.clientId, 'new', parseQty('0.4'));
      return renew(writer);
    });
    expect(() => manager.heartbeat(quote(1050))).toThrow(/reconcile new fills/);
    expect(venue.tick()?.expiresAt).toBe(10_100);
    expect(() => manager.submit(second, quote(1050))).toThrow(/reconcile/);
    expect(manager.heartbeat(quote(1051))).toBe(10_150);
    expect(manager.view().inventory).toBe(parseQty('0.4'));
  });

  it('rereads the winning renewal instead of committing an out-of-date timeout', () => {
    const { root, manager, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    at(10_099);
    const clock = vi.fn(() => 10_101).mockImplementationOnce(() => {
      manager.heartbeat(quote(1099));
      return 10_100;
    });
    const driver = SimulatedExchange.open(root, 'paper', clock);
    expect(driver.tick()).toEqual({ expiresAt: 10_199, trigger: null });
    expect(clock).toHaveBeenCalledTimes(2);
    expect(venue.snapshot().orders[0]?.state).toBe('acknowledged');
  });

  it.each([9999, NaN, Infinity])('fails closed on invalid venue time %s', now => {
    const { manager, venue, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    at(now);
    expect(venue.tick()?.trigger).toBe('venue clock fault');
    at(10_010);
    expect(venue.snapshot().orders[0]?.state).toBe('cancelled');
    expect(manager.reconcile(quote(1010)).stopped).toBe('venue clock fault');
  });

  it('keeps terminal orders and inventory intact and refuses a forged execution on recovery', () => {
    const { manager, venue, host, at } = protectedAccount();
    manager.heartbeat(quote());
    manager.submit(buy, quote());
    venue.fill(buy.clientId, 'real', buy.qty);
    at(10_100);
    const snapshot = venue.snapshot();
    expect(snapshot.orders[0]?.state).toBe('filled');
    snapshot.fills[0]!.executionId = 'invented';
    vi.spyOn(host, 'snapshot').mockReturnValueOnce(snapshot);
    expect(() => manager.reconcile(quote(1100))).toThrow(/execution/);
    expect(manager.view().fills).toEqual([]);
    expect(manager.reconcile(quote(1101))).toMatchObject({ stopped: 'venue timeout', inventory: buy.qty });
    expect(manager.view().fills[0]?.executionId).toBe('real');
  });

  it('cancels a lost acknowledgement with both host processes absent, before recovery', () => {
    const { root, exchange } = setup({ cancelAfterMs: 1500 });
    const host = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { parseQty } from './src/core/money.ts';
      import { OrderManager } from './src/orders/manager.ts';
      import { SimulatedExchange } from './src/orders/simulator.ts';
      const exchange = SimulatedExchange.open(process.argv[1], 'paper');
      const manager = new OrderManager(exchange, { afterCommit(stage) {
        if (stage === 'dispatched') process.exit(73);
      } });
      const book = { now: 1000, observedAt: 1000, venueTime: 1000, bestBid: 100000000n, bestAsk: 101000000n };
      manager.heartbeat(book);
      manager.submit({ clientId: 'decision-1', side: 'buy', price: 100000000n, qty: parseQty('1') }, book);
    `, root], { encoding: 'utf8', timeout: 10000 });
    expect(host.status, host.stderr).toBe(73);
    const before = exchange.journal.read();
    expect(before.venue.orders[0]?.state).toBe('acknowledged');
    expect(before.manager.orders[0]?.state).toBe('pending');
    const server = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/order-venue.ts', root, 'paper'],
      { encoding: 'utf8', timeout: 20000 });
    expect(server.status, JSON.stringify({
      error: server.error?.message, stderr: server.stderr, stdout: server.stdout,
      elapsed: Date.now() - before.venue.cancelTimer!.renewedAt,
      trigger: exchange.journal.read().venue.cancelTimer?.trigger,
    })).toBe(0);
    expect(JSON.parse(server.stdout)).toEqual({ expiresAt: before.venue.cancelTimer!.expiresAt, trigger: 'venue timeout' });
    // Inspect raw persisted state without a snapshot or manager call that could drive expiry.
    const after = exchange.journal.read();
    expect(after.venue.orders[0]?.state).toBe('cancelled');
    expect(after.manager).toEqual(before.manager);
    expect(after.writer).toBe(before.writer);
    const restart = new OrderManager(exchange, { takeover: true });
    const view = restart.reconcile(quote(3000));
    expect(view.orders[0]?.state).toBe('cancelled');
    expect(view.stopped).toBe('venue timeout');
    expect(() => restart.submit(second, quote(3001))).toThrow(/venue timeout/);
  }, 40_000);
});

describe('independent account supervision', () => {
  it('waits for startup but latches on an older journal with exposure and no quote timestamp', () => {
    const { exchange } = setup();
    expect(supervise(exchange, { kind: 'check', now: 1000 }).stopped).toBeNull();
    const manager = new OrderManager(exchange);
    manager.reconcile(quote());
    manager.submit(buy, quote());
    exchange.journal.update('legacy', state => { delete state.manager.lastQuoteAt; });
    expect(supervise(exchange, { kind: 'check', now: 1001 })).toMatchObject({
      stopped: 'watchdog: missing quote', pendingCancels: 1,
    });
  });

  it('rechecks the latest quote when the manager wins the journal revision', () => {
    const { root, manager, exchange } = running();
    manager.submit(buy, quote());
    const control = SimulatedExchange.open(root, 'paper');
    const now = vi.fn(() => 1510).mockImplementationOnce(() => {
      // A new reconciliation commits between the supervisor read and its write.
      manager.reconcile(quote(1509));
      return 1501;
    });
    expect(supervise(control, { kind: 'check', now }).stopped).toBeNull();
    expect(now).toHaveBeenCalledTimes(2);
    expect(manager.view().lastQuoteAt).toBe(1509);
    expect(exchange.snapshot().orders[0]?.state).toBe('acknowledged');
  });

  it('does not resurrect an order filled while a watchdog stop is being published', () => {
    const { root, manager, exchange } = running();
    manager.submit(buy, quote());
    const control = SimulatedExchange.open(root, 'paper');
    const now = vi.fn(() => 1502).mockImplementationOnce(() => {
      exchange.fill(buy.clientId, 'final', buy.qty);
      return 1501;
    });
    expect(supervise(control, { kind: 'check', now })).toMatchObject({
      stopped: 'watchdog: stale quote', openOrders: 0, pendingCancels: 0,
    });
    expect(manager.reconcile(quote(1503)).inventory).toBe(buy.qty);
    expect(exchange.snapshot().orders[0]?.state).toBe('filled');
  });

  it('refuses a regressing observation and preserves the last valid feed time', () => {
    const { manager } = running();
    expect(() => manager.submit(buy, { ...quote(999), now: 1001 })).toThrow(/clock/);
    expect(manager.view().lastQuoteAt).toBe(1000);
  });

  it('preserves an earlier loss stop when the operator intervenes', () => {
    const { manager, exchange } = running({ maxLoss: parseMoney('1') });
    manager.submit(buy, quote());
    exchange.fill(buy.clientId, 'loss', buy.qty);
    expect(manager.reconcile(quote(1001, '98')).stopped).toBe('daily loss limit');
    expect(supervise(exchange, { kind: 'stop' }).stopped).toBe('daily loss limit');
  });

  it('watches a stalled account from a separate process without the order writer', () => {
    const { root, manager, exchange } = running();
    manager.submit(buy, quote());
    manager.close();
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/order-supervisor.ts', 'watch', root, 'paper'],
      { encoding: 'utf8', timeout: 10000 });
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ stopped: 'watchdog: stale quote', pendingCancels: 1 });
    expect(exchange.journal.read().writer).toBeNull();
    expect(exchange.snapshot().orders[0]?.state).toBe('cancel_pending');
  });

  it('uses the observation time even when the writer keeps reconciling the same quote', () => {
    const { root, manager, exchange } = running();
    manager.submit(buy, quote());
    const control = SimulatedExchange.open(root, 'paper');
    manager.reconcile({ ...quote(), now: 1499 });
    const revisions = () => readdirSync(join(root, 'account-paper')).length;
    const before = revisions();
    expect(supervise(control, { kind: 'check', now: 1500 }).stopped).toBeNull();
    expect(revisions()).toBe(before);
    expect(supervise(control, { kind: 'check', now: 1501 })).toMatchObject({
      stopped: 'watchdog: stale quote', pendingCancels: 1, openOrders: 1,
    });
    expect(supervise(control, { kind: 'stop' }).stopped).toBe('watchdog: stale quote');
    expect(revisions()).toBe(before + 1);
    expect(exchange.snapshot().orders[0]?.state).toBe('cancel_pending');
    expect(() => manager.submit(second, quote(1502))).toThrow(/stale quote/);
  });

  it('stops from another process during a writer disconnect and accounts for a late fill', () => {
    const { root, manager, exchange } = running();
    manager.submit(buy, quote());
    manager.submit(second, quote());
    exchange.fill(buy.clientId, 'first', parseQty('0.4'));
    exchange.connected = false;
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/order-supervisor.ts', 'stop', root, 'paper'],
      { encoding: 'utf8', timeout: 10000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ stopped: 'operator stop', pendingCancels: 2, openOrders: 2 });
    const control = SimulatedExchange.open(root, 'paper');
    expect(control.snapshot().orders.map(o => o.state)).toEqual(['cancel_pending', 'cancel_pending']);
    control.fill(buy.clientId, 'late', parseQty('0.1'));
    control.confirmCancel(buy.clientId);
    control.confirmCancel(second.clientId);
    const resumed = new OrderManager(control, { takeover: true });
    const view = resumed.reconcile(quote(1001));
    expect(view.stopped).toBe('operator stop');
    expect(view.inventory).toBe(parseQty('0.5'));
    expect(view.fills.map(f => f.executionId)).toEqual(['first', 'late']);
    expect(() => resumed.submit(second, quote(1002))).toThrow(/operator stop/);
  });

  it('blocks dispatch if a stop lands after the intent without replacing the writer', () => {
    const { root, exchange } = setup();
    const control = SimulatedExchange.open(root, 'paper');
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'intent') supervise(control, { kind: 'stop' });
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/dispatchable|operator stop/);
    expect(exchange.snapshot().orders).toHaveLength(0);
    expect(manager.reconcile(quote()).orders[0]?.state).toBe('rejected');
    expect(manager.view().stopped).toBe('operator stop');
  });

  it('latches locally through a control disconnect and redelivers without a quote or manager', () => {
    const { manager, exchange } = running();
    manager.submit(buy, quote());
    exchange.connected = false;
    expect(supervise(exchange, { kind: 'stop' })).toMatchObject({
      stopped: 'operator stop', connected: false, pendingCancels: null, openOrders: null,
    });
    manager.close();
    exchange.connected = true;
    expect(exchange.snapshot().orders[0]?.state).toBe('acknowledged');
    expect(supervise(exchange, { kind: 'check', now: 1001 }).pendingCancels).toBe(1);
    exchange.fill(buy.clientId, 'race', buy.qty);
    expect(supervise(exchange, { kind: 'stop' })).toMatchObject({ pendingCancels: 0, openOrders: 0 });
    expect(exchange.snapshot().orders[0]?.state).toBe('filled');
  });

  it('cancels on a backwards clock and handles unacknowledged venue orders', () => {
    const { exchange } = setup();
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'dispatched') throw new Error('lost acknowledgement');
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/lost acknowledgement/);
    expect(supervise(exchange, { kind: 'check', now: 999 })).toMatchObject({
      stopped: 'watchdog: invalid clock', pendingCancels: 1,
    });
  });
});

describe('crash recovery', () => {
  it.each(['intent', 'dispatched'])('recovers after process exit at %s without resubmitting', (stage) => {
    const { root } = setup();
    const crash = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { parseQty } from './src/core/money.ts';
      import { OrderManager } from './src/orders/manager.ts';
      import { SimulatedExchange } from './src/orders/simulator.ts';
      const venue = SimulatedExchange.open(process.argv[1], 'paper');
      const manager = new OrderManager(venue, { afterCommit(stage) {
        if (stage === process.argv[2]) process.exit(73);
      } });
      const book = { now: 1000, observedAt: 1000, venueTime: 1000, bestBid: 100000000n, bestAsk: 101000000n };
      manager.reconcile(book);
      manager.submit({ clientId: 'decision-1', side: 'buy', price: 100000000n, qty: parseQty('1') }, book);
    `, root, stage], { encoding: 'utf8', timeout: 10000 });
    expect(crash.status, crash.stderr).toBe(73);

    const venue = SimulatedExchange.open(root, 'paper');
    const count = stage === 'intent' ? 0 : 1;
    const outcome = stage === 'intent' ? 'rejected' : 'acknowledged';
    expect(venue.snapshot().orders).toHaveLength(count);
    const restarted = new OrderManager(venue, { takeover: true });
    expect(restarted.view().orders[0]?.state).toBe('pending');
    expect(() => restarted.submit(buy, quote())).toThrow(/reconcile/);
    const dispatch = vi.spyOn(venue, 'dispatch');
    expect(restarted.reconcile(quote()).orders[0]?.state).toBe(outcome);
    expect(restarted.submit(buy, quote()).state).toBe(outcome);
    expect(dispatch).not.toHaveBeenCalled();
    expect(venue.snapshot().orders).toHaveLength(count);
    expect(() => restarted.submit({ ...buy, price: parsePrice('99') }, quote())).toThrow(/clientId/);
  });
});

describe('single writer and durable boundaries', () => {
  it('blocks dispatch if a fill consumes the loss budget after the intent was saved', () => {
    const { exchange } = setup();
    let inject = false;
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (inject && stage === 'intent') exchange.fill(buy.clientId, 'late-fill', buy.qty);
    } });
    manager.reconcile(quote());
    manager.submit(buy, quote());
    inject = true;
    const lower = quote(1001, '70');
    expect(() => manager.submit({ ...second, price: lower.bestBid }, lower)).toThrow(/reconcile new fills/);
    expect(exchange.snapshot().orders.map(o => o.clientId)).toEqual([buy.clientId]);
    const recovered = manager.reconcile(lower);
    expect(recovered.stopped).toBe('daily loss limit');
    expect(recovered.fills).toHaveLength(1);
    expect(recovered.orders[1]?.state).toBe('rejected');
  });

  it('blocks a second writer during disconnect and fences the old one after explicit takeover', () => {
    const { root, manager, exchange } = running();
    exchange.connected = false;
    const other = SimulatedExchange.open(root, 'paper');
    expect(() => new OrderManager(other)).toThrow(/already has a writer/);
    const replacement = new OrderManager(other, { takeover: true });
    exchange.connected = true;
    expect(() => manager.submit(buy, quote())).toThrow(/stale account writer/);
    expect(() => manager.close()).toThrow(/stale account writer/);
    replacement.reconcile(quote());
    replacement.submit(second, quote());
    expect(other.snapshot().orders.map((o) => o.clientId)).toEqual([second.clientId]);
  });

  it('fences even a writer paused between the durable intent and dispatch', () => {
    const { root, exchange } = setup();
    const other = SimulatedExchange.open(root, 'paper');
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'intent') new OrderManager(other, { takeover: true }).reconcile(quote());
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/stale account writer/);
    expect(exchange.snapshot().orders).toEqual([]);
  });

  it('never dispatches after an intent write error', () => {
    const { exchange, manager } = running();
    const dispatch = vi.spyOn(exchange, 'dispatch');
    vi.spyOn(exchange.journal, 'asWriter').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => manager.submit(buy, quote())).toThrow(/disk full/);
    expect(dispatch).not.toHaveBeenCalled();
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    expect(manager.view().orders).toEqual([]);
  });

  it('preserves the accepted order if persisting its acknowledgement fails', () => {
    const { exchange } = setup();
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'dispatched') vi.spyOn(exchange.journal, 'asWriter').mockImplementationOnce(() => { throw new Error('disk full'); });
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/disk full/);
    expect(manager.view().orders[0]?.state).toBe('unknown');
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    const recovered = new OrderManager(exchange, { takeover: true });
    expect(recovered.reconcile(quote()).orders[0]?.state).toBe('acknowledged');
    expect(exchange.snapshot().orders).toHaveLength(1);
  });

  it('refuses a correctly checksummed journal in different quantity units', () => {
    const { root } = setup();
    const path = join(root, 'account-paper', '1.frame');
    const frame = JSON.parse(readFileSync(path, 'utf8').split('\n')[1]!);
    expect(frame.qtyScale).toBe(String(QTY_SCALE));
    const body = JSON.stringify({ ...frame, qtyScale: String(QTY_SCALE * 100n) });
    writeFileSync(path, sha256Hex(body) + '\n' + body);
    expect(() => SimulatedExchange.open(root, 'paper')).toThrow(/quantity scale/);
  });

  it('refuses a torn latest revision instead of rolling back to a stale account', () => {
    const { root, exchange, manager } = running();
    const dir = join(root, 'account-paper');
    const count = readdirSync(dir).length;
    writeFileSync(join(dir, count + '.frame'), 'truncated');
    expect(() => manager.submit(buy, quote())).toThrow(/corrupt/);
    expect(() => new OrderManager(exchange, { takeover: true })).toThrow(/corrupt/);
    expect(() => SimulatedExchange.open(root, 'paper')).toThrow(/corrupt/);
  });

  it('keeps independent accounts separate and refuses accidental reinitialization', () => {
    const { root, manager } = running();
    const other = SimulatedExchange.create(root, 'other', 10n, limits);
    manager.submit(buy, quote());
    expect(other.snapshot().orders).toEqual([]);
    expect(() => SimulatedExchange.create(root, 'paper', 1n, limits)).toThrow(/EEXIST/);
    expect(() => SimulatedExchange.open(root, '../other')).toThrow(/identifier/);
  });
});

describe('execution reconciliation', () => {
  it('blocks on a lost acknowledgement and accounts for a fill that happened while offline', () => {
    const { exchange } = setup();
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'dispatched') exchange.connected = false;
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/disconnected/);
    expect(manager.view().orders[0]?.state).toBe('unknown');
    exchange.fill(buy.clientId, 'exec-1', buy.qty);
    expect(() => manager.reconcile(quote())).toThrow(/disconnected/);
    exchange.connected = true;
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    const view = manager.reconcile(quote());
    expect(view.orders[0]?.state).toBe('filled');
    expect(view.inventory).toBe(parseQty('1'));
    expect(view.cash).toBe(parseMoney('899.90'));
    expect(view.fees).toBe(parseMoney('0.1'));
    expect(manager.submit(buy, quote()).state).toBe('filled');
    expect(exchange.snapshot().orders).toHaveLength(1);
  });

  it('deduplicates delayed fills on both sides and keeps cancel-pending exposure until confirmed', () => {
    const { manager, exchange } = running({ maxPosition: buy.qty });
    manager.submit(buy, quote());
    exchange.fill(buy.clientId, 'part', parseQty('0.3'));
    exchange.fill(buy.clientId, 'part', parseQty('0.3'));
    expect(manager.reconcile(quote()).orders[0]?.state).toBe('partially_filled');
    manager.cancel(buy.clientId);
    exchange.fill(buy.clientId, 'late', parseQty('0.2'));
    const delayed = exchange.snapshot();
    delayed.fills.reverse();
    delayed.fills.push(delayed.fills[0]!);
    vi.spyOn(exchange, 'snapshot').mockReturnValueOnce(delayed);
    const view = manager.reconcile(quote());
    expect(view.fills).toHaveLength(2);
    expect(view.orders[0]).toMatchObject({ state: 'cancel_pending', filledQty: parseQty('0.5') });
    expect(view.fees).toBe(parseMoney('0.05'));
    expect(() => manager.submit({ ...second, qty: parseQty('0.5') }, quote())).toThrow(/position_limit/);
    exchange.confirmCancel(buy.clientId);
    const resumed = new OrderManager(exchange, { takeover: true });
    expect(resumed.reconcile(quote()).orders[0]?.state).toBe('cancelled');
    expect(resumed.view().inventory).toBe(parseQty('0.5'));
    expect(resumed.submit({ ...second, qty: parseQty('0.5') }, quote()).state).toBe('acknowledged');
  });

  it('can fill in full while a cancel is pending and then sell only held inventory', () => {
    const { manager, exchange } = running();
    manager.submit(buy, quote());
    manager.cancel(buy.clientId);
    exchange.fill(buy.clientId, 'b', buy.qty);
    expect(manager.reconcile(quote()).orders[0]?.state).toBe('filled');
    expect(() => exchange.confirmCancel(buy.clientId)).toThrow(/no pending/);
    manager.submit(sell, quote());
    expect(() => manager.submit({ ...sell, clientId: 'sell2' }, quote())).toThrow(/inventory/);
    exchange.fill(sell.clientId, 's', sell.qty);
    expect(manager.reconcile(quote())).toMatchObject({ cash: parseMoney('1000.799'), inventory: 0n, fees: parseMoney('0.201') });
  });

  it('never retries a rejected decision or books a conflicting or excessive fill', () => {
    const { manager, exchange } = running();
    exchange.rejectNext = true;
    expect(manager.submit(buy, quote()).state).toBe('rejected');
    expect(manager.submit(buy, quote()).state).toBe('rejected');
    manager.submit(second, quote());
    expect(() => exchange.fill(second.clientId, 'e', 2n * buy.qty)).toThrow(/quantity/);
    exchange.fill(second.clientId, 'e', buy.qty);
    expect(() => exchange.fill(second.clientId, 'e', buy.qty / 2n)).toThrow(/conflicting/);
    expect(manager.reconcile(quote()).fills).toHaveLength(1);
  });

  it.each(['cash', 'inventory', 'fees', 'order', 'execution', 'duplicate', 'unrecognized'])('blocks on inconsistent %s', (fault) => {
    const { manager, exchange } = running();
    manager.submit(buy, quote());
    exchange.fill(buy.clientId, 'part', parseQty('0.2'));
    const good = manager.reconcile(quote());
    const snapshot = exchange.snapshot();
    if (fault === 'cash' || fault === 'inventory' || fault === 'fees') snapshot[fault]++;
    if (fault === 'order') snapshot.orders.length = 0;
    if (fault === 'execution') snapshot.fills.length = 0;
    if (fault === 'duplicate') snapshot.fills.push({ ...snapshot.fills[0]!, fee: 1n });
    if (fault === 'unrecognized') snapshot.orders.push({ ...snapshot.orders[0]!, clientId: 'unknown' });
    vi.spyOn(exchange, 'snapshot').mockReturnValueOnce(snapshot);
    expect(() => manager.submit(second, quote())).toThrow(/balance|order|execution/);
    expect(manager.view()).toEqual(good);
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    expect(exchange.snapshot().orders).toHaveLength(1);
  });
});

describe('offline spot risk limits', () => {
  it.each(Object.keys(limits) as Array<keyof Limits>)('fails closed when %s is missing', (key) => {
    const invalid: Partial<Limits> = { ...limits };
    delete invalid[key];
    const root = mkdtempSync(join(tmpdir(), 'ml-disabled-'));
    roots.push(root);
    expect(() => SimulatedExchange.create(root, 'paper', parseMoney('1000'), invalid as Limits)).toThrow(key);
  });

  it.each([
    ['inventory', { ...buy, qty: parseQty('2') }, { maxPosition: parseQty('1.9') }, /position_limit/],
    ['order quantity', { ...buy, qty: parseQty('2.1') }, {}, /order_size_limit/],
    ['order value', buy, { maxOrderValue: parseMoney('99') }, /order value/],
    ['ask crossing', { ...buy, price: parsePrice('101') }, {}, /crosses book/],
    ['low price', { ...buy, price: parsePrice('49') }, {}, /price limits/],
    ['high price', { ...sell, price: parsePrice('151') }, {}, /price limits/],
    ['tick', { ...buy, price: parsePrice('100.001') }, {}, /invalid_price/],
    ['lot', { ...buy, qty: parseQty('0.01') }, {}, /invalid_qty/],
    ['short', sell, {}, /insufficient inventory/],
  ] as const)('refuses %s before dispatch', (_what, order, config, reason) => {
    const { manager, exchange } = running(config);
    expect(() => manager.submit(order, quote())).toThrow(reason);
    expect(exchange.snapshot().orders).toEqual([]);
    expect(manager.view().orders).toEqual([]);
  });

  it('reserves fees and pending cash across restarts until a cancellation is effective', () => {
    const { exchange, manager } = running({}, '200.19');
    manager.submit(buy, quote());
    manager.cancel(buy.clientId);
    manager.close();
    const resumed = new OrderManager(exchange);
    resumed.reconcile(quote());
    expect(() => resumed.submit(second, quote())).toThrow(/cash/);
    exchange.confirmCancel(buy.clientId);
    expect(resumed.submit(second, quote()).state).toBe('acknowledged');
  });

  it('holds open-order slots while cancelling and preserves rate limits over restart', () => {
    const { manager, exchange } = running({ maxOpenOrders: 1, maxOrdersPerMinute: 1 });
    manager.submit(buy, quote());
    manager.cancel(buy.clientId);
    expect(() => manager.submit(second, quote())).toThrow(/open order/);
    exchange.confirmCancel(buy.clientId);
    const restarted = new OrderManager(exchange, { takeover: true });
    restarted.reconcile(quote(60_999));
    expect(() => restarted.submit(second, quote(60_999))).toThrow(/rate/);
    expect(restarted.submit(second, quote(61_000)).state).toBe('acknowledged');
  });

  it('latches a daily loss, requests cancellation and remains stopped after UTC rollover and restart', () => {
    const { manager, exchange } = running({ maxLoss: parseMoney('0.10') });
    manager.submit(buy, quote());
    manager.submit(second, quote());
    exchange.fill(buy.clientId, 'e1', buy.qty);
    const stopped = manager.reconcile(quote());
    expect(stopped.stopped).toBe('daily loss limit');
    expect(exchange.snapshot().orders[1]?.state).toBe('cancel_pending');
    const resumed = new OrderManager(exchange, { takeover: true });
    expect(resumed.reconcile(quote(86_400_000, '110')).stopped).toBe('daily loss limit');
    expect(() => resumed.submit(sell, quote(86_400_000, '110'))).toThrow(/daily loss/);
    expect(exchange.snapshot().orders).toHaveLength(2);
  });

  it('retains the high water mark and measures drawdown independently of daily loss', () => {
    const { manager, exchange } = running({ maxDrawdown: parseMoney('10') });
    manager.submit(buy, quote());
    exchange.fill(buy.clientId, 'e1', buy.qty);
    expect(manager.reconcile(quote(1001, '120')).peakEquity).toBe(parseMoney('1019.9'));
    const resumed = new OrderManager(exchange, { takeover: true });
    expect(resumed.reconcile(quote(1002, '110')).stopped).toBe('drawdown limit');
  });

  it('updates the daily baseline once at the UTC boundary and carries it through restart', () => {
    const { manager, exchange } = running({ maxLoss: parseMoney('3') });
    manager.submit(buy, quote());
    exchange.fill(buy.clientId, 'e1', buy.qty);
    manager.reconcile(quote(86_399_999, '110'));
    const nextDay = manager.reconcile(quote(86_400_000, '108'));
    expect(nextDay.dayStartEquity).toBe(parseMoney('1009.9'));
    expect(nextDay.stopped).toBeNull();
    const resumed = new OrderManager(exchange, { takeover: true });
    expect(resumed.reconcile(quote(86_400_001, '107')).stopped).toBe('daily loss limit');
  });

  it('persists an operator stop even if the cancellation cannot reach the venue', () => {
    const { manager, exchange } = running();
    manager.submit(buy, quote());
    exchange.connected = false;
    expect(() => manager.stop()).toThrow(/disconnected/);
    expect(manager.view().stopped).toBe('operator stop');
    exchange.connected = true;
    const resumed = new OrderManager(exchange, { takeover: true });
    const stopped = resumed.reconcile(quote());
    expect(stopped.stopped).toBe('operator stop');
    expect(exchange.snapshot().orders[0]?.state).toBe('cancel_pending');
    expect(() => resumed.submit(second, quote())).toThrow(/operator stop/);
  });

  it.each([
    ['stale feed', { ...quote(), now: 1501 }, /stale/],
    ['future observation', { ...quote(), observedAt: 1001 }, /clock/],
    ['clock drift', { ...quote(), venueTime: 949 }, /clock/],
    ['time reversal', quote(999), /clock/],
    ['crossed book', { ...quote(), bestAsk: parsePrice('99') }, /book/],
  ] as const)('blocks on %s and requires reconciliation', (_name, bad, reason) => {
    const { manager, exchange } = running();
    manager.submit(buy, quote());
    expect(() => manager.submit(second, bad)).toThrow(reason);
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    expect(exchange.snapshot().orders).toHaveLength(1);
    expect(exchange.snapshot().orders[0]?.state).toBe('cancel_pending');
  });
});

describe('faults during handoff and shutdown', () => {
  it('recovers an undelivered cancellation after a disconnect and partial fill', () => {
    const { root, manager, exchange } = running({ maxOpenOrders: 1 });
    manager.submit(buy, quote());
    exchange.connected = false;
    expect(() => manager.cancel(buy.clientId)).toThrow(/disconnected/);
    expect(manager.view().orders[0]?.state).toBe('cancel_pending');
    exchange.fill(buy.clientId, 'late', parseQty('0.3'));

    const venue = SimulatedExchange.open(root, 'paper');
    const resumed = new OrderManager(venue, { takeover: true });
    const request = vi.spyOn(venue, 'requestCancel');
    const view = resumed.reconcile(quote());
    expect(view.orders[0]).toMatchObject({ state: 'cancel_pending', filledQty: parseQty('0.3') });
    expect(venue.snapshot().orders[0]?.state).toBe('cancel_pending');
    expect(() => resumed.submit(second, quote())).toThrow(/open order/);
    expect(request).toHaveBeenCalledTimes(1);
    venue.confirmCancel(buy.clientId);
    expect(resumed.reconcile(quote()).inventory).toBe(parseQty('0.3'));
    expect(resumed.submit(second, quote()).state).toBe('acknowledged');
  });

  it.each(['rejected', 'cancelled'] as const)('keeps exposure if a snapshot falsely reports an open order as %s', (state) => {
    const { manager, exchange } = running({ maxOpenOrders: 1 });
    manager.submit(buy, quote());
    const snapshot = exchange.snapshot();
    snapshot.orders[0]!.state = state;
    vi.spyOn(exchange, 'snapshot').mockReturnValueOnce(snapshot);
    expect(() => manager.submit(second, quote())).toThrow(/order mismatch/);
    expect(manager.view().orders[0]?.state).toBe('acknowledged');
    expect(exchange.snapshot().orders).toHaveLength(1);
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
  });

  it('cannot publish a stale revision if ownership changes during a snapshot read', () => {
    const { root, manager, exchange } = running();
    const snapshot = exchange.snapshot();
    const other = SimulatedExchange.open(root, 'paper');
    vi.spyOn(exchange, 'snapshot').mockImplementationOnce(() => {
      new OrderManager(other, { takeover: true });
      return snapshot;
    });
    expect(() => manager.submit(buy, quote())).toThrow(/EEXIST|stale account writer/);
    expect(() => manager.reconcile(quote())).toThrow(/stale account writer/);
    expect(other.snapshot().orders).toEqual([]);
    expect(manager.view().orders).toEqual([]);
  });

  it('resolves a lost acknowledgement before cancelling on an operator stop', () => {
    const { exchange } = setup();
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'dispatched') throw new Error('timeout');
    } });
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/timeout/);
    manager.stop();
    expect(manager.view().stopped).toBe('operator stop');
    expect(exchange.snapshot().orders[0]?.state).toBe('cancel_pending');
  });

  it('never forgets an unknown order when a snapshot omits an accepted submission', () => {
    const { exchange } = setup();
    const manager = new OrderManager(exchange, { afterCommit(stage) {
      if (stage === 'dispatched') throw new Error('timeout');
    } });
    const empty = exchange.snapshot();
    manager.reconcile(quote());
    expect(() => manager.submit(buy, quote())).toThrow(/timeout/);
    vi.spyOn(exchange, 'snapshot').mockReturnValueOnce(empty);
    expect(() => manager.reconcile(quote())).toThrow(/missing venue order/);
    expect(manager.view().orders[0]?.state).toBe('unknown');
    expect(() => manager.submit(second, quote())).toThrow(/reconcile/);
    expect(manager.reconcile(quote()).orders[0]?.state).toBe('acknowledged');
  });
});
