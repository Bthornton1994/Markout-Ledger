/** Offline crash-recovery walkthrough. Uses only synthetic local state, in a fresh directory per run. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fmtMoney, fmtQty, parseMoney, parsePrice, parseQty } from '../core/money.js';
import { OrderManager } from '../orders/manager.js';
import { SimulatedExchange } from '../orders/simulator.js';
import { supervise } from '../orders/supervisor.js';

const root = mkdtempSync(join(tmpdir(), 'ml-order-demo-'));
const account = 'synthetic';
const venue = SimulatedExchange.create(root, account, parseMoney('1000'), {
  tickSize: parsePrice('0.01'), lotSize: parseQty('0.1'), feeBps: 10n,
  minPrice: parsePrice('50'), maxPrice: parsePrice('150'), maxOrderValue: parseMoney('150'),
  maxOrderQty: parseQty('1'), maxPosition: parseQty('2'), maxOpenOrders: 2, maxOrdersPerMinute: 5,
  maxLoss: parseMoney('10'), maxDrawdown: parseMoney('20'), maxAgeMs: 500, maxClockSkewMs: 50,
});
const book = { now: 1000, observedAt: 1000, venueTime: 1000, bestBid: parsePrice('100'), bestAsk: parsePrice('101') };
const order = { clientId: 'decision-1', side: 'buy' as const, price: book.bestBid, qty: parseQty('1') };
const first = new OrderManager(venue, { afterCommit(stage) {
  if (stage === 'dispatched') venue.connected = false;
} });
first.reconcile(book);
console.log('Offline order recovery · synthetic account');
console.log('Journal directory', root);
try {
  first.submit(order, book);
  throw new Error('expected a lost acknowledgement');
} catch (err) {
  if (!(err instanceof Error) || err.message !== 'venue disconnected') throw err;
}
console.log('After lost acknowledgement', first.view().orders[0]!.state);

venue.fill(order.clientId, 'fill-1', parseQty('0.4'));
const reconnected = SimulatedExchange.open(root, account);
const replacement = new OrderManager(reconnected, { takeover: true });
console.log('Recovered order', replacement.reconcile(book).orders[0]!.state);
replacement.submit(order, book);
console.log('Venue orders after repeating the decision', reconnected.snapshot().orders.length);
reconnected.connected = false;
const stop = supervise(SimulatedExchange.open(root, account), { kind: 'stop' });
console.log('Independent stop while writer disconnected, cancellations pending', stop.pendingCancels);
venue.fill(order.clientId, 'fill-2', parseQty('0.1'));
venue.confirmCancel(order.clientId);
reconnected.connected = true;
const result = replacement.reconcile(book);
console.log('Final order', result.orders[0]!.state);
console.log('Fills', result.fills.length, 'Inventory', fmtQty(result.inventory), 'Cash', fmtMoney(result.cash), 'Fees', fmtMoney(result.fees));
console.log('Trading disabled by', result.stopped);
replacement.close();
