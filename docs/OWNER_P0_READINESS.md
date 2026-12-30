# Owner P0 readiness (owner only)

**NOT AUTHORIZED TO RUN.** The P0 listing is NOT AUTHORIZED until C2 and C3 are attested by the owner on pull request #3, each confirmed or re-confirmed with the date of that reading before the listing, C3 from a reading made on the day of the listing. For P0, C2 includes the owner's posted choice to discard the response or retain it under separate permission. C2 and C3 are UNMET today ([OWNER_GATE_STATUS.md](OWNER_GATE_STATUS.md)).

Only the owner runs P0. The chief of staff, the implementer, and every agent, subagent or automated session never run P0, never contact the venue, and never receive the venue payload.

This checklist was prepared offline. It runs nothing, contacts nothing, and fills no gate. The procedure is handoff section 0, "P0, before any code" ([M2_GROK_HANDOFF.md](M2_GROK_HANDOFF.md)), which governs where this file differs.

## Preconditions (owner fills on the day of the listing)

| Precondition | Owner fills |
| --- | --- |
| C2 attestation on pull request #3, all three private uses | ________ |
| C2 P0 payload retention answer on pull request #3 | ________ |
| C2 currency confirmation date before the listing | ________ |
| C3 live-page reading date (the day of the listing) | ________ |
| C3 host and operator confirmation on pull request #3 | ________ |

If any row above is blank, stop. Do not run P0.

Use the [owner review of current terms](M2_DATA_SOURCE_DECISION.md#1-decision) for all three uses, including automated access even if you discard the response. Stop if a use is prohibited, permission is unclear or required consent is missing. For the P0 payload retention answer, post only the choice on pull request #3. Discard the P0 response by default. Retain it only with separate permission under C2. If discarding, use an in-memory view without saving, logging or caching the response. If the tool cannot honor the choice, stop before requesting the response.

## Steps after the gates (owner only)

1. Use the host confirmed under C3, operated by the person confirmed under C3. No VPN, proxy, remote host, or third party in another jurisdiction.
2. Take one public instrument snapshot, either `{"method":"subscribe","params":{"channel":"instrument","snapshot":true}}` on `wss://ws.kraken.com/v2`, or `GET https://api.kraken.com/0/public/AssetPairs`. Reference data only; no market data is captured.
3. From that snapshot, list every pair with `qty_precision <= 6` and `price_precision <= 6` (REST: `lot_decimals <= 6` and `pair_decimals <= 6`), with `status`. Check `BTC/USD`'s values in the same view.
4. Apply the posted choice immediately after the comparison. Discard the response and temporary list unless separate permission covers retention. Observe all limits on any retained copy. Never commit it, never paste it into a pull request, an issue or a chat, and never hand it to the implementer or an agent.
5. Keep the instrument list, precision, increments, status and all hashes private. Post only a dated completion and the PR-0 or substitute decision on pull request #3. If a symbol change is needed, propose it separately under step 3a using a public specification independent of the private listing. If that is impossible, stop.
6. If the owner substitutes a pair, PR-0 is skipped, and the symbol changes in the handoff and contract section 8 through a documents change under handoff Gate and sequence step 3a with its own exact-SHA QA. The capture-day fee re-read of C4 then follows the substitute.

| P0 record | Owner fills |
| --- | --- |
| Listing date | ________ |
| Endpoint used (WebSocket or REST) | ________ |
| Pull request #3 completion and decision comment | ________ |
| Choice: PR-0 or substitute pair | ________ |

## C5 and capture

C5 is not required for P0. C5 is required before any capture: nothing is captured until C2, C3, and C5 are met, and capture also waits for the cleared implementation SHA, P0, C1, and C4. P0 is not a capture and does not authorize one.
