# Strategy evaluation

Offline tooling in `src/evaluation/` that judges finished paper replays. It places no orders, changes no fill
and feeds nothing back into a policy, the controller or the risk gate. It complements
[M2_EVALUATION_PROTOCOL.md](M2_EVALUATION_PROTOCOL.md), which still governs any claim made from recorded data.

**No verdict is evidence of profitability.** Fills come from the queue model in
[EXECUTION_MODEL.md](EXECUTION_MODEL.md), which has not been calibrated against real fills.

```
npx tsx src/cli/evaluate.ts --prior-trials 0 --sessions 12
npx tsx src/cli/evaluate.ts --prior-trials 40 --fixtures day1.jsonl,day2.jsonl,... --config my-config.json
```

Spaces around the paths in `--fixtures` are ignored. An empty path or a file listed twice is an error. Sessions are named by file name, with
as many parent folders as needed to tell equal names apart.

The command writes `walk-forward.json` (everything) and `summary.txt` (the short version, also printed) to
`out/evaluation`, or to `--out`. The same input gives the same bytes. A run that fails exits with 1, says why,
prints no verdict and leaves the two files of an earlier run as they were: both are replaced together or not at all.
Runs that share an output folder take turns, using a `.evaluation.lock` folder that exists only during the replacement and
holds the earlier files until it is over. Three cases are not covered: a process killed at that moment, a disk that also
refuses to put the earlier files back, and a program that reads the files at that moment. In the first two the folder stays
and the next run stops, saying which files to move back or delete, if any, before removing it. Anything else of that name is
left for you to look into. Cleanup removes only the files this run created or moved in (never recursively), and ambiguous,
linked, non-file, or input-matching lock entries are left for manual inspection without delete advice. If only removing the folder fails, the
new report is complete and the command adds a note. An output folder where the report would replace the config or a fixture
is refused. `--prior-trials` has no default: it is the number
of variants already tried, including discarded ones, and leaving it out would overstate the result.

## Config file

Without `--config` the command compares six variants of the market maker on this project's synthetic defaults,
which fit no real market. [evaluation-config.example.json](evaluation-config.example.json) is a template. Every field
is required, and an unknown or repeated key is an error, so no value is filled in silently.

| Field | Meaning | Allowed |
|---|---|---|
| `schemaVersion` | Format of this file | `1` |
| `note` | Where the values come from; copied to the report | any text that is not blank |
| `makerFeeBps` | Fee on each fill | whole number, 0 to 10000; round a fraction up, enter a rebate as 0 |
| `placementCost`, `cancelCost` | Charge per order and per cancel, in quote currency | decimal in quotes, zero or more |
| `orderLatencyMs`, `cancelLatencyMs` | Delay until an order rests or a cancel takes effect | whole number, 0 to 60000 |
| `maxStalenessMs` | Observations that arrive later than this are refused | whole number, 0 to 1000 |
| `orderQty` | Size of each quote, in base currency | decimal in quotes, a multiple of the fixture's lot |
| `maxPosition` | Largest position, open orders included | decimal in quotes, at least `orderQty` |
| `maxLoss` | Loss that stops trading for the session, in quote currency | decimal in quotes, up to 10000 (the paper account) |
| `candidates` | Variants to compare: `id`, `halfSpreadBps` (1 to 1000), `steered` (true or false) | at least one, all different |

Tick and lot come from the fixtures. The policy tick, window length, controller deadline, markout horizons, starting
cash, book age limit and requote threshold are fixed at the values of the recorded scenario in
[M2_DATA_CONTRACT.md](M2_DATA_CONTRACT.md) section 8.6. The report holds the whole config and its SHA-256, taken over
the parsed values with sorted keys, so layout and line endings do not matter.

A config file is a claim. Checking its shape does not show that a value matches a venue or an account.

## Real sessions

The repository has no recorded market data, and this path has only been tested with made-up sessions marked as
recorded. For a real run the owner has to supply:

1. **Clearance.** Nothing may be captured while C2, C3 and C5 are unmet ([OWNER_GATE_STATUS.md](OWNER_GATE_STATUS.md)).
   Keep reports on recorded data private. The personal-use workflow excludes publication of recorded data and all derived output.
2. **At least 8 sessions** with the default folds (3 training, 1 test, at least 5 folds), of 60 minutes or more to match
   the M2 protocol. They must be from one instrument and one venue, in time order, without overlap, listed oldest first.
   One may start at the moment another ends, but then only one of them may hold what was observed at that moment.
   Do not record the last book or trades of one session again at the start of the next.
3. **One fixture file per session** in the format of [EVENT_SCHEMA.md](EVENT_SCHEMA.md): schema version 1, `synthetic: false`,
   `provenance.source: "recorded"`, the venue's real `tickSize` and `lotSize`, books and trades with both timestamps, and
   the aggressor side. `provenance` must also describe the recording (`description`) and both clocks (`timeBasis.obsTime` and
   `timeBasis.marketTime`), and should fill `recordedFrom` and `captureMethod`. Never relabel generated data as recorded; the command cannot tell.
4. **A config file** with the fees, latencies, sizes and limits of that venue and account, and an honest `--prior-trials`.

**What blocks this today.** The loader accepts schema version 1 only, with sizes no finer than 0.000001. Fixtures of
the M2 contract are version 2, and Kraken `BTC/USD` has a lot of 0.00000001, so neither can be read until the engine
changes described in [M2_GROK_HANDOFF.md](M2_GROK_HANDOFF.md) are made. They are outside the evaluator.

**What to expect.** The verdict will be `inconclusive`, because the command never treats a config as validated. The
reasons still list every check that failed. With a high fee the loss limit can trip in training, which rules a
candidate out; the summary says so.

**Refused before the first replay:** a file with an event that lacks its `seq`, a timestamp, an id, the symbol, the venue, a price
or a size, or has `null` there, a header without a symbol, a venue, a description or a statement about either clock, a line that gives the same field twice, a scale or `blockNumber` that is not a number, two consecutive sessions that hold the same trade or book of the same venue time or both hold something
observed at the moment where one ends and the other starts, an event count other than the one in the header, an event
observed after the end that stands before events of the session (the engine stops reading there), a session whose `synthetic` flag, label and `provenance.source` disagree, one marked as recorded that has a
`generator`, `generatorVersion` or `seed` in its `provenance` (the schema gives those to generated files only), a session with events of another venue or without a
whole-number `seq` or with the same `tradeId` twice (a trade sent again would fill an order twice), sessions from different instruments, a tick or lot the candidates do not use, a
price or size that is not a multiple of the recording's own tick or lot, a
session shorter than one window or longer than 1,000,000 policy ticks (about three and a half days), sessions out of order, and candidates measured over different windows. Sessions where the observations the engine refused
as late, out of order or malformed exceed 1% of those it accepted make the run `inconclusive` (criterion I6 of the M2 protocol). So does a
session where fewer than 90% of the windows hold two different order books: time nobody recorded would otherwise pass for quiet
windows with a result of zero. A book received again, with the same venue time and the same best prices and sizes,
is not a different one. The 90% is a convention of this tool. A single trade without an aggressor side in a session
that a fold used does the same: the engine assumes it could hit us, and it can move the queue of several orders at once.

**Time and memory.** On the owner's desktop one replay of a generated 60-minute session (48,000 events) took about
14 seconds, and time grows faster than length. Eight such sessions with four candidates need about 40 replays, so
roughly 10 minutes. Each session holds about 50 MB for the whole run. A real feed can be much denser.

## Shadow execution

Each submitted order is reported as filled, partial, missed, open at the end, rejected or never live. The prints
come from the ledger's accepted observations, sorted by venue time, so a late print that reorders the queue is
still counted once. Every live order with unfilled quantity gets one reason:

| Reason | Meaning |
|---|---|
| `undecidable_stale_print` | An eligible print arrived too late to be placed in venue order. |
| `queue_not_cleared` | Prints traded at our price, but the assumed queue ahead absorbed them. |
| `exhausted_ahead` | A print was used up before reaching us, by the queue, our own earlier orders or both. The ledger does not say which. |
| `insufficient_volume` | We filled in part and no further eligible volume reached us. |
| `outside_live_interval` | Prints at our price came only while the order was in play but not live: sent and not yet live, or cancelled and not yet final. After a partial fill, any such print gives this reason. |
| `price_not_traded` | No print at our price while the order was in play. A print before it was sent or after its cancel was final does not count. |

For an order still open when the recording ends, the reason and markouts are provisional; `openResidualQty` gives
that quantity.

**Unknowable cases.** `unknowable` marks orders whose outcome the data cannot settle: a stale print, a print in the
same millisecond the order went live or its cancel took effect, a print with no aggressor side, or a recording that ends before late prints
could be ruled out for a cancelled order. The replay still made an assumption for each.

**Eligible prints.** `eligiblePrintQty`, `bothSidesPrints` and the missing-aggressor flag cover each print that reached
the price of an order still live and unfilled in the replay. An order drops out at its cancel, or after the print
that completed it in final venue order (time, then sequence). They do not stop when the order's `sharedFrontQty` is full.

**Without a queue.** `frontOfQueueQty` asks what one order alone could have taken. Two own orders can claim the
same print, so these must not be added up. `sharedFrontQty` shares each print once over our orders on a side, by price then
time; the "if front" fill rate uses it. Both hold the order sequence fixed, although earlier fills would have
changed later quotes. Neither is a measurement. A print with no aggressor may match both a bid and an ask, as in
the engine; `bothSidesPrints` counts those.

**Markouts** are gross of fees, at the first outcome horizon:

- *Filled*: from the print behind each fill, as the engine measured it.
- *Missed*: volume that did trade and would have been ours without the queue, from those prints. If it does better
  than filled volume, fills are adversely selected. What a print did fill, for this or another order of ours, is not counted
  as missed. If another order filled the print we would have had, the missed volume is the earlier print that order would
  have used without the queue.
- *Untraded*: the rest, from the moment the order went live. It assumes a trade that never happened, so do not
  compare it with the other two.

All three use the engine's rule: the latest book by venue time that had been seen when the horizon passed, so a book that
arrives later does not count. Where the horizon ends after the last book, nothing is measured. The engine itself marks such
a fill at the last book it has, so its own totals can include fills that this report leaves out. `avgBps` is null, shown as a dash, when nothing was
measured or the amounts are too small to have a rounded value.

## Regimes

Windows are calm or volatile (against the training median) and ranging or trending (net move at least 1.5 times
realized volatility). Labels use the whole window, so they are hindsight and must never reach a trading decision.

- By regime, for each selected candidate: the training sessions of the first fold that chose it against all sessions
  it was tested on. The two sets never overlap and no window is counted twice. The volatility threshold comes
  from that training set.
- By test session, in time order: test mean against the same candidate's training mean, which shows when results fell.

`degraded` means the whole 90% interval of the later mean is below the training mean. Fewer than 30 windows gives
`insufficient_data`. A window that holds fewer than two different books itself is `no_data`. A book seen exactly at a window's end
belongs to that window, as in the engine. Training means are optimistic because the candidate was chosen for them, so some
`degraded` rows are expected by chance. The per-session rows do not affect the verdict.

## Walk-forward and cost stress

A fold selects the candidate with the best training mean / standard deviation at base cost, then replays it on
later sessions. Every session starts flat with a fresh policy. `--embargo` skips sessions between the two.
The selection is then replayed again at 2x and 3x maker fee, placement cost and cancel cost. All multipliers are
checked before anything runs. Walk-forward efficiency counts each training session once, however many folds used it.

| Verdict | Meaning |
|---|---|
| `mechanics_only` | At least one session is synthetic. The run checks the tooling only. |
| `inconclusive` | Fewer than 5 folds, a fold with no selectable candidate, or unvalidated parameters. At 1x or 2x costs: fewer than 30 test fills, undecidable prints above 5% of fills, or no interval. For any selected candidate: fewer than 2 regimes with at least 30 windows in both training and test. Test windows worth fewer than 30 independent ones. A count or statistic outside its possible range. A session marked as recorded that was not read with `parseRecording`. A session whose refused observations exceed 1% of the accepted ones, with two different order books in fewer than 90% of its windows, or with any trade that lacks an aggressor side. |
| `rejected` | At 1x or 2x costs the 90% interval of mean P&L reaches zero or the loss limit trips, or deflated Sharpe is below 0.95, or a regime degraded. |
| `not_rejected` | None of the above. This is the strongest statement available. |

The order of precedence is `mechanics_only`, `inconclusive`, `rejected`, `not_rejected`, so any gap outranks a failure.
The one exception is a loss limit that trips at 1x or 2x: it stops trading, so fewer than 30 fills at that same cost level are
still listed but no longer make the run `inconclusive`. Every other gap still does, including too few fills at the
other cost level and undecidable prints above 5% of the few fills there are.

Tripping the loss limit is a rejection here. The M2 protocol drops such a cell instead (I7); that rule still
governs M2 reports.

**Deflated Sharpe** can block a verdict and never earns one. Its hurdle is the best Sharpe that `trials` strategies
without an edge would reach over the test windows. Neighbouring windows are not independent, so the window count is reduced to
an effective number using autocorrelation up to the bootstrap block length. That is approximate: dependence lasting much
longer than a block is only partly removed, and results can still look too certain.

**Parameters.** `parameterBasis` says where fees, latencies, staleness limit, order size and loss limit come from.
`unvalidated_defaults` (the project's synthetic values, with a 2 bps maker fee; the M2 protocol cites 40 bps for Kraken
Tier 1) and `unvalidated_config` (a config file) can never reach `not_rejected`. The command uses only these two, so on
sessions not marked synthetic it always returns `inconclusive`. Library callers can pass `caller_attested`, which is their
word only: nothing checks it. They have to read recordings with `parseRecording`, as the command does. The project's own
loader turns a `null` `seq` into 0 and a missing `eventId` into the text "undefined", so its result, or a copy of a checked
recording, cannot show that the file was complete and gives `inconclusive`. The report records every candidate's replay configuration, and
under `strategy` the policy and its settings, with prices and sizes in millionths. Library callers have to supply `strategy` themselves; without it the report
says null and does not show what was tested.

The thresholds are conventions, not measured facts. Drawdown percentiles come from resampling observed blocks. No
resampled window is worse than the worst observed one, but losing blocks can repeat, so these drawdowns can be deeper than
the observed one. A kind of loss that never occurred in the sample still cannot appear.

## Source of the additions

Read 2026-12-22: <https://quants.md/opus-5.6/>, a catalogue of prompts with few citations for its numeric gates.

- **Adopted:** deflated Sharpe with an honest trial count, walk-forward with an embargo, 1x/2x/3x costs, and
  block-bootstrap drawdown.
- **Not adopted:** Kelly sizing (needs a calibrated edge), square-root market impact (needs volume inputs this
  project has not verified), its uncited pass/fail bands, and anything that operates an account or places orders.
