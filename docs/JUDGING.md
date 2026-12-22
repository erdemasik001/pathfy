# Judging criteria → Pathfy

| Criterion | Weight | Where to look |
| --- | --- | --- |
| Working product | 30% | [JUDGE.md](../JUDGE.md) · seven reference testnet transactions · `docker compose up` |
| Innovation | 25% | [docs/CHECKS.md](CHECKS.md) · `MEMO_HASH` provenance · depth-scored path choice |
| Market fit | 25% | Prefunding and atomic settlement, below |
| Code quality | 20% | 180+ fixture tests · CI with no network · module layout in the [README](../README.md) |

## Working product (30%)

- **Testnet end-to-end, verifiable on-chain.** The flow is quote → signed transaction → settlement → receipt, and it runs both from the CLI (`f6628689…`) and through the REST API (`32f15f6f…`). There is also a deliberate failure (`4ea8245e…`): the chain's `NO_TRUST` is explained and matched to the pre-flight check that predicted it. Hashes and links are in [JUDGE.md](../JUDGE.md).
- **Beyond the base flow, also on testnet:**
  - an automatic two-leg split that settled where the naive payment failed with `OFFER_CROSS_SELF` (`156a6b5e…` vs `229d6a5e…`);
  - a strict-send settlement (`dfbfecdc…`);
  - a payment to a SEP-29 memo-required account with `MEMO_ID` (`b18ef9f0…`).
- **One command.** `docker compose up --build` serves the API and the explorer. At start-up the reference receipts are rebuilt from Horizon, not loaded from files.
- **Reproducible.** `docker compose run --rm demo` creates fresh testnet accounts and settles again through the API, so the demo survives a testnet reset.
- **Proof needs no Pathfy code.** The transaction memo from Horizon and the quote JSON hashed with `jq` give the same SHA-256 ([JUDGE.md](../JUDGE.md) §3).
- **Mainnet read-only.** Quotes run on real mainnet liquidity, for example XLM→USDC, USDC→EURC and BTC→USDC at USD 1,000. They read Horizon and never write.

## Innovation (25%)

- **Every failure mode is covered before sending.** All 12 failure codes of a path payment are closed in advance: 11 by a check against the ledger, `OVER_SENDMAX` / `UNDER_DESTMIN` by a bound. The checks take the details that integrations usually miss into account: selling and buying liabilities, sponsorship in the minimum balance, issuers of intermediate hops, the payer's own offers crossing the path, and the XDR `path<5>` limit ([CHECKS.md](CHECKS.md)).
- **Provenance without a contract.** The quote's canonical SHA-256 is the transaction's `MEMO_HASH`, and the transaction's `maxTime` equals the quote's `validUntil`. A payment therefore carries, on-chain, which quote it executed, and it cannot run after that quote expires. No smart contract is involved.
- **The cheapest path is not the safest.** Phase 0 found that Horizon's cheapest mainnet path is often a single thin offer. One example was 25% cheaper than the direct book, with 0.4× headroom. Pathfy measures every hop on both the order book and the liquidity pools. It drops thin paths and picks the lowest *committed* bound ([CORRIDORS.md](CORRIDORS.md), Finding 1).
- **It fixes `OFFER_CROSS_SELF`, not just flags it.** The official guide says to split the payment but not how. Pathfy does the following:
  - computes how much fits in front of the payer's own offer;
  - finds a second path sharing no hop with the first, composing it itself when Horizon lists only the cheapest path;
  - sends both legs as one atomic transaction under one `MEMO_HASH`.

  On testnet the naive payment failed and the split one settled ([FINDINGS.md](FINDINGS.md), Phase 6).
- **The quote is watched while it is open.** `GET /quote/:id/watch` re-prices the quoted path against the current ledger before signing. On testnet it turned from `HOLDS` to `BREACHED` one ledger after the cheapest offer was pulled. Testnet never let the resulting `OVER_SENDMAX` transaction into a ledger: the sender would only have seen a 504 and a wait.
- **The receipt names the venue.** Horizon's path endpoint cannot say in advance whether a pool or the order book will fill a payment. The receipt reads it from the transaction result, claim atom by claim atom.
- **Positioning.** Here is how the author's survey of the Full Orbit submissions (December 2026; numbers not independently re-counted here) positions Pathfy. It found 814 repositories. None of them made path payment its main idea, none built on classic liquidity pools, and most of the agent-payment projects are HTTP 402 wrappers that would run on any chain. The four earlier ecosystem projects that touch path payments are listed in the table below.

  | Project | What it does |
  | --- | --- |
  | [Stellar-Path-Finder](https://github.com/ShippedLabs/Stellar-Path-Finder) | Compares routes; does not execute |
  | [routepay](https://github.com/MooreTheAnalyst/routepay) | Routes path payments; no pre-flight and no receipt |
  | [lumina](https://github.com/Itodo-S/lumina) | Cross-border payments; no failure taxonomy |
  | [kopesha/stellar](https://github.com/kopesha/stellar) | Helper library |

## Market fit (25%)

The [Meridian 2026 institutional briefing](https://stellar.org/blog/foundation-news/meridian-2026-institutional-briefing) from SDF ends with four questions for institutions. One of them is *"How much do we prefund in each payment corridor today?"*, attributed to Arf. Speakers quoted in the briefing:

- **Arf.** A remittance firm taking in USD 1M a day has to keep several million prefunded at the destination.
- **Movantis CRO Robert Gatto.** Remittances are prefunded today. The main gain from stablecoin settlement would be not having to prefund over long weekends and holidays.
- **RedStone's Marcin Kazmierczak.** The median redemption took more than a day.

How Pathfy addresses these:

- **Atomic settlement.** A path payment converts and delivers in one transaction, so the receiving side holds no prefunded float for that leg.
- **Answers before committing money.** Pathfy says whether a corridor can carry a payment of a given size *right now*, with what margin, and why it would fail. The corridor map ([CORRIDORS.md](CORRIDORS.md)) gives that answer per corridor and size on mainnet: 13 of 14 measured corridors are DEEP or ADEQUATE at USD 1,000.
- **A checkable record.** Each payment carries its quote hash, so the payment is tied to its quote for reconciliation and audit.

## Code quality (20%)

- **Tests.** 180+ vitest tests. There is one `describe` block per result code, named `<CODE> → <CHECK>`. The suite also tests deterministic canonical hashing, the 504 path of submit (poll, never resubmit, `EXPIRED` only after a ledger past `maxTime`), and receipts decoded from **real testnet transactions** captured as fixtures (including the two-operation split, strict send and `MEMO_ID` transactions).
- **CI** ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) runs typecheck, tests and build, and never reaches Horizon.
- **Module boundaries.** `horizon/` (I/O) → `preflight/` (pure checks over a snapshot) → `quote/` → `settle/` → `receipt/`. The checks are pure functions of a ledger snapshot, so each is tested without a network.
- **Nothing is taken on trust.** `sendMax`, `destMin` and the path are never accepted from the caller. A signed envelope is compared field by field with the quote before it is submitted.
- **Findings are written down** with evidence: [FINDINGS.md](FINDINGS.md) and [CORRIDORS.md](CORRIDORS.md). That includes what did not work, such as testnet never landing `UNDERFUNDED` transactions.
