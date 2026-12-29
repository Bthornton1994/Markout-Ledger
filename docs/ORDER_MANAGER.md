# Offline order recovery

Run the example from the repository root with the existing development dependencies installed.

```sh
node --import tsx src/cli/order-recovery.ts
npm test -- tests/orders.test.ts
```

The [demo](../src/cli/order-recovery.ts) creates an isolated synthetic account in a new temporary directory and prints its location. Each run leaves the journal there for inspection. The prices, quantities, fees and limits are test inputs. The program has no exchange connection or credential options.

## What to check

The exchange accepts a buy for one unit at 100. The client disconnects before the acknowledgement and records the outcome as `unknown`. While it is offline, the exchange fills 0.4 units. A replacement writer reconciles the partial fill and receives the same decision again. The venue still has one order.

The operator stop requests cancellation. A further 0.1 units fill before cancellation takes effect. The final state has two executions, inventory of 0.500000, cash of 949.950000 and fees of 0.050000. The remaining quantity is cancelled. Stopping never liquidates inventory or clears the stop.

## Caller contract

1. Create a [simulated exchange](../src/orders/simulator.ts) in an existing trusted local directory with an account ID, cash balance and complete [limits](../src/orders/model.ts). Reopen with the same directory and ID. One directory per account is the scope of writer exclusion.
2. Construct an [order manager](../src/orders/manager.ts) and call `reconcile(book)` before submitting. Supply integer milliseconds for the simulated current time, observation time and venue time. Use the repository's fixed-point price, quantity and cash helpers. Provide a fresh book on each decision and call reconciliation on market updates even when idle.
3. Give each decision a stable, unique `clientId` and keep it across retries. Reusing it with different terms fails. A new ID means a new decision. An accepted intent is persisted before the venue can receive it. Only an explicit new submission can create another order.
4. After a timeout, restore connectivity and reconcile. The manager rebuilds balances from unique execution IDs, verifies terms, quantities, fees and terminal states, and checks venue totals. It checks the snapshot against the simulator's stored orders before releasing reserves. A disagreement keeps submissions blocked. Only the simulator's definitive record of absence can retire an unsent intent as rejected. An empty open-order list alone cannot do that.
5. A cancel request keeps the unfilled quantity reserved until venue confirmation. The simulation driver supplies executions and confirms cancellations. If delivery failed, reconciliation sends the saved request again only when the venue still reports the order resting without a pending cancel. A stale or invalid quote blocks new orders and requests cancellation. A daily loss, peak drawdown or operator stop latches across restarts. If disconnected, confirm all outstanding orders on reconnect. A stop request alone gives no guarantee that a cancellation reached the exchange.
6. Close a writer to release ownership. Closing does not cancel open orders. Use explicit `takeover` for simulated failover. Every subsequent manager write and venue dispatch checks the writer token. A stale writer cannot overwrite a newer journal revision.

If a fill lands between saving the intent and dispatch, the venue refuses the submission. Reconcile to book the fill and check the loss limits before making any new decision. Journal snapshots record quantity units. Unmarked legacy snapshots use millionths. Opening a journal at a different quantity scale fails without rewriting it.

## Independent stop and watchdog

Use the [supervisor](../src/cli/order-supervisor.ts) in another process on the same host. Give it the parent directory of the simulated account and the account ID. The example above prints the parent directory and uses `synthetic`. It finishes with an operator stop already latched, so repeating the stop is safe.

```sh
node --import tsx src/cli/order-supervisor.ts stop "<journal-root>" synthetic
node --import tsx src/cli/order-supervisor.ts watch "<journal-root>" synthetic
```

Use `stop` to latch an operator stop immediately. Use `watch` for a running simulation whose timestamps are Unix milliseconds on this host. For a replay with a virtual clock, call [supervise](../src/orders/supervisor.ts) with `{ kind: 'check', now: simulatedTime }` instead. Comparing historical timestamps with the wall clock would immediately trip the watchdog.

- The watchdog waits for the first valid quote on an empty account. It checks at a quarter of `maxAgeMs`, rounded down and bounded to 1–250 ms. Actual polling can be delayed. A quote expires when its age exceeds the limit. Reusing the same observation never extends its lifetime. A clock reversal or missing quote time on a previously active account also stops submissions.
- A stop preserves the first reason and requests cancellation of all open simulated orders, including orders with lost acknowledgements. The supervisor never takes the writer token. A disconnected control handle can only set the stop. Its counts are then unknown. Repeat the stop with a connected handle and reconcile.
- The CLI prints JSON when the state changes. An explicit stop returns 0 on success. A watch returns 2 on observing a stop. An error returns 1 and requires investigation. A failed or terminated monitor provides no protection. There is no automatic reset.
- `openOrders` includes `pendingCancels`. Neither the exit code nor a stop reason proves all orders are closed. Confirm terminal states in the simulator, reconcile every late fill and verify remaining inventory. A stop never flattens the position.

## Simulating loss of the entire trading host

Configure `cancelAfterMs` as a positive integer in milliseconds when creating the account. Accounts that omit it retain the earlier simulator behavior. They have no venue deadline. The duration is a synthetic test input and the simulator does not configure a live exchange.

1. Start the simulated venue clock below in a separate process on the same filesystem. Give it the parent journal directory and account ID of a configured simulation. It waits for the first heartbeat. The ordinary recovery demo deliberately uses the earlier mode.
2. Call `manager.heartbeat(book)` before submitting an order, and again with a newer valid observation before each deadline. It reconciles first and returns the venue deadline in milliseconds. Use the returned deadline to schedule a renewal with margin. A reconciliation, fill, order or cancellation alone never extends the deadline. A replacement writer must send its own heartbeat.
3. To rehearse host loss, stop calling the manager and supervisor. The venue clock continues on its own. At or after the deadline, the venue cancels every unfilled remainder, including an order awaiting a cancel acknowledgement. It preserves terminal orders, fills, fees and inventory. Expiry wins a tie against a new execution, submission or renewal. A failed or late heartbeat cannot revive the account.
4. Restart with explicit takeover and reconcile. Until then, the saved host view can still show open orders. Match every execution and balance. The first stop reason persists across restarts. There is no automatic rearming.

```sh
node --import tsx src/cli/order-venue.ts "<journal-root>" "<simulated-account>"
npm test -- tests/orders.test.ts -t "venue cancel timer"
```

The first command prints the deadline and trigger when the account stops. It exits with an error for an unconfigured account. A successful exit does not establish a flat position. The second command runs the full exercise with synthetic accounts, including a writer process that exits after dispatch and a separate venue clock that cancels the order before host recovery.

The clock process uses wall time. For deterministic tests, give every simulated exchange handle the same virtual clock and call `venue.tick()` as time advances. Venue actions also check the deadline before accepting an event, so a late polling process cannot authorize a late fill. Clock values that are invalid or precede the last renewal trigger cancellation. Real-time scheduling can delay the journal write. If every process or the shared disk fails, no independent machine remains to enforce anything.

## Scope of the evidence

- The [journal](../src/orders/journal.ts) stores separate local and venue views in a shared fixture. The intent, venue action and acknowledgement commit in distinct revisions. Each revision is a checksummed snapshot published by exclusively linking a flushed temporary file. Use a local filesystem with hard-link support. A missing intermediate revision or corrupt latest snapshot blocks use. Preserve a damaged directory for diagnosis.
- Full snapshots and full-history reconciliation suit small fault tests. They grow with history. The tests cover process exit and injected write failures. They do not establish power-loss durability, recovery from loss of the directory, or fencing across different stores or machines.
- The simulator uses one cash-funded spot pair, initially flat, with fills at the order price and fees in quote units. It does not estimate fill probability. The [risk checks](../src/orders/risk.ts) reserve buy costs per lot, include cancel-pending orders, count submissions in a rolling minute and value inventory at the bid. Daily loss uses the last sampled equity before a UTC day change. Drawdown uses the highest sampled equity across days. Only the separate watchdog checks freshness between calls.
- All simulator processes share a journal. The synthetic venue makes expiry terminal in one revision. Production still requires independent venue reconciliation, failover, continuous risk monitoring and a separately tested venue-side emergency stop.
