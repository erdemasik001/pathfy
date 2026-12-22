# JUDGE.md: verify Pathfy in a few minutes

You need Docker, plus `curl`, `jq` and `shasum` for step 3. Mainnet is only read. Every write happens on **testnet**.

## 1. Start it

```bash
git clone https://github.com/erdemasik001/pathfy.git && cd pathfy
docker compose up --build
```

The first build takes about a minute. When the server is ready it logs this line:

```
seeded 6 corridor rounds, 11 quotes, 6 receipts read from the chain (0 from cache); networks testnet, mainnet
```

**"read from the chain"** means each receipt below was rebuilt from Horizon when the server started. It was not loaded from a file.

Open **<http://localhost:3000>**.

## 2. Paste a transaction hash

Paste each hash into the search box at the top of the page.

| What | Testnet transaction |
| --- | --- |
| Settlement: 500 XLM → exactly 100 PFUSD | `f6628689f34a5016253b34c3524866038edf15def0185f3559a30c1357162a1d` |
| Settlement made through the REST API: 125 XLM → exactly 25 PFUSD | `32f15f6fb7b1fe39b9f602d53f8e96925e3d7eadcd8e75515f1a93ffdc26d33f` |
| Deliberate failure: recipient has no trustline | `4ea8245ef3093df14fe2f17ff5a0aaedbf054ad47f75a6a19bc3a86462ee4db0` |
| The payer's own offer was in the way, so Pathfy split the payment into two legs in one transaction | `156a6b5e95430bffcfa752cd17c63b39e77cf9b25ac3f9e769c7ba8f53809bde` |
| Strict send: exactly 50 XLM spent, at least `destMin` delivered | `dfbfecdcf4ec9134ab542e4f41d2732b76103777dd5989548652aded64108d5b` |
| Recipient requires a memo (SEP-29): pays with `MEMO_ID 4242`, bound by record | `b18ef9f09b646a11c2dced74e422a2cb92e45bd19cd6a303dc27531f1dbda8cc` |

For the split, compare it with `229d6a5e608eddd96a259ba03dd462ff63a681f1c625fa24b49db167ffe1994e`, the same payment sent naively as a single direct path payment. The chain rejected it with `OFFER_CROSS_SELF`.

On a **settlement** receipt, check:

- **Which quote did this payment execute?** The transaction's `MEMO_HASH` equals the quote's canonical hash. Three green "yes" marks: memo matches, quote JSON hashes to its hash, and the transaction fields equal the quote.
- **Quoted and settled:** the amount spent stays under `sendMax`, the amount delivered is exact, and the deviation is in bps.
- **Where the liquidity came from:** each offer or liquidity pool the payment consumed, read from the transaction result.
- **Open the quote** (link at the top right of that card): all pre-flight checks with the ledger evidence for each.

On the **failure** receipt, check:

- The chain returned `PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST`.
- Pathfy explains the cause and the remedy.
- It shows that the pre-flight check `DEST_TRUSTLINE` had already said **FAIL** in that quote, before the payment was sent. (The demo submits failing quotes on purpose; Pathfy refuses to build them otherwise.)

Each receipt page also links to stellar.expert, so you can see the same transaction in an explorer that is not ours.

## 3. Check the proof without Pathfy

The link between quote and payment needs no Pathfy code to check. First, read the memo straight from Horizon:

```bash
curl -s https://horizon-testnet.stellar.org/transactions/f6628689f34a5016253b34c3524866038edf15def0185f3559a30c1357162a1d \
  | jq -r .memo | base64 -d | xxd -p -c 32
```

It prints `9a276d1375c7a91e46f259c606b1a73e3005b6d12ff5562d1e4231eac1c0055c`.

Then hash the quote with `jq`. The canonical form is: drop `id` and `canonicalHash`, sort the keys, remove whitespace, and write numbers as strings.

```bash
jq -cjS 'del(.id,.canonicalHash) | walk(if type=="number" then tostring else . end)' data/e2e/settle.quote.json | shasum -a 256
```

It prints the same value. Change any field in the quote, such as `sendMax`, and the hash no longer matches.

## 4. Make a fresh settlement yourself (testnet, about 1 minute)

The SDF resets testnet from time to time. This step is also the fallback if the hashes in step 2 are gone. With the server still running:

```bash
docker compose run --rm demo
```

The demo does three things:

1. It creates throwaway testnet accounts with friendbot: an issuer, a market maker with an offer, a payer and recipients.
2. It goes through the REST API the way a wallet would: `POST /quote`, then sign locally (the key never reaches the server), then `POST /settle`.
3. It runs once successfully and once into a recipient that has no trustline.

It prints the new transaction hashes and explorer links. Paste those into the explorer as in step 2.

## 5. The rest

```bash
# Tests: 180+, all on fixtures, no network
docker compose run --rm pathfy npx vitest run

# Read-only mainnet quote: 1,000 USDC delivered, paid in XLM
docker compose run --rm pathfy npx tsx src/cli.ts quote --network mainnet \
  --from GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN \
  --to   GA2226DVH7XAGTRL7LELZ35V5QEAJDVQZLZOEKEIMXBGHB3CB5FCYYPH \
  --dest-asset USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN --dest-amount 1000

# A thin corridor: BTC → USDC comes back AT_RISK with a 200 bps bound
docker compose run --rm pathfy npx tsx src/cli.ts quote --network mainnet \
  --from GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM \
  --to   GA2226DVH7XAGTRL7LELZ35V5QEAJDVQZLZOEKEIMXBGHB3CB5FCYYPH \
  --source-asset BTC:GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM \
  --dest-asset USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN --dest-amount 1000

# The API rejects a caller-supplied bound
curl -s localhost:3000/quote -H 'content-type: application/json' \
  -d '{"from":"GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN","to":"GA2226DVH7XAGTRL7LELZ35V5QEAJDVQZLZOEKEIMXBGHB3CB5FCYYPH","destAsset":"native","destAmount":"1","sendMax":"9"}'

# Metrics
curl -s localhost:3000/metrics | grep ^pathfy_
```

The mainnet accounts above are only read: the USDC and BTC issuers, and a public USDC holder. Nothing is signed or sent on mainnet.

For the reasoning behind each check, see [docs/CHECKS.md](docs/CHECKS.md). For the liquidity data behind the bounds, see [docs/CORRIDORS.md](docs/CORRIDORS.md).
