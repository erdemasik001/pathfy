/**
 * TESTNET ONLY. SEP-29: a recipient that requires a memo (an exchange deposit address).
 *
 *   1. Create "exchange" with config.memo_required = 1 and a PFUSD trustline.
 *   2. Quote without a memo  → DEST_MEMO_POLICY WARN (AT_RISK): MEMO_HASH would not be credited.
 *   3. Quote with destMemo id:4242 → the tx carries MEMO_ID 4242; the receipt binds by quote record.
 *
 * Needs .pathfy/testnet.json. Writes data/e2e/memo.{quote,receipt}.json.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { parseAsset } from "../src/assets.js";
import { getAccount } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import { buildQuote } from "../src/quote/build.js";
import { describeReceipt, fetchReceipt } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { buildPaymentTx } from "../src/settle/transaction.js";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");

async function main() {
  const w = JSON.parse(await readFile(".pathfy/testnet.json", "utf8"));
  const payer = Keypair.fromSecret(w.accounts.payer.secret);
  const exchange = Keypair.random();
  const [code, issuer] = (w.assets.PFUSD as string).split(":") as [string, string];

  const acc0 = await server.loadAccount(payer.publicKey());
  const setup = new TransactionBuilder(acc0, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(Operation.createAccount({ destination: exchange.publicKey(), startingBalance: "10" }))
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer), source: exchange.publicKey() }))
    .addOperation(Operation.manageData({ name: "config.memo_required", value: "1", source: exchange.publicKey() }))
    .build();
  setup.sign(payer, exchange);
  await server.submitTransaction(setup);
  console.log(`exchange ${exchange.publicKey()} requires a memo (SEP-29)`);

  const c = clientFor("testnet");
  const base = {
    mode: "strict_receive" as const,
    source: payer.publicKey(),
    sourceAsset: { type: "native" as const },
    destination: exchange.publicKey(),
    destAsset: parseAsset(w.assets.PFUSD),
    destAmount: "20",
  };

  const plain = await buildQuote(c, base);
  const pol = plain.checks.find((x) => x.id === "DEST_MEMO_POLICY")!;
  console.log(`\nwithout a memo: ${plain.verdict}; ${pol.status} ${pol.evidence}\n  → ${pol.remedy}`);

  const q = await buildQuote(c, { ...base, destMemo: { type: "id", value: "4242" } });
  const pol2 = q.checks.find((x) => x.id === "DEST_MEMO_POLICY")!;
  console.log(`\nwith destMemo id:4242: ${q.verdict}; ${pol2.status} ${pol2.evidence}`);

  const acc = await getAccount(c, payer.publicKey());
  const tx = buildPaymentTx(q, { sequence: acc!.sequence });
  tx.sign(payer);
  const out = await submitQuotedTx(c, tx.toXDR(), q);
  console.log(`\nsubmit ${out.status} ${out.hash}`);
  const r = await fetchReceipt(c, q, out.hash);
  await mkdir("data/e2e", { recursive: true });
  await writeFile("data/e2e/memo.quote.json", JSON.stringify(q, null, 2));
  if (r) {
    await writeFile("data/e2e/memo.receipt.json", JSON.stringify(r, null, 2));
    console.log(describeReceipt(r, q).join("\n"));
  }
}

main().catch((e) => {
  console.error(e?.response?.data?.extras?.result_codes ?? e);
  process.exit(1);
});
