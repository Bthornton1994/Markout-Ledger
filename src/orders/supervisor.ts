import { isOpen, type Simulation } from './model.js';
import type { SimulatedExchange } from './simulator.js';

type Command = { kind: 'stop' } | { kind: 'check'; now: number | (() => number) };

function stopReason({ manager, limits }: Simulation, command: Command): string | null {
  if (manager.stopped !== null) return manager.stopped;
  if (command.kind === 'stop') return 'operator stop';
  // The CLI samples time after the journal read, including on a retry. Sampling
  // before it could make a concurrent fresh quote look like a clock reversal.
  const now = typeof command.now === 'function' ? command.now() : command.now;
  const { lastTime, lastQuoteAt } = manager;
  if (!Number.isSafeInteger(now) || now < lastTime) return 'watchdog: invalid clock';
  if (lastQuoteAt === undefined) {
    // A new, empty simulator may start its monitor before the order writer.
    if (lastTime === 0 && !manager.orders.length && !manager.fills.length && !manager.inventory) return null;
    return 'watchdog: missing quote';
  }
  if (!Number.isSafeInteger(lastQuoteAt) || lastQuoteAt < 0 || lastQuoteAt > lastTime) {
    return 'watchdog: invalid clock';
  }
  return now - lastQuoteAt > limits.maxAgeMs ? 'watchdog: stale quote' : null;
}

/**
 * Stop-only control for the local simulator. Never claim the order writer, release
 * reserves or confirm cancellations. A disconnected client can only set the latch.
 */
export function supervise(exchange: SimulatedExchange, command: Command) {
  const connected = exchange.connected;
  // A live control handle observes the venue's own deadline before reporting
  // health. A disconnected one can only persist a local stop.
  if (connected) exchange.tick();
  for (let attempt = 1; ; attempt++) {
    try {
      const { manager, venue } = exchange.journal.update('supervisor:' + command.kind, (state) => {
        const reason = state.manager.stopped ?? (connected ? state.venue.cancelTimer?.trigger : null)
          ?? stopReason(state, command);
        if (reason === null) return false;
        let changed = state.manager.stopped === null;
        state.manager.stopped = reason;
        if (connected) {
          // The simulator can persist the latch and venue requests atomically.
          // This includes accepted orders whose acknowledgements were lost.
          for (const order of state.venue.orders) {
            if (!isOpen(order) || order.state === 'cancel_pending') continue;
            order.state = 'cancel_pending';
            changed = true;
          }
        }
        if (!changed) return false;
      });
      return {
        stopped: manager.stopped, connected,
        openOrders: connected ? venue.orders.filter(isOpen).length : null,
        pendingCancels: connected ? venue.orders.filter(o => o.state === 'cancel_pending').length : null,
      };
    } catch (err) {
      // Only a competing immutable revision is retryable. Re-evaluate the
      // deadline and orders on the winner's state, never replay a stale write.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 8) throw err;
    }
  }
}
