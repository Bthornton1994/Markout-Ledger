import { randomUUID } from 'node:crypto';
import type { NewOrder } from '../execution/paper.js';
import { isOpen, requireHeartbeat, sameIntent, type ManagedOrder, type ManagerView, type Quote, type Simulation } from './model.js';
import { reconcileAccount } from './reconcile.js';
import { checkIntent, markRisk, validateLimits } from './risk.js';
import type { SimulatedExchange } from './simulator.js';

interface Options {
  /** Explicit offline failover. Replaces the previous writer even if its client is disconnected. */
  takeover?: boolean;
  /** Fault injection at the two durable boundaries of a submission. */
  afterCommit?: (stage: 'intent' | 'dispatched') => void;
}

/** Synchronous order manager for the local simulator only. Never retries a submission. */
export class OrderManager {
  private readonly token = randomUUID();
  private ready = false;

  constructor(private readonly exchange: SimulatedExchange, private readonly options: Options = {}) {
    exchange.journal.update('writer:claim', (state) => {
      validateLimits(state.limits);
      if (state.writer !== null && !options.takeover) throw new Error('account already has a writer');
      state.writer = this.token;
    });
  }

  close(): void {
    this.ready = false;
    this.exchange.journal.asWriter(this.token, 'writer:release', (state) => { state.writer = null; });
  }

  /** Last committed local view. May lag the venue while disconnected. */
  view(): ManagerView {
    return this.exchange.journal.read().manager;
  }

  reconcile(book: Quote): ManagerView {
    return this.refresh(book);
  }

  /** Only a connected, reconciled writer with a fresh quote can extend protection. */
  heartbeat(book: Quote): number {
    const view = this.reconcile(book);
    if (view.stopped) throw new Error(view.stopped);
    if (!this.ready) throw new Error('reconcile before heartbeat');
    this.ready = false;
    const deadline = this.exchange.heartbeat(this.token);
    this.ready = true;
    return deadline;
  }

  private syncAccount(event: string, update?: (state: Simulation) => void): ManagerView {
    let undelivered: string[] = [];
    // Reading the venue may commit an expiry. Begin the local write afterwards
    // and compare the snapshot with the latest durable order and fill state.
    const snapshot = this.exchange.snapshot();
    const { manager } = this.exchange.journal.asWriter(this.token, event, (state) => {
      undelivered = reconcileAccount(state, snapshot);
      update?.(state);
    });
    // A crash can separate the saved cancel from delivery. Redeliver only when
    // the reconciled venue still has the order resting without a cancel request.
    for (const id of undelivered) this.exchange.requestCancel(this.token, id);
    return manager;
  }

  private refresh(book: Quote, intent?: NewOrder): ManagerView {
    this.ready = false;
    let refusal: unknown;
    let bookError: unknown;
    const manager = this.syncAccount(intent ? 'manager:submit' : 'manager:reconcile', (state) => {
      const view = state.manager;
      // A bad quote cannot price the account, but confirmed fills still count and
      // resting orders still need cancellation. Do both before reporting the fault.
      try {
        markRisk(view, state.limits, book);
      } catch (err) {
        bookError = err;
        return;
      }
      if (!intent || view.stopped) return;
      const prior = view.orders.find((o) => o.clientId === intent.clientId);
      if (prior) {
        if (!sameIntent(prior, intent)) refusal = new Error('clientId already used for another intent');
        return;
      }
      // A refused order must not discard a newly observed high water mark or fill.
      try {
        requireHeartbeat(state, this.token);
        checkIntent(intent, view, state.limits, book);
      } catch (err) {
        refusal = err;
        return;
      }
      const { clientId, side, price, qty } = intent;
      view.orders.push({ clientId, side, price, qty, state: 'pending', filledQty: 0n, submittedAt: book.now });
    });
    if (manager.stopped || bookError) {
      this.cancelOpen(manager);
      if (bookError) throw bookError;
      return this.view();
    }
    this.ready = !manager.orders.some((o) => o.state === 'pending' || o.state === 'unknown');
    if (refusal) throw refusal;
    return manager;
  }

  /** Supply the same clientId for the same decision, including after a restart. */
  submit(intent: NewOrder, book: Quote): ManagedOrder {
    if (!this.ready) throw new Error(this.view().stopped ?? 'reconcile before submitting');
    const view = this.refresh(book, intent);
    if (view.stopped) throw new Error(view.stopped);
    const id = intent.clientId;
    const order = view.orders.find((o) => o.clientId === id)!;
    if (order.state !== 'pending') return order;
    this.options.afterCommit?.('intent');
    try {
      this.exchange.dispatch(this.token, id);
      this.options.afterCommit?.('dispatched');
      return this.reconcile(book).orders.find((o) => o.clientId === id)!;
    } catch (err) {
      this.ready = false;
      this.exchange.journal.asWriter(this.token, 'manager:unknown', ({ manager }) => {
        const local = manager.orders.find((o) => o.clientId === id)!;
        if (local.state === 'pending') local.state = 'unknown';
      });
      throw err;
    }
  }

  /** Cancel remains available when quoting is stopped. Exposure remains until venue confirmation. */
  cancel(clientId: string): void {
    let send = false;
    this.exchange.journal.asWriter(this.token, 'manager:cancel', ({ manager }) => {
      const order = manager.orders.find((o) => o.clientId === clientId);
      if (!order) throw new Error('unknown order');
      if (!isOpen(order) || order.state === 'cancel_pending') return;
      if (order.state === 'pending' || order.state === 'unknown') throw new Error('reconcile before cancelling');
      order.state = 'cancel_pending';
      send = true;
    });
    if (send) {
      try {
        this.exchange.requestCancel(this.token, clientId);
      } catch (err) {
        this.ready = false;
        throw err;
      }
    }
  }

  stop(): void {
    this.ready = false;
    this.exchange.journal.asWriter(this.token, 'manager:stop', ({ manager }) => {
      manager.stopped ??= 'operator stop';
    });
    // Commit the latch even if the query fails. A timed-out order may be resting
    // on the venue, so resolve it before deciding which orders need cancelling.
    this.cancelOpen(this.syncAccount('manager:stop-reconcile'));
  }

  private cancelOpen(view: ManagerView): void {
    for (const order of view.orders) {
      if (order.state === 'acknowledged' || order.state === 'partially_filled') this.cancel(order.clientId);
    }
  }
}
