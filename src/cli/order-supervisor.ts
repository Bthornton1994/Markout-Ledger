/** Local simulator only. Never creates an account or claims the order writer. */
import { setTimeout as delay } from 'node:timers/promises';
import { SimulatedExchange } from '../orders/simulator.js';
import { supervise } from '../orders/supervisor.js';

async function main() {
  const [command, root, account, ...extra] = process.argv.slice(2);
  if ((command !== 'stop' && command !== 'watch') || !root || !account || extra.length) {
    throw new Error('usage: order-supervisor stop|watch <journal-root> <simulated-account>');
  }
  const exchange = SimulatedExchange.open(root, account);
  if (command === 'stop') {
    console.log(JSON.stringify(supervise(exchange, { kind: 'stop' })));
    return;
  }

  const { maxAgeMs } = exchange.journal.read().limits;
  const interval = Math.max(1, Math.min(250, Math.floor(maxAgeMs / 4)));
  let lastPoll = 0;
  let previous = '';
  const clock = () => {
    const current = Date.now();
    if (current < lastPoll) return Number.NaN;
    lastPoll = current;
    return current;
  };
  for (;;) {
    const result = supervise(exchange, { kind: 'check', now: clock });
    const summary = JSON.stringify(result);
    if (summary !== previous) console.log(summary);
    previous = summary;
    if (result.stopped) {
      process.exitCode = 2;
      return;
    }
    await delay(interval);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'supervisor failed');
  process.exitCode = 1;
}
