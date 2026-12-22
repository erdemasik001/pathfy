/**
 * The demo video, step by step (spec §11). TESTNET writes only; mainnet is read.
 *
 *   npx tsx scripts/demo-video.ts            # runs straight through
 *   npx tsx scripts/demo-video.ts --pause    # waits for Enter between steps (for recording)
 *
 * Needs .pathfy/testnet.json (scripts/testnet-setup.ts) and, for step 6, the server
 * (docker compose up, or npm run serve). Narration: docs/DEMO.md.
 *
 *   1. A naive path payment to a recipient without a trustline → raw Horizon error.
 *   2. The same payment asked to Pathfy → every check, the failing one, the remedy.
 *   3. Recipient adds the trustline → quote WILL_SETTLE → sign → exactly 100 PFUSD arrives.
 *   4. Proof: the tx's MEMO_HASH from Horizon = SHA-256 of the quote JSON (curl, jq, shasum).
 *   5. AT_RISK: a thin mainnet corridor (BTC → USDC), read-only.
 *   6. Corridor map: the explorer's home page.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { credit, parseAsset } from "../src/assets.js";
import { render, renderQuote } from "../src/cli.js";
import { getAccount } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import { preflight } from "../src/preflight/run.js";
import { buildQuote } from "../src/quote/build.js";
import { explain } from "../src/receipt/explain.js";
import { describeReceipt, fetchReceipt } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { buildPaymentTx } from "../src/settle/transaction.js";
import type { Quote } from "../src/quote/types.js";

const HORIZON = "https://horizon-testnet.stellar.org";
const server = new Horizon.Server(HORIZON);
const pause = process.argv.includes("--pause");
const rl = pause ? createInterface({ input: process.stdin, output: process.stdout }) : null;
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const OFF = "\x1b[0m";

async function step(n: number, title: string) {
  if (rl) await rl.question(`\n${DIM}[Enter → step ${n}]${OFF}`);
  console.log(`\n${BOLD}━━ ${n}. ${title} ${"━".repeat(Math.max(0, 66 - title.length))}${OFF}\n`);
}

async function main() {
  const w = JSON.parse(await readFile(".pathfy/testnet.json", "utf8"));
  const payer = Keypair.fromSecret(w.accounts.payer.secret);
  const PFUSD = parseAsset(w.assets.PFUSD);
  const [code, issuer] = (w.assets.PFUSD as string).split(":") as [string, string];
  const c = clientFor("testnet");
  const shop = Keypair.random();

  // Setup (off camera): a fresh "shop" account with no PFUSD trustline.
  const acc0 = await server.loadAccount(payer.publicKey());
  const create = new TransactionBuilder(acc0, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(Operation.createAccount({ destination: shop.publicKey(), startingBalance: "5" }))
    .build();
  create.sign(payer);
  await server.submitTransaction(create);
  console.log(`${DIM}customer ${payer.publicKey()}\nshop     ${shop.publicKey()} (new, no PFUSD trustline)${OFF}`);

  // 1 ─ the problem
  await step(1, "A naive path payment: 100 PFUSD, paid in XLM");
  const acc1 = await server.loadAccount(payer.publicKey());
  const naive = new TransactionBuilder(acc1, { fee: "100000", networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: "600",
        destination: shop.publicKey(),
        destAsset: new Asset(code, issuer),
        destAmount: "100",
        path: [],
      }),
    )
    .build();
  naive.sign(payer);
  try {
    await server.submitTransaction(naive);
    console.log("unexpected: it settled");
  } catch (e: any) {
    const extras = e?.response?.data?.extras;
    console.log(`Horizon answered ${e?.response?.status ?? "?"}: ${e?.response?.data?.title ?? e.message}`);
    console.log(JSON.stringify({ result_codes: extras?.result_codes }, null, 2));
    console.log(`\n${DIM}tx ${extras?.hash ?? Buffer.from(naive.hash()).toString("hex")}: the fee is gone and the sender has a code.${OFF}`);
  }

  // 2 ─ pre-flight
  await step(2, "The same payment, asked to Pathfy first");
  const req = { mode: "strict_receive" as const, source: payer.publicKey(), sourceAsset: { type: "native" as const }, destination: shop.publicKey(), destAsset: PFUSD, destAmount: "100" };
  const pf = await preflight(c, req);
  console.log(render(pf));
  const e = explain("op_no_trust");
  console.log(`\nexplain op_no_trust → ${e.title}. ${e.remedy}`);

  // 3 ─ settlement
  await step(3, "The shop adds the trustline; quote, sign, settle");
  const acc2 = await server.loadAccount(shop.publicKey());
  const trust = new TransactionBuilder(acc2, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .build();
  trust.sign(shop);
  await server.submitTransaction(trust);
  console.log(`${DIM}shop trusts ${code}${OFF}\n`);
  // Through the running server when there is one, so the explorer links in step 6 resolve.
  const api = process.env.PATHFY_URL ?? "http://localhost:3000";
  const viaApi = await fetch(`${api}/health`).then((r) => r.ok, () => false);
  const q: Quote = viaApi
    ? await (await fetch(`${api}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: payer.publicKey(), to: shop.publicKey(), destAsset: w.assets.PFUSD, destAmount: "100" }) })).json()
    : await buildQuote(c, req);
  console.log(`${DIM}quoted ${viaApi ? `by the Pathfy server at ${api}` : "locally (no server running)"}${OFF}\n`);
  console.log(renderQuote(q));
  const acc3 = await getAccount(c, payer.publicKey());
  const tx = buildPaymentTx(q, { sequence: acc3!.sequence });
  tx.sign(payer); // the customer signs locally; Pathfy never holds the key
  const out: { status: string; hash: string } = viaApi
    ? (await (await fetch(`${api}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteId: q.id, xdr: tx.toXDR() }) })).json()).submit
    : await submitQuotedTx(c, tx.toXDR(), q);
  console.log(`\nsubmit ${out.status} ${out.hash}\n`);
  const r = await fetchReceipt(c, q, out.hash);
  if (r) console.log(describeReceipt(r, q).join("\n"));
  await mkdir("data/demo", { recursive: true });
  const qFile = `data/demo/${q.id}.quote.json`;
  await writeFile(qFile, JSON.stringify(q, null, 2));

  // 4 ─ proof without Pathfy
  await step(4, "Proof: the chain says which quote this payment executed");
  const curl = `curl -s ${HORIZON}/transactions/${out.hash} | jq -r .memo | base64 -d | xxd -p -c 32`;
  const jq = `jq -cjS 'del(.id,.canonicalHash) | walk(if type=="number" then tostring else . end)' ${qFile} | shasum -a 256`;
  for (const cmd of [curl, jq]) {
    console.log(`$ ${cmd}`);
    console.log(execFileSync("sh", ["-c", cmd], { encoding: "utf8" }).trim(), "\n");
  }
  console.log("Same 32 bytes: the transaction's MEMO_HASH is the SHA-256 of the quote. No contract involved.");

  // 5 ─ AT_RISK on a thin corridor (mainnet, read-only)
  await step(5, "A thin corridor: BTC → 1,000 USDC on mainnet (read-only)");
  const BTC = credit("BTC", "GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM");
  const USDC = credit("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
  const thin = await buildQuote(clientFor("mainnet"), {
    mode: "strict_receive",
    source: "GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM",
    sourceAsset: BTC,
    destination: "GA2226DVH7XAGTRL7LELZ35V5QEAJDVQZLZOEKEIMXBGHB3CB5FCYYPH",
    destAsset: USDC,
    destAmount: "1000",
  });
  console.log(renderQuote(thin));

  // 6 ─ corridor map
  await step(6, "Corridor map: where mainnet is actually deep");
  const url = process.env.PUBLIC_URL ?? api;
  console.log(`Open ${url}: the corridor map is the measured depth of each pair at each size.`);
  console.log(`This receipt:  ${url}/receipts/${out.hash}`);
  console.log(`This quote:    ${url}/quotes/${q.id}`);
  rl?.close();
}

main().catch((e) => {
  console.error(e?.response?.data?.extras?.result_codes ?? e);
  process.exit(1);
});
