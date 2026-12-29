import { feeOn, notional } from '../core/money.js';
import { Portfolio } from '../portfolio/accounting.js';
import { checkId, isOpen, sameIntent, type Account, type Fill, type Simulation, type VenueOrder } from './model.js';

function sameFill(a: Fill, b: Fill): boolean {
  return a.clientId === b.clientId && a.qty === b.qty && a.price === b.price && a.fee === b.fee;
}

/** Rebuild the view from complete execution history. Return undelivered cancels to send after commit. */
export function reconcileAccount(state: Simulation, snapshot: Account<VenueOrder>): string[] {
  const { manager, initialCash, limits } = state;
  const orders = new Map(snapshot.orders.map((o) => [o.clientId, o]));
  if (orders.size !== snapshot.orders.length) throw new Error('duplicate venue order');
  // The simulator can check its response against the same committed revision. A stale
  // or spurious terminal status must never free a slot or release reserved balances.
  const recorded = new Map(state.venue.orders.map((o) => [o.clientId, o]));
  const undelivered: string[] = [];
  const portfolio = new Portfolio(initialCash);
  const executions = new Map<string, Fill>();
  const quantities = new Map<string, bigint>();
  for (const fill of snapshot.fills) {
    checkId(fill.executionId);
    const seen = executions.get(fill.executionId);
    if (seen) {
      if (!sameFill(seen, fill)) throw new Error('conflicting execution');
      continue;
    }
    const order = orders.get(fill.clientId);
    if (!order || fill.price !== order.price || fill.qty <= 0n || fill.qty % limits.lotSize ||
        fill.fee !== feeOn(notional(fill.price, fill.qty), limits.feeBps)) throw new Error('invalid execution');
    executions.set(fill.executionId, fill);
    quantities.set(fill.clientId, (quantities.get(fill.clientId) ?? 0n) + fill.qty);
    portfolio.applyFill(order.side, fill.price, fill.qty, fill.fee);
  }
  // An execution with the right amount but a fabricated ID must not replace a
  // real fill missed during an outage. Allow repeats and reordering on the wire.
  if (executions.size !== state.venue.fills.length) throw new Error('venue execution count mismatch');
  for (const prior of [...state.venue.fills, ...manager.fills]) {
    const current = executions.get(prior.executionId);
    if (!current || !sameFill(prior, current)) throw new Error('missing or revised execution');
  }
  for (const local of manager.orders) {
    const order = orders.get(local.clientId);
    const durable = recorded.get(local.clientId);
    if (!order) {
      // The simulator has no in-flight messages after fencing. Only a never-dispatched
      // intent may be retired, and only when the durable venue also proves absence.
      if (!durable && (local.state === 'pending' || local.state === 'unknown' || local.state === 'rejected')) {
        local.state = 'rejected';
        continue;
      }
      throw new Error('missing venue order');
    }
    const qty = quantities.get(local.clientId) ?? 0n;
    if (!durable || durable.state !== order.state || durable.filledQty !== qty || !sameIntent(durable, order) ||
        !sameIntent(order, local) || qty !== order.filledQty || qty > local.qty || qty < local.filledQty ||
        (!isOpen(local) && (local.state !== order.state || local.filledQty !== qty))) throw new Error('venue order mismatch');
    const progress = qty === 0n ? 'acknowledged' : qty === local.qty ? 'filled' : 'partially_filled';
    if (order.state !== progress && !(order.state === 'rejected' && qty === 0n) &&
        !((order.state === 'cancel_pending' || order.state === 'cancelled') && qty < local.qty)) {
      throw new Error('invalid order state');
    }
    if (local.state === 'cancel_pending' && (order.state === 'acknowledged' || order.state === 'partially_filled')) {
      undelivered.push(local.clientId);
    } else {
      local.state = order.state;
    }
    local.filledQty = qty;
    orders.delete(local.clientId);
  }
  if (orders.size || recorded.size !== snapshot.orders.length) throw new Error('unrecognized venue order');
  if (portfolio.cash !== snapshot.cash || portfolio.inventory !== snapshot.inventory ||
      portfolio.feesPaid !== snapshot.fees || snapshot.cash < 0n || snapshot.inventory < 0n) {
    throw new Error('account balance mismatch');
  }
  manager.cash = portfolio.cash;
  manager.inventory = portfolio.inventory;
  manager.fees = portfolio.feesPaid;
  manager.stopped ??= state.venue.cancelTimer?.trigger ?? null;
  manager.fills = [...executions.values()];
  return undelivered;
}
