# Demo video: script and narration

About 3 minutes. Two windows: a terminal and the explorer at <http://localhost:3000>.

**Before recording:**

```bash
docker compose up --build                    # or: npm run serve
npx tsx scripts/testnet-setup.ts             # once, if .pathfy/testnet.json is missing
```

**Record:**

```bash
npx tsx scripts/demo-video.ts --pause        # Enter moves to the next step
```

Every run makes a new shop account and new transactions, so nothing is replayed. Testnet is written; mainnet is only read (step 5).

---

### 1. Problem · 0:00–0:25

**Screen:** step 1. A direct path payment of 100 PFUSD, paid in XLM. Horizon answers `400 Transaction Failed` with `op_no_trust`.

> A customer pays a shop 100 dollars in a stablecoin, and pays in XLM. Stellar converts it on the way, in one path payment. Here it fails: `op_no_trust`. That is all the sender gets. The fee is spent, and nothing says what to do next.

### 2. Pre-flight · 0:25–1:00

**Screen:** step 2. Every check, one per result code, with what it read from the ledger. `DEST_TRUSTLINE` is FAIL with the remedy. The verdict is `WILL_FAIL`.

> Same payment, but asked to Pathfy first. A path payment has 12 ways to fail. Pathfy has a check for each, and each check reads the ledger: trustlines, authorization, balances net of reserves and liabilities, issuers, the payer's own offers, path depth. One fails: the shop has no trustline for PFUSD. Pathfy says so, and says how to fix it, before any fee is spent.

### 3. Settlement · 1:00–1:40

**Screen:** step 3. The shop adds the trustline. The quote: 14/14 checks, DEEP, `sendMax` +25 bps, valid for 60 s, the hash, `WILL_SETTLE`. Then `submit SUCCESS` and the receipt: 500 XLM paid, exactly 100 PFUSD delivered, 0 bps deviation.

> The shop adds the trustline. Now the quote says `WILL_SETTLE`. The bound is computed from measured depth; the caller cannot set it. The customer signs on their side, and Pathfy never holds a key. One transaction: XLM leaves the customer, exactly 100 PFUSD arrives at the shop. Nobody prefunded anything.

### 4. Proof · 1:40–2:15 (take your time here)

**Screen:** step 4. Two commands, both printing the same 64 hex characters. Then switch to the explorer and paste the tx hash: the "Which quote did this payment execute?" card with three green "yes" marks.

> Which quote did this payment execute? The answer is on-chain. The first command reads the transaction's memo straight from Horizon. The second hashes the quote JSON with `jq` and `shasum`, with no Pathfy code involved. They are the same 32 bytes. The memo is the quote's SHA-256, and the transaction expires when the quote does. That is provenance with no smart contract.

### 5. AT_RISK · 2:15–2:45

**Screen:** step 5. BTC → 1,000 USDC on mainnet, read-only. Three measured paths, all THIN. `PATH_DEPTH` is WARN, the bound is 200 bps, and the verdict is `AT_RISK`.

> On mainnet, read-only: 1,000 USDC paid in bitcoin. Horizon's cheapest path is not the safest path. Pathfy measures every hop, on the order book and the pools. Here even the best path has half the depth the payment needs, so the bound widens to 200 basis points and the verdict is `AT_RISK`, before anyone sends anything.

### 6. Corridor map · 2:45–3:00

**Screen:** the explorer home page and its corridor depth map.

> And this is mainnet, measured: which pairs are really deep, and at what size. 13 of 14 corridors carry a thousand dollars safely. Pathfy tells you which ones before you commit money.

---

**If there is time (optional, about 30 s):** the split receipt `156a6b5e…` in the explorer. The naive payment failed with `OFFER_CROSS_SELF` because the payer's own offer was in the way. Pathfy split it into two legs in one atomic transaction, and it settled.
