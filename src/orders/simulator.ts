import { feeOn, notional } from '../core/money.js';
import { Journal } from './journal.js';
import { checkId, isOpen, requireHeartbeat, type Account, type Limits, type Simulation, type VenueAccount, type VenueOrder } from './model.js';
import { validateLimits } from './risk.js';

/**
 * A persistent, single-pair test venue. The driver supplies fills and confirms ordinary cancels.
 * Disconnecting this client does not stop orders already resting on the simulated venue.
 */
export class SimulatedExchange {
  connected = true;
  rejectNext = false;

  private constructor(readonly journal: Journal, private readonly clock: () => number) {}

  static create(root: string, accountId: string, initialCash: bigint, limits: Limits, clock = Date.now): SimulatedExchange {
    validateLimits(limits);
    if (typeof initialCash !== 'bigint' || initialCash <= 0n) throw new RangeError('invalid initial cash');
    const journal = new Journal(root, accountId);
    const balances = { cash: initialCash, inventory: 0n, fees: 0n };
    journal.create({
      accountId, initialCash, limits, writer: null,
      manager: {
        ...balances, orders: [], fills: [], lastTime: 0, dayStartEquity: initialCash,
        peakEquity: initialCash, equity: initialCash, stopped: null,
      },
      venue: { ...balances, orders: [], fills: [] },
    });
    return new SimulatedExchange(journal, clock);
  }

  static open(root: string, accountId: string, clock = Date.now): SimulatedExchange {
    const journal = new Journal(root, accountId);
    validateLimits(journal.read().limits);
    return new SimulatedExchange(journal, clock);
  }

  /**
   * The venue decides ties before processing the incoming event. Commit a
   * timeout even when the event must fail. Only reconciliation updates the host.
   */
  private transact(event: string, act?: (state: Simulation, now: number) => void, auth?: { writer: string }): VenueAccount {
    const { venue } = this.journal.update(event, state => {
      const timer = state.venue.cancelTimer;
      if (timer?.trigger) return false;
      const now = this.clock();
      if (timer) {
        if (!Number.isSafeInteger(now) || now < timer.renewedAt) timer.trigger = 'venue clock fault';
        else if (now >= timer.expiresAt) timer.trigger = 'venue timeout';
        if (timer.trigger) {
          for (const order of state.venue.orders) {
            if (isOpen(order)) order.state = 'cancelled';
          }
          return { event: timer.trigger === 'venue timeout' ? 'venue:timeout' : 'venue:clock-fault' };
        }
      }
      if (!act) return false;
      if (auth && (!auth.writer || state.writer !== auth.writer)) throw new Error('stale account writer');
      act(state, now);
    });
    if (act && venue.cancelTimer?.trigger) throw new Error(venue.cancelTimer.trigger);
    return venue;
  }

  /** Venue-side clock, independent of the host connection. No writes on healthy polls. */
  tick() {
    for (let attempt = 1; ; attempt++) {
      try {
        const timer = this.transact('venue:tick').cancelTimer;
        return timer && { expiresAt: timer.expiresAt, trigger: timer.trigger };
      } catch (error) {
        // A renewal or execution won the revision. Only the clock poll is
        // retried, never a submission. Read the winning deadline again.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 8) throw error;
      }
    }
  }

  heartbeat(writer: string): number {
    if (!this.connected) throw new Error('venue disconnected');
    const venue = this.transact('venue:heartbeat', ({ limits, venue, manager }, now) => {
      const timeout = limits.cancelAfterMs;
      if (timeout === undefined) throw new Error('venue timer disabled');
      if (manager.stopped) throw new Error(manager.stopped);
      if (manager.fills.length !== venue.fills.length) throw new Error('reconcile new fills before heartbeat');
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + timeout)) {
        throw new Error('invalid venue deadline');
      }
      const observedAt = manager.lastQuoteAt;
      if (observedAt === undefined || observedAt <= (venue.cancelTimer?.observedAt ?? -1)) {
        throw new Error('heartbeat requires a new observation');
      }
      venue.cancelTimer = { armedBy: writer, observedAt, renewedAt: now, expiresAt: now + timeout, trigger: null };
    }, { writer });
    return venue.cancelTimer!.expiresAt;
  }

  /** Complete, authoritative history including terminal orders. An offline client cannot query it. */
  snapshot(): Account<VenueOrder> {
    if (!this.connected) throw new Error('venue disconnected');
    const { cash, inventory, fees, orders, fills } = this.transact('venue:snapshot');
    return { cash, inventory, fees, orders, fills };
  }

  dispatch(writer: string, clientId: string): void {
    if (!this.connected) throw new Error('venue disconnected');
    this.transact('venue:submit', state => {
      requireHeartbeat(state, writer);
      const { venue, manager } = state;
      const intent = manager.orders.find((o) => o.clientId === clientId);
      if (manager.stopped || intent?.state !== 'pending') throw new Error('no dispatchable intent');
      // A fill may have arrived after the intent passed risk checks. The venue
      // appends executions, so a count change requires fresh reconciliation.
      if (manager.fills.length !== venue.fills.length) throw new Error('reconcile new fills before dispatch');
      if (venue.orders.some((o) => o.clientId === clientId)) throw new Error('duplicate venue submission');
      const { price, qty, side } = intent;
      venue.orders.push({ clientId, price, qty, side, filledQty: 0n, state: this.rejectNext ? 'rejected' : 'acknowledged' });
    }, { writer });
    this.rejectNext = false;
  }

  requestCancel(writer: string, clientId: string): void {
    if (!this.connected) throw new Error('venue disconnected');
    this.transact('venue:cancel', ({ venue }) => {
      const order = venue.orders.find((o) => o.clientId === clientId);
      if (!order) throw new Error('unknown order');
      if (isOpen(order)) order.state = 'cancel_pending';
    }, { writer });
  }

  confirmCancel(clientId: string): void {
    this.transact('venue:cancelled', ({ venue }) => {
      const order = venue.orders.find((o) => o.clientId === clientId);
      if (order?.state !== 'cancel_pending') throw new Error('no pending cancel');
      order.state = 'cancelled';
    });
  }

  /** Fill at the resting price. Each execution ID is unique across this account. */
  fill(clientId: string, executionId: string, qty: bigint): void {
    checkId(executionId);
    this.transact('venue:fill', ({ venue, limits }) => {
      const previous = venue.fills.find((f) => f.executionId === executionId);
      if (previous) {
        if (previous.clientId !== clientId || previous.qty !== qty) throw new Error('conflicting execution');
        return;
      }
      const order = venue.orders.find((o) => o.clientId === clientId);
      if (!order || !isOpen(order)) throw new Error('order is not open');
      if (qty <= 0n || qty % limits.lotSize || order.filledQty + qty > order.qty) throw new RangeError('invalid fill quantity');
      const value = notional(order.price, qty);
      const fee = feeOn(value, limits.feeBps);
      const sign = order.side === 'buy' ? 1n : -1n;
      venue.cash -= sign * value + fee;
      venue.inventory += sign * qty;
      if (venue.cash < 0n || venue.inventory < 0n) throw new Error('simulated borrowing prohibited');
      venue.fees += fee;
      venue.fills.push({ executionId, clientId, price: order.price, qty, fee });
      order.filledQty += qty;
      if (order.filledQty === order.qty) order.state = 'filled';
      else if (order.state !== 'cancel_pending') order.state = 'partially_filled';
    });
  }
}
