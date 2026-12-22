# Findings

Open questions from the build spec, closed during Phase 0/1.

| # | Question | Answer |
| --- | --- | --- |
| 1 | Does `@stellar/stellar-sdk` 17.4.0+ match our API assumptions? | **Yes.** 17.5.0 is installed. `Horizon.Server` exposes `strictReceivePaths`, `strictSendPaths`, `orderbook`, `liquidityPools`, `loadAccount`, `offers`, `submitTransaction`, `transactions` and `operations`. `Operation.pathPaymentStrictReceive` / `pathPaymentStrictSend`, `Memo.hash` and `TransactionBuilder#setTimebounds` all exist. |
| 2 | Exact `GET /paths/strict-send` parameter names | `source_asset_type`, `source_asset_code`, `source_asset_issuer`, `source_amount`, plus **exactly one** of `destination_account` or `destination_assets` (comma-separated `CODE:ISSUER`). Records have the same shape as strict-receive. Verified in the [docs](https://developers.stellar.org/docs/data/apis/horizon/api-reference/list-strict-send-payment-paths) and used live in Phase 0. |
| 3 | Does the paths endpoint distinguish liquidity pool usage? | **No.** Records list only the intermediate assets. Pool depth is measured separately from `GET /liquidity_pools?reserves=A,B`. Phase 0 showed this matters: on BTC→USDC the thinnest hop is 100% pool liquidity. See `docs/CORRIDORS.md` Finding 3. |
| 4 | Does `MEMO_HASH` work for SEP-29 memo-required destinations? | **Most likely yes.** [SEP-29](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0029.md) marks destinations with the data entry `config.memo_required = "1"` and only requires that *a* memo is set. It says memo-type checks are "intentionally omitted", so `MEMO_HASH` satisfies the SEP-29 check. **Remaining risk:** an exchange that credits deposits by `MEMO_ID` or `MEMO_TEXT` would not recognise our hash. For those destinations Pathfy must flag the conflict in pre-flight, because a transaction carries only one memo. Phase 6 covers a dedicated flow. The "contract-less on-chain provenance" argument still holds for ordinary destinations. |
| 5 | Which mainnet corridors are `ADEQUATE` / `DEEP`, and up to what amount? | At USD 1,000, 13 of 14 measured corridors pass: 11 are `DEEP` and 2 are `ADEQUATE`. BTC→USDC is `THIN` from USD 1,000. VELO, SHX and XRP → USDC become `THIN` at USD 10,000. See `docs/CORRIDORS.md`. |
| 6 | Are the 10/50/200 bps slippage thresholds right? | **Partly.** `DEEP` is raised to **25 bps**, because 10 bps is below the observed ~1.5-minute drift of up to 13.6 bps. `ADEQUATE` stays at 50 bps and `THIN` at 200 bps plus `AT_RISK`. Headroom thresholds stay at 5.0 / 1.5, and the quote lifetime stays at 60 s. |

## New finding that changes the design

**The cheapest Horizon path is not the safest one.** At small sizes Horizon often returns a much cheaper multi-hop route that sits on a single thin offer. One example cost 25% less than the direct XLM/USDC book, with headroom 0.40. `quote/build.ts` must score every returned record by depth and pick the cheapest path that clears the depth threshold. Picking the raw minimum `source_amount` is not enough. See `docs/CORRIDORS.md` Finding 1.

## Phase 1 findings

- **Path length.** The XDR declares `Asset path<5>`, so a path can have up to **5 intermediate assets (6 hops)**. The spec's "4 intermediate hops" is one too few. Pathfy uses 5 (`MAX_PATH_ASSETS`). The SDK rejects a 6-element path at serialization, which was verified locally.
- **NO_ISSUER.** The result code pages for both path payment operations still list `NO_ISSUER`, and no deprecation note was found. It stays a real check, and every intermediate asset's issuer is read.
- **Issuer as endpoint.** A destination that is the asset's issuer needs no trustline, because the received amount is burned. Likewise, a source that is the issuer has unlimited supply. Both cases are handled as PASS.
- **UNDERFUNDED is judged against `sendMax`, not the quoted amount.** A payer who can cover the quote but not the slippage bound fails on-chain whenever the price moves. Pathfy therefore uses `sendMax` and also reserves the 0.01 XLM fee cap.
- **Testnet, `TRY_AGAIN_LATER`.** Path payments that would fail with `UNDERFUNDED` or `TOO_FEW_OFFERS` were refused by testnet Core with `TRY_AGAIN_LATER` (seen through `POST /transactions_async`). The synchronous endpoint returned a 504 instead. Neither transaction ever reached a ledger, whatever the fee (0.01 or 0.3 XLM). `NO_TRUST`, `LINE_FULL` and successful payments landed normally. The cause is not confirmed. Stellar Core's path payment flood damping is the leading suspect ([failed-transaction mitigation FAQ](https://stellar.org/blog/developers/failed-transaction-mitigation-faq)). For a sender this means the transaction sits as a 504 with no result code, which is exactly the failure Pathfy's pre-flight avoids.

## Phase 2 decisions

- **Path choice.** Pathfy measures the 3 cheapest Horizon paths, drops the `THIN` ones, and picks the one with the best *committed* bound: the lowest `sendMax`, or the highest `destMin` in strict send, at the slippage each path's own depth earns. If every candidate is `THIN`, it picks the one with the most headroom and the quote is `AT_RISK`. Every measured candidate goes into `alternatives`, so the explorer can show why a path was chosen.
- **Quote fields beyond spec §6.** The quote also carries `quotedSourceAmount` / `quotedDestAmount` (Horizon's price for the chosen path before slippage) and `alternatives`. The receipt needs the first two to compute `deviationBps`.
- **Hash.** The hash covers every field except `id` and `canonicalHash`, and `id` = `q_` + the first 16 hex characters of the hash. Keys are sorted, there is no whitespace, numbers are serialized as strings, and undefined members are dropped. A quote read back from JSON verifies (`verifyQuoteHash`).
- **Validity.** The 60 s window starts once the ledger has been read and is rounded down to whole seconds, so `validUntil` equals the `timebounds.maxTime` the transaction will carry.

## Phase 3 findings

- **SDK 17 XDR API.** `xdr.*.fromXDR` returns plain objects (snake_case keys, int64 as bigint), not the accessor-method objects of earlier versions. The receipt module reads the JSON form (`src/receipt/result.ts`). This closes spec question 1 for the settlement side.
- **The receipt shows the venue.** A path payment's result lists every claim atom, and each one says whether it consumed an `order_book` offer or a `liquidity_pool`. The receipt therefore records exactly which venues filled the payment, which Horizon's path endpoint cannot tell in advance (question 3).
- **Network is part of the quote.** `network` is inside the hashed quote body, and the transaction's network passphrase is checked against it. A testnet quote cannot be settled on mainnet, and the reverse is also refused.
- **End-to-end on testnet (2026-12-21):**
  - Settlement `f6628689…162a1d`, ledger 6372553: 500 XLM → exactly 100 PFUSD. `MEMO_HASH` equals the quote hash, the envelope matches the quote, and the price deviated 0 bps from the quote.
  - Deliberate failure `4ea8245e…2ee4db0`, ledger 6372554: `PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST`. The receipt explains it and points to the pre-flight check `DEST_TRUSTLINE`, which had already reported FAIL in that quote.
- **`TRY_AGAIN_LATER` reproduced.** The behaviour from Phase 1 happened again: path payments that would fail with `UNDERFUNDED` or `TOO_FEW_OFFERS` never enter a ledger. `NO_TRUST` and `LINE_FULL` failures do enter one. The submit logic handles this case correctly: it polls by hash, never resubmits, and reports `EXPIRED` once a ledger has closed after `maxTime`.

## Phase 4 decisions

- **Store: Node's built-in `node:sqlite`.** It needs no native build step (no better-sqlite3), so the Docker image stays simple. It is still marked experimental in Node 22. The store is small, sits behind `src/store/db.ts`, and could be swapped if needed.
- **`POST /quote` refuses `sendMax`, `destMin`, `path` and `slippageBps`** with a 400, before any Horizon call. A caller cannot weaken the bound; it always comes from measured depth.
- **`/receipt/:txHash` works for transactions it has never seen.** It reads the tx from the chain, takes the quote hash from `MEMO_HASH`, and looks the quote up by that hash. A tx without `MEMO_HASH`, or with an unknown hash, gets a 404 that says which of the two it was.
- **A tx past `maxTime` is never posted.** Core would reject it with `tx_too_late`, so `/settle` returns `EXPIRED` straight away (after one by-hash check that it did not already land).
- **Signing stays with the payer.** The server builds nothing it signs: `/settle` takes a signed envelope and verifies it field-by-field against the stored quote before submitting.
- **API e2e on testnet (2026-12-21 UTC):** `POST /quote` → local signing → `POST /settle` settled `32f15f6f…26d33f`: 125 XLM → 25 PFUSD, `memoHashMatches` and `txMatchesQuote` both true, 0 bps deviation.

## Phase 6 findings

- **`OFFER_CROSS_SELF` on chain.** A payer with an offer selling PFUSD @ 4.95 XLM, between a maker's 4.9 and 5.0 levels, sent a direct 10 PFUSD path payment. It failed with `PATH_PAYMENT_STRICT_RECEIVE_OFFER_CROSS_SELF` (`229d6a5e…`). The official guide gives two workarounds (split the payment, or keep own offers off the top of the book) and does not say how to split. Pathfy's split, verified on testnet as `156a6b5e…`, works like this:
  - Leg 1 takes the amount that fits in front of the payer's own offer, divided by a 1.1 margin: 4.5454545 PFUSD over the direct book.
  - Leg 2 takes the rest, 5.4545455 PFUSD, over XLM → PFEUR → PFUSD, which shares no hop with leg 1.
  - Both legs go in one transaction, so it is atomic, with a single `MEMO_HASH`. The receipt checks each leg against its own `sendMax`.
- **Horizon lists only the cheapest path here.** For XLM → PFUSD, `/paths/strict-receive` returned only the direct path, both for the full 10 and for 5.45, even though XLM → PFEUR → PFUSD could fill 5.45. Pathfy therefore composes second-leg candidates itself: the destination asset's other markets (what its offers are bought with, and its pool pairs), then Horizon for `source → X`, then the direct `X → destination` book.
- **`OVER_SENDMAX` does not reach a ledger on testnet either.** A payment whose price had moved past `sendMax` got `TRY_AGAIN_LATER` from `POST /transactions_async`, like `UNDERFUNDED` and `TOO_FEW_OFFERS` in Phase 1. In the watch scenario, the signed transaction ended `EXPIRED`. For a sender this is a 504 and a wait, which is why the watch warns *before* signing.
- **Watch scenario (testnet).** A quote of 10 PFUSD for 50 XLM, with `sendMax` 50.125 (DEEP, 25 bps), read `HOLDS`. The maker then pulled the 5.0 offer, and one ledger later the watch read `BREACHED`: the cost was now 53, 24× the slippage allowance. The log is in `data/e2e/watch-log.json`.
- **Strict send on testnet.** `dfbfecdc…`: exactly 50 XLM spent, 10 PFUSD delivered against a `destMin` of 9.975, memo and envelope matching.
- **SEP-29.** The spec allows the quote to be bound by record when the memo field is taken. With `destMemo`, the transaction carries `MEMO_ID`/`MEMO_TEXT`. `txMismatches` checks every field, including that memo, against the stored quote. `/receipt/:txHash` finds the quote by memo, source account and network, then requires the envelope to match it. Testnet: `b18ef9f0…`, `MEMO_ID 4242`, to an account with `config.memo_required = 1`.
