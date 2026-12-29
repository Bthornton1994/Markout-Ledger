# Owner gate status

This file is text for the owner. It lists, for each of C2, C3, and C5, the evidence only the owner can supply. It does not supply any of it. It is not an attestation, it does not clear any gate, and it does not contact a venue, counsel, or anyone else.

C2, C3, and C5 remain UNMET. Definitions stay in [M2_DATA_SOURCE_DECISION.md](M2_DATA_SOURCE_DECISION.md) section 1 (C2, C3, C5) and section 4 (the readings behind C5). The owner asks mirror [POST_MERGE_OWNER_PACKET.md](POST_MERGE_OWNER_PACKET.md). Where this file and the decision document differ, the decision document governs.

Context only: this file was written against `main` at `c408f79f9ed154191b065d1dafcd9d87c5bed62c`. That SHA is not a clearance and not a release tip. [RELEASE_PREP.md](RELEASE_PREP.md) still records the pull request #6 merge as its tip, and this file does not change that record.

## Status

| Gate | Status | Owner fills |
| --- | --- | --- |
| C2 | UNMET | ________ |
| C3 | UNMET | ________ |
| C5 | UNMET | ________ |

Where the owner posts: a nonprivileged attestation on pull request #3 (`https://github.com/Bthornton1994/Markout-Ledger/pull/3`). The owner keeps the underlying record (Kraken's written reply, or counsel's opinion) and does not post it. Nothing privileged is posted, subject to counsel's advice about what may be disclosed. Filling a blank in this file is a later owner change; the committed copy keeps every blank.

## Personal use on one owner-operated account

Synthetic development, fault testing and replay can proceed offline. Do not connect to a venue to complete this checklist. It records prerequisites for later owner actions.

| Before | Owner checks | What may go on pull request #3 |
| --- | --- | --- |
| P0 reference listing | C2 for three private uses and the separate retention answer, plus same-day C3 | Dated nonprivileged outcomes and eligibility yes/no only |
| Precision decision | Owner completes P0 privately | Completion date and PR-0 or substitute choice only |
| Any market capture | Cleared implementation and dependent changes, P0, C1 and C4, current C2 and C3, plus C5 | Gate decisions only. Keep A12 evidence private |
| Trading on the account | Separate approval, account permissions, tested risk limits, emergency stop and recovery | None of these data gates authorizes orders |

Keep actual locations, account identifiers, private advice and venue-derived data off GitHub. If permission, eligibility or a required answer is uncertain, stop at that step. Sharing, selling or managing money for anyone else requires a new decision.

## C2, rights and terms (UNMET)

C2 is UNMET until every one of the three private uses below is cleared separately under route (a) or route (b) and the owner's nonprivileged attestation covering each is posted on pull request #3.

The three private uses (decision section 1, C2)

- (i) automated first-party access to the public WebSocket API v2 and to the public REST endpoints the capture and P0 use (`AssetPairs`, `Time`);
- (ii) private retention of the raw captures on the owner's host;
- (iii) private research, normalization, replay and evaluation by the owner for their own account.

Publication is excluded. No fourth permission is required or accepted. Keep venue values, hashes, reports and results private.

The two routes are defined in decision section 1, C2, and only as written there. In short, route (a) is Kraken's written permission for the use, or Kraken's written clarification concluding that it is permitted, and route (b) is a lawyer's written opinion on the terms under the full test that section 1, C2 states, with that section's limits on what a lawyer can clear. Neither is restated here as a substitute for that text.

Evidence the owner supplies for C2, on pull request #3:

1. For each of uses (i) to (iii): the record's date; its source (Kraken, or counsel acting for the owner); the terms and uses it addresses; and its outcome for that use. A record that is silent on a use, or concludes against it, does not clear it.
2. The P0 payload retention answer: whether retaining the P0 listing's venue payload on the owner's host is covered by a clearance. Use (ii) names only the raw captures. For the P0 listing this answer is part of C2, and the P0 listing does not run until it is posted.
3. Currency: before the P0 listing, and again before each capture day, a dated confirmation that the terms and uses the attested clearance relied on are unchanged as read that day. A changed term leaves C2 UNMET for the affected use until it is cleared again and attested.

Model training on captures, redistribution and publication of recorded or derived data are excluded.

| C2 field | Owner fills |
| --- | --- |
| Use (i) record date, source, outcome | ________ |
| Use (ii) record date, source, outcome | ________ |
| Use (iii) record date, source, outcome | ________ |
| P0 payload retention answer | ________ |
| Currency confirmation date before the P0 listing | ________ |
| Pull request #3 attestation comment | ________ |

## C3, jurisdiction (UNMET)

C3 is UNMET until the owner confirms in writing on pull request #3, from the live page and with the date of that reading, that the host that runs the P0 listing and every capture is located in, and the person who operates it resides in, a US state Kraken serves for spot. Only two dated yes answers pass. Keep the actual location, identity and account information private. The page is `https://support.kraken.com/articles/quick-start-for-clients-in-the-united-states`.

Evidence the owner supplies for C3, on pull request #3:

1. The date the owner read the live quick-start page.
2. Host located in a served US state: yes or no.
3. Operator resides in a served US state: yes or no.
4. For the P0 listing, a reading made on the day of the listing. For each capture day, a re-confirmation from that day's reading, before that day's capture.

Never post a location. No geographic workaround of any kind: no VPN, proxy, remote host, or third party in another jurisdiction.

| C3 field | Owner fills |
| --- | --- |
| Live quick-start page read date | ________ |
| Host in a served US state (Y/N) | ________ |
| Operator resides in a served US state (Y/N) | ________ |
| Pull request #3 confirmation comment | ________ |

## C5, pre-capture reading (UNMET)

C5 is UNMET until the owner has read every item of decision section 4 on the live page and recorded its date, and has posted on pull request #3 a dated statement of the live-page reading and its outcome (the page confirms the contract's assumption, contradicts it, or does not address it) for each of these three:

1. `tradeIdOrdered: true`, with its `tradeIdRegression` drop (contract section 5.7): the trade page's wording on `trade_id` as a sequence number unique per book.
2. `tradeStreamGranularity: per_fill` (contract section 5.4): whether each trade item is one fill.
3. The 15 s liveness timeout (contract sections 2 and 8.1): the heartbeat cadence and any idle-disconnect rule on the heartbeat, ping and status pages.

The remaining section 4 readings (terms and legal pages, the US quick-start and licensing pages, the fee pages, the book pages, the rate-limit pages, the instrument and `AssetPairs` pages, and the historical-data pages) each need a live-page reading with its date before the first capture.

An outcome other than "confirms" for any of the three keeps C5 UNMET until either the contract is corrected in a documents change under handoff Gate and sequence step 3a with its own exact-SHA independent QA, or the owner records on pull request #3 a decision to capture on the stated assumption. This file makes that decision for no one.

No capture starts while C2, C3, or C5 is UNMET. The P0 listing does not wait for C5.

| C5 field | Owner fills |
| --- | --- |
| `tradeIdOrdered` reading date and outcome | ________ |
| `per_fill` reading date and outcome | ________ |
| 15 s liveness reading date and outcome | ________ |
| Remaining section 4 readings recorded with dates | ________ |
| Pull request #3 statement comment | ________ |

## Non-claims

| Claim | Status in this repository |
| --- | --- |
| C2 | UNMET. No attestation is recorded here. |
| C3 | UNMET. No host, operator, or state is named here. |
| C5 | UNMET. No live-page reading is recorded here. |
| P0 listing | Not authorized. It waits for C2 and C3 (see [OWNER_P0_READINESS.md](OWNER_P0_READINESS.md)). |
| Capture | Not authorized. It waits for C2, C3, and C5, and for the cleared implementation SHA, P0, C1, and C4. |
| Deploy target | None. [DEPLOYMENT_ROLLBACK.md](DEPLOYMENT_ROLLBACK.md) keeps every target field blank. |
| Venue or counsel contact | None made by this repository or its agents. |

## Offline check

`node scripts/gate-status-check.mjs` reads this file, [OWNER_P0_READINESS.md](OWNER_P0_READINESS.md), [POST_MERGE_OWNER_PACKET.md](POST_MERGE_OWNER_PACKET.md) and [DEPLOYMENT_ROLLBACK.md](DEPLOYMENT_ROLLBACK.md). It exits 0 only while every C2, C3 and C5 fill field is still blank and these files still say UNMET, and it then prints the owner-blocked list. It exits 1 otherwise. `tests/gate-status-blanks.test.ts` runs it under `npm test`. A passing check means the blanks are intact. It is not a clearance of anything.
