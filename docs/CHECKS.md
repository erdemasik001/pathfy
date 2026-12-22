# Pre-flight checks

A path payment can end in 13 result codes. One is `SUCCESS`; the other 12 are failures. Strict send has the same codes, except `UNDER_DESTMIN` replaces `OVER_SENDMAX`. Pathfy closes every failure code before the payment is sent. Each one is closed by either:

- a **check**: a fact read from the ledger right now, or
- a **bound**: a limit Pathfy computes and writes into the transaction, so a worse outcome cannot settle.

No input is taken on trust. `sendMax`, `destMin` and the path are never accepted from the caller (`POST /quote` refuses them with a 400). Trustlines, balances, liabilities, issuers and offers are always read from Horizon.

Sources: [strict receive result codes](https://developers.stellar.org/docs/data/apis/horizon/api-reference/errors/result-codes/operation-specific/path-payment-strict-receive), [strict send result codes](https://developers.stellar.org/docs/data/apis/horizon/api-reference/errors/result-codes/operation-specific/path-payment-strict-send), [path payments guide](https://developers.stellar.org/docs/build/guides/transactions/path-payments).

## The table

The `PATH_PAYMENT_STRICT_RECEIVE_` / `PATH_PAYMENT_STRICT_SEND_` prefix is left out of the code column.

| # | Result code | Check id | What Pathfy reads or computes | FAIL when | Code |
| --- | --- | --- | --- | --- | --- |
| 1 | `SUCCESS` | — | — | — | — |
| 2 | `MALFORMED` | `INPUT_VALID` | The request itself (no network call): asset codes and issuers, amount > 0 with at most 7 decimals and within int64, at most 5 intermediate assets (XDR `path<5>`). | Any field is invalid. A malformed request gets no quote at all (HTTP 400). | `preflight/checks/malformed.ts` |
| 3 | `UNDERFUNDED` | `SRC_BALANCE` | The source balance, minus the minimum balance `(2 + subentries + sponsoring − sponsored) × base reserve`, minus selling liabilities, minus the fee cap. For a credit asset, the XLM fee is checked separately. Compared with `sendMax` (or `sendAmount`). | Available < amount needed. | `preflight/checks/source.ts` |
| 4 | `SRC_NO_TRUST` | `SRC_TRUSTLINE` | Whether the source account has a balance entry for the send asset. XLM needs no trustline, and an issuer sending its own asset needs none either. | No trustline, or no source account. | `preflight/checks/source.ts` |
| 5 | `SRC_NOT_AUTHORIZED` | `SRC_AUTHORIZED` | The trustline's `is_authorized` flag, plus the issuer's `auth_required` flag as evidence. | The trustline is not authorized. | `preflight/checks/source.ts` |
| 6 | `NO_DESTINATION` | `DEST_EXISTS` | `GET /accounts/{destination}`. | 404. The remedy is `CreateAccount` first. | `preflight/checks/destination.ts` |
| 7 | `NO_TRUST` | `DEST_TRUSTLINE` | Whether the destination has a balance entry for the destination asset. XLM and an issuer receiving its own asset need none. | No trustline. This is the most common real-world failure. | `preflight/checks/destination.ts` |
| 8 | `NOT_AUTHORIZED` | `DEST_AUTHORIZED` | The destination trustline's `is_authorized` flag. | The trustline is not authorized. | `preflight/checks/destination.ts` |
| 9 | `LINE_FULL` | `DEST_LINE_CAPACITY` | `limit − balance − buying_liabilities`. | Room < amount delivered. | `preflight/checks/destination.ts` |
| 10 | `NO_ISSUER` | `ISSUERS_EXIST` | The issuer account of **every** asset: source, destination and each intermediate hop. | Any issuer account is missing. | `preflight/checks/path.ts` |
| 11 | `TOO_FEW_OFFERS` | `PATH_EXISTS` | `GET /paths/strict-receive` or `/paths/strict-send`. Paths with more than 5 intermediate assets are dropped. | No usable path. | `preflight/checks/path.ts` |
| 12 | `OFFER_CROSS_SELF` | `NO_SELF_CROSS` | The source's own open offers (`GET /accounts/{id}/offers`), compared with each hop and with how far into the book the payment is expected to reach. | An own offer sits within the expected reach of a hop. It is a WARN if the offer is on that hop but beyond the expected reach. The remedies are the two workarounds from the official guide: split the payment, or move the offer away from the top of the book. Pathfy applies the first one itself when it can: a path without own offers if one is not THIN, otherwise a two-leg split in one transaction (the check then PASSes and its evidence lists the legs). | `preflight/checks/selfcross.ts` |
| 13 | `OVER_SENDMAX` (receive) / `UNDER_DESTMIN` (send) | `SEND_MAX_BOUND` / `DEST_MIN_BOUND` | **Bound.** `sendMax = quoted source × (1 + slippage)`, rounded up to the stroop. `destMin = quoted destination × (1 − slippage)`, rounded down. Slippage comes from the measured depth: 25 / 50 / 200 bps for DEEP / ADEQUATE / THIN. | The chain enforces the bound. If prices move further than the bound, the payment fails instead of overpaying. | `preflight/checks/bounds.ts`, `quote/depth.ts` |

### Two more checks with no result code

| Check id | What it reads | Effect |
| --- | --- | --- |
| `PATH_DEPTH` | Every hop's order book asks within best price × 1.02, plus classic liquidity pool reserves (x·y=k, 30 bp fee). From these it computes the headroom ratio = depth ÷ need on the thinnest hop. | THIN (< 1.5×) → **WARN**, verdict `AT_RISK`, slippage 200 bps. This check guards the bound in row 13. A THIN path is the one where `OVER_SENDMAX` actually happens. |
| `DEST_MEMO_POLICY` | SEP-29 `config.memo_required` on the destination. | WARN when the destination requires a memo and the caller gave none: `MEMO_HASH` satisfies SEP-29, but an exchange that credits deposits by `MEMO_ID` would not recognise it. PASS with `destMemo`: the transaction carries the recipient's memo, and the quote is bound by record. |

## Order

The checks run in the order the spec asks for. Checks that eliminate a payment early come first.

1. `INPUT_VALID` (no network call)
2. `DEST_EXISTS` → `DEST_TRUSTLINE` → `DEST_AUTHORIZED` → `DEST_LINE_CAPACITY`
3. `SRC_TRUSTLINE` → `SRC_AUTHORIZED` → `SRC_BALANCE`
4. `PATH_EXISTS` → `ISSUERS_EXIST`
5. `NO_SELF_CROSS`
6. `SEND_MAX_BOUND` / `DEST_MIN_BOUND`, then `PATH_DEPTH`
7. `DEST_MEMO_POLICY`

A check whose input is missing is `SKIPPED`, not `PASS`. For example, the trustline check is skipped when the destination does not exist. The quote shows every check with its evidence, in the CLI and on the explorer's quote page.

## Verdict

| Verdict | Rule |
| --- | --- |
| `WILL_FAIL` | Any check is `FAIL`. Pathfy refuses to build the transaction unless the caller opts in explicitly; the demo does this to show the failure. |
| `AT_RISK` | No `FAIL`, at least one `WARN`. Usually a THIN path, so the payment carries 200 bps of slippage. |
| `WILL_SETTLE` | No `FAIL` and no `WARN` (`src/preflight/verdict.ts`). |

## After the payment: explain

If a payment does fail, `explain` turns the result code into a cause and a remedy. It also names the check above that would have caught it, so the receipt can show what pre-flight said beforehand:

```bash
npx tsx src/cli.ts explain op_no_trust
npx tsx src/cli.ts explain PATH_PAYMENT_STRICT_SEND_UNDER_DESTMIN
```

It also covers the tx-level codes a quote's transaction can hit: `tx_too_late`, `tx_bad_seq`, `tx_insufficient_fee`, `tx_insufficient_balance`, `tx_bad_auth` and `tx_no_source_account`.

## Evidence

**Unit tests.** `test/preflight-checks.test.ts` has one `describe` block per row, named `<RESULT CODE> → <CHECK ID>`. The blocks cover the edge cases above: liabilities, sponsorship, the issuer as source or destination, intermediate issuers, the 5-hop limit, and the reach of an own offer. They all run on fixtures; CI never reaches Horizon.

**Testnet.** `scripts/testnet-scenarios.ts` builds each failure state on testnet, runs pre-flight, then submits anyway and compares the prediction with the chain. Results are in `data/testnet-scenarios.json`:

| Scenario | Pathfy predicted | Chain returned |
| --- | --- | --- |
| Recipient has no trustline | `NO_TRUST` | `NO_TRUST` ([d817e0a7…](https://stellar.expert/explorer/testnet/tx/d817e0a78c689337ab5e9f6954df61b2fb06a7abe67ed8b4bf050d2bdc236650)) |
| Recipient trustline limit 10 | `LINE_FULL` | `LINE_FULL` ([eb115fa6…](https://stellar.expert/explorer/testnet/tx/eb115fa6808ce237069244478c71d34921498feee9cac728be2955918bd0a895)) |
| Payer holds 5 XLM | `UNDERFUNDED` | never entered a ledger (see below) |
| Asset with no market | `TOO_FEW_OFFERS` | never entered a ledger (see below) |
| Everything in order | `SUCCESS` | `SUCCESS` ([2b7efc97…](https://stellar.expert/explorer/testnet/tx/2b7efc9791045cd469b8bfe591ef2d6e85449852605ca089d1ac52f925737d1f)) |

On testnet, path payments that would fail with `UNDERFUNDED` or `TOO_FEW_OFFERS` never enter a ledger: Horizon answers 504 and `TRY_AGAIN_LATER`. So the chain gives no result code to compare with for those two. See `docs/FINDINGS.md`.

**Phase 6, testnet:**

| Scenario | Pathfy | Chain |
| --- | --- | --- |
| Payer has its own offer inside the direct book; naive direct payment | (control, not quoted) | `OFFER_CROSS_SELF` ([229d6a5e…](https://stellar.expert/explorer/testnet/tx/229d6a5e608eddd96a259ba03dd462ff63a681f1c625fa24b49db167ffe1994e)) |
| Same payment, quoted by Pathfy | split into 2 legs, `WILL_SETTLE` | `SUCCESS`, both legs within their bounds ([156a6b5e…](https://stellar.expert/explorer/testnet/tx/156a6b5e95430bffcfa752cd17c63b39e77cf9b25ac3f9e769c7ba8f53809bde)) |
| Recipient requires a memo, no `destMemo` | `DEST_MEMO_POLICY` WARN, `AT_RISK` | (not sent) |
| Same recipient with `destMemo` id 4242 | `WILL_SETTLE` | `SUCCESS`, `MEMO_ID 4242` ([b18ef9f0…](https://stellar.expert/explorer/testnet/tx/b18ef9f09b646a11c2dced74e422a2cb92e45bd19cd6a303dc27531f1dbda8cc)) |
| Strict send, 50 XLM | `destMin` 9.975 PFUSD | `SUCCESS`, 10 PFUSD ([dfbfecdc…](https://stellar.expert/explorer/testnet/tx/dfbfecdcf4ec9134ab542e4f41d2732b76103777dd5989548652aded64108d5b)) |
| Cheapest offer pulled while the quote was open | watch `HOLDS` → `BREACHED` (50 → 53 XLM vs `sendMax` 50.125) | the signed transaction never entered a ledger (`TRY_AGAIN_LATER`) |
