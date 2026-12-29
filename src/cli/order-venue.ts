/** Drive the synthetic venue clock independently of the writer and its local watchdog. */
import { setTimeout as delay } from 'node:timers/promises';
import { SimulatedExchange } from '../orders/simulator.js';

async function main() {
  const [root, accountId, ...extra] = process.argv.slice(2);
  if (!root || !accountId || extra.length) {
    throw new Error('usage: order-venue <journal-root> <simulated-account>');
  }
  const venue = SimulatedExchange.open(root, accountId);
  const timeout = venue.journal.read().limits.cancelAfterMs;
  if (timeout === undefined) throw new Error('venue timer disabled');
  const interval = Math.max(1, Math.min(250, Math.floor(timeout / 4)));
  for (;;) {
    const timer = venue.tick();
    if (timer?.trigger) {
      console.log(JSON.stringify(timer));
      return;
    }
    const remaining = timer ? timer.expiresAt - Date.now() : interval;
    await delay(Math.max(1, Math.min(interval, remaining)));
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'venue clock failed');
  process.exitCode = 1;
}
