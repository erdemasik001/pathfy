# Pathfy

**Pathfy proves, before a payment is sent, that a Stellar path payment will settle. Afterwards it proves on-chain which quote the payment executed.**

**Live demo: <https://pathfy-smoky.vercel.app>**

This could only be built on Stellar: there, an atomic multi-asset conversion is a *protocol operation*. On an EVM chain the same payment needs a DEX contract, a router, slippage protection, MEV protection and an approve flow. On Stellar it is one operation, `PathPaymentStrictReceive` or `PathPaymentStrictSend`:

- it routes through up to 5 intermediate assets;
- it uses SDEX order books and liquidity pools together;
- it either delivers the exact amount or fails as a whole, so it never half-settles.

Pathfy uses only that native operation: no smart contract, no bridge, no oracle.

What the operation does not do is say *in advance* whether it will work. It can end in 13 result codes. Wallets usually find out which one only after the payment fails. Pathfy closes each failure code before sending, either with a check against the ledger or with a bound written into the transaction:

```
$ pathfy check --network testnet --from GAXQ…PULU --to GCMQ…UDQ7 --dest-asset PFUSD:GATB…LUJJ --dest-amount 100
✓ PASS    DEST_EXISTS         PATH_PAYMENT_STRICT_RECEIVE_NO_DESTINATION
           account GCMQ…UDQ7 exists
✗ FAIL    DEST_TRUSTLINE      PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST
           destination has no PFUSD:GATB…LUJJ trustline (1 balance lines read)
           → The recipient must open a PFUSD trustline (ChangeTrust to PFUSD:GATB…) before it can be paid.
✓ PASS    SRC_BALANCE         PATH_PAYMENT_STRICT_RECEIVE_UNDERFUNDED
           available = XLM 7829.9997900 − min balance 1.0000000 ((2 + 0 subentries) × 0.5000000)
                       − selling_liabilities 0.0000000 − fee cap 0.0100000 = 7828.9897900; needs 502.5000000
…
VERDICT  WILL_FAIL
```

Then it binds the quote to the transaction. The transaction's `MEMO_HASH` is the SHA-256 of the quote. Anyone holding the quote JSON and the transaction hash can check which quote a payment executed, with `curl`, `jq` and `shasum` alone (see [JUDGE.md](JUDGE.md)).

**Judges: start at [JUDGE.md](JUDGE.md).** It takes one command and has reference transactions on testnet.

## How it works

```
 request ─▶ pre-flight ─▶ depth ─▶ quote ─────────▶ tx ──────────▶ submit ──────▶ receipt
            12 checks     per hop   sendMax/destMin   MEMO_HASH =     504 → poll     read from chain:
            against the   books +   from depth,       quote hash,     by hash,       fills, amounts,
            ledger        pools     60 s validity,    maxTime =       never          memo ↔ quote,
                                    canonical hash    validUntil      resubmit       deviation
```

1. **Pre-flight.** There is a check for each failure code. Each check reads the ledger: trustlines, authorization flags, balances net of reserve and liabilities, issuers on every hop, the payer's own offers, path existence and hop count. The full table is in [docs/CHECKS.md](docs/CHECKS.md).
2. **Depth.** Horizon's path endpoint returns the *cheapest* path, and on mainnet that is often a thin one. We measured one 25% cheaper than the direct USDC book with only 0.4× headroom ([docs/CORRIDORS.md](docs/CORRIDORS.md)). So Pathfy measures every candidate hop on both the order book and the liquidity pools. It drops thin paths, then picks the lowest *committed* bound.
3. **Bound.** `sendMax` (strict receive) or `destMin` (strict send) comes from the measured depth: 25 bps for DEEP, 50 for ADEQUATE, 200 for THIN (THIN also gives the verdict `AT_RISK`). The caller cannot supply it.
4. **Quote.** The quote holds the path, the bound, every check with its evidence, and the depth. Its canonical hash is SHA-256 over the quote JSON with sorted keys, no whitespace, numbers written as strings, and `id` and `canonicalHash` left out. It is valid for 60 s, and the transaction's `timebounds.maxTime` is exactly `validUntil`, so a stale quote cannot be executed.
5. **Settle.** The payer signs; Pathfy never holds keys. Pathfy checks the signed envelope field by field against the quote, then submits it. On a 504 it polls by hash and never resubmits. A transaction is declared dead only once a ledger has closed after `maxTime`.
6. **Receipt.** The receipt is built from the transaction result on-chain: every fill, which says whether an order book offer or a liquidity pool was consumed, plus the actual amounts. It reports:
   - whether the memo matches the quote;
   - whether the envelope matches the quote;
   - whether the payment stayed within the bound, and the deviation in bps.

   A failed payment gets a plain-language cause, a remedy, and the pre-flight check that predicted it.

Four cases get their own handling:

- **The payer's own offer would be crossed (`OFFER_CROSS_SELF`).** Path payments may not consume an offer of the source account. Pathfy first prefers a path that avoids the payer's offers, if one is not THIN. If the crossing path is the only usable one, Pathfy splits the payment into two path payments in **one atomic transaction**. Leg 1 takes the amount that fits in front of the payer's own offer, with a 10% margin. Leg 2 takes the rest over a path that shares no hop with leg 1. Each leg has its own `sendMax`. On testnet the naive payment failed with `OFFER_CROSS_SELF`, and the split one settled (see [JUDGE.md](JUDGE.md)).
- **Strict send.** `sendAmount` instead of `destAmount`: the payer spends exactly that much, and the recipient gets at least `destMin`.
- **The quote while it is open.** `GET /quote/:id/watch`, `pathfy watch` and the explorer's quote page re-price the quoted path against the current ledger. The answer is one of `HOLDS`, `AT_RISK`, `BREACHED` (the payment would now fail with `OVER_SENDMAX` / `UNDER_DESTMIN`), `PATH_GONE` or `EXPIRED`.
- **A recipient that needs its own memo (SEP-29, exchange deposits).** Pass `destMemo` (`{"type":"id","value":"4242"}` or text). The transaction carries that memo instead of `MEMO_HASH`. The quote is then tied to the transaction by Pathfy's stored record: every field of the transaction must equal the quote, and the receipt says `binding: QUOTE_RECORD`.

### Thresholds, and why

| | Value | Reason |
| --- | --- | --- |
| DEEP | headroom ≥ 5×, 25 bps | The spec started at 10 bps. In Phase 0 the price drifted up to 13.6 bps within ~1.5 min on DEEP corridors, so 10 bps would fail honest payments. |
| ADEQUATE | 1.5–5×, 50 bps | Kept. The drift observed over ~1.5 min was at most 13.9 bps. |
| THIN | < 1.5×, 200 bps, `AT_RISK` | 200 bps equals the 2% band in which depth is measured. It is a margin, not a guarantee: thin paths drifted up to 1,120 bps within ~1.5 min, so THIN also raises `AT_RISK`. |
| Validity | 60 s | About 10 ledgers. Over ~1.5 min, DEEP corridors drifted at most 13.6 bps, inside the 25 bps bound; over 30 min the drift reached 198 bps. A quote must therefore be short-lived. |

Measurement method and raw data: [docs/CORRIDORS.md](docs/CORRIDORS.md). The open questions, and what we found out about each, are in [docs/FINDINGS.md](docs/FINDINGS.md).

## Run it

### Live demo

<https://pathfy-smoky.vercel.app> needs no install. It runs the same code on Vercel, with two differences: there is no persistent disk, so a new quote's link stops working after a while, and the reference receipts are loaded from `data/e2e` instead of being rebuilt from Horizon at start. Use Docker to see them read from the chain.

### Docker

```bash
docker compose up --build
```

Open <http://localhost:3000>.

### Locally (Node 22)

```bash
npm ci
npm test          # 150+ tests, fixtures only, no network
npm run serve     # API + explorer on :3000
```

### CLI

```bash
npx tsx src/cli.ts check   --network mainnet --from G… --to G… --dest-asset USDC:GA5Z… --dest-amount 100
npx tsx src/cli.ts quote   --network testnet --from G… --to G… --dest-asset CODE:ISSUER --dest-amount 25 --out q.json
npx tsx src/cli.ts tx      --quote q.json                      # unsigned XDR; sign it with your own wallet
npx tsx src/cli.ts submit  --quote q.json --xdr <signed XDR>
npx tsx src/cli.ts watch   --quote q.json --every 5            # does the bound still hold? (read-only)
npx tsx src/cli.ts receipt <txHash> --quote q.json            # read-only verification
npx tsx src/cli.ts explain op_no_trust
```

### REST API

| Method | Path | |
| --- | --- | --- |
| `POST` | `/quote` | Body: `from`, `to`, `destAsset`, `destAmount` or `sendAmount`; optional `sourceAsset` (default XLM), `network` (default `testnet`) and `destMemo` (`{type: "id" \| "text", value}`). Supplying `sendMax`, `destMin`, `path` or `slippageBps` is rejected. |
| `GET` | `/quote/:id` | The quote and the transactions that settled it. |
| `GET` | `/quote/:id/watch` | Re-prices the quoted path(s) against the current ledger: `HOLDS`, `AT_RISK`, `BREACHED`, `PATH_GONE` or `EXPIRED`. |
| `POST` | `/settle` | `{ quoteId, xdr }`. The signed envelope must match the stored quote field by field. Testnet only: a mainnet quote gets 403. |
| `GET` | `/receipt/:txHash` | Works for transactions this server never saw. It finds the quote through the transaction's `MEMO_HASH`, or through the stored record for a recipient memo. |
| `GET` | `/corridors` | Mainnet corridor depth map. |
| `GET` | `/explain/:code` | Cause and remedy for a result code. |
| `GET` | `/health`, `/metrics` | Prometheus text format. |

Explorer pages: `/` (a form that checks a payment, on-chain proofs, corridor map, recent quotes and receipts), `/quotes/:id`, `/receipts/:txHash`, and `/search?q=` (accepts a tx hash, a quote hash or a quote id).

### Configuration

| Env | Default | |
| --- | --- | --- |
| `PORT` | `3000` | |
| `PATHFY_DB` | `data/pathfy.sqlite` | SQLite through Node's built-in `node:sqlite`. |
| `PATHFY_NETWORKS` | `testnet,mainnet` | Mainnet is **read-only**: paths, order books and accounts. |
| `CORRIDOR_REFRESH_MIN` | `0` | Re-measure the mainnet corridors every N minutes. Each round costs about 185 Horizon requests. |

## Layout

```
src/
  horizon/     client (token-bucket rate limit, retries), accounts, paths, order books + pools
  preflight/   one module per group of checks; run.ts gathers the ledger snapshot, verdict.ts
  quote/       depth.ts (headroom, slippage), select.ts (path choice), split.ts (OFFER_CROSS_SELF), watch.ts, canonical.ts, build.ts
  settle/      transaction.ts (MEMO_HASH, timebounds, envelope ↔ quote), submit.ts (504 handling)
  receipt/     result.ts (XDR result → fills), verify.ts (receipt), explain.ts
  corridors/   Phase 0 mainnet measurement
  store/       SQLite
  api/         Fastify server, metrics
  explorer/    server-rendered HTML; works without client JS
public/        icons and font; credits in public/CREDITS.md
  cli.ts
scripts/       testnet setup, scenarios, end-to-end runs (split, strict send, watch, memo)
test/          vitest, fixtures from real testnet transactions
```

## Non-goals

- **No smart contracts.** The project deliberately uses classic rails. A transaction hash is the on-chain artifact.
- **No bridges, no cross-chain.**
- **No oracle.** Prices come only from Stellar's own order books and pools.
- **No market making.** Pathfy uses existing liquidity correctly; it does not provide any.
- **No custody.** The payer signs with their own key. The server only verifies and submits a signed envelope. The demo scripts sign locally, with testnet keys only.
- **No muxed contract (`W…`) destinations.** Muxed contract addresses (`W…`) can only be passed to contract functions that take a `MuxedAddress`. A path payment is a classic operation and cannot target one.

## Known limits

- **Watching is on request.** `watch` re-prices an open quote when it is called; it does not push alerts. Whatever the watch said, the bound is what protects the payer: if the price moves past it, the payment fails (`OVER_SENDMAX` / `UNDER_DESTMIN`) rather than overpaying.
- **The required-amount estimate is approximate.** Each hop's need is estimated from its best price. The median error against Horizon is 9 bps, with larger outliers on multi-hop paths ([CORRIDORS.md](docs/CORRIDORS.md), Finding 2).
- **The split covers strict receive with two legs.** Strict send with a crossing path still gets `WILL_FAIL` with the remedy. A split needs a second path that shares no hop with the first; if there is none, the quote stays `WILL_FAIL`.
- **Second paths are partly found by Pathfy.** On testnet Horizon listed only the cheapest path. Pathfy therefore also composes `source → X → destination` routes through the destination asset's other markets (its offers and pools), up to 5 of them.
- **A recipient memo moves the binding off-chain.** With `destMemo`, the chain no longer carries the quote hash. Anyone can still check the transaction against the published quote, but finding the quote needs Pathfy's record.
- **Three failure codes were not observed on chain.** On testnet, path payments that would fail with `UNDERFUNDED`, `TOO_FEW_OFFERS` or `OVER_SENDMAX` never entered a ledger (504, then `TRY_AGAIN_LATER`). Pathfy predicts both, and both are unit-tested, but we could not compare them with a real result code. `NO_TRUST`, `LINE_FULL` and `SUCCESS` matched the chain.
- **Fixed fee cap.** The cap is 100,000 stroops (0.01 XLM) per operation, as the submission FAQ recommends under surge pricing. A split transaction has two operations, so its cap is 0.02 XLM, and the balance check reserves that.
- **`node:sqlite` is experimental in Node 22.** The store sits behind one small module.
- **Testnet is reset periodically.** If the reference transactions in [JUDGE.md](JUDGE.md) are gone, `docker compose run --rm demo` makes fresh ones in about a minute.
- **The corridor map in the image is a 2026-12-21 snapshot** unless `CORRIDOR_REFRESH_MIN` is set.

## Docs

- [JUDGE.md](JUDGE.md): verify everything in a few minutes
- [docs/CHECKS.md](docs/CHECKS.md): the 13 result codes and the check or bound for each
- [docs/CORRIDORS.md](docs/CORRIDORS.md): mainnet liquidity measurement (Phase 0)
- [docs/FINDINGS.md](docs/FINDINGS.md): answered questions, design decisions, testnet observations
- [docs/JUDGING.md](docs/JUDGING.md): mapping to the judging criteria


## License

MIT, see [LICENSE](LICENSE).
