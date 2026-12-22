/**
 * TESTNET ONLY. End-to-end: quote → tx → sign → submit → receipt, twice:
 *   1. settle:  payer pays XLM, rOk receives exactly 100 PFUSD
 *   2. fail:    payer → rNoTrust (no trustline), built on purpose despite WILL_FAIL
 *   3. send:    strict send — payer spends exactly 50 XLM, rOk gets ≥ destMin PFUSD
 * Pass settle | fail | send to run one.
 *
 * Needs .pathfy/testnet.json (scripts/testnet-setup.ts).
 * Writes data/e2e/{settle,fail}.{quote,receipt}.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { parseAsset } from "../src/assets.js";
import { getAccount } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import { buildQuote } from "../src/quote/build.js";
import { describeReceipt, fetchReceipt } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { buildPaymentTx } from "../src/settle/transaction.js";

async function run(name: string, payerName: string, recipientName: string, amount: string, allowWillFail: boolean, mode: "strict_receive" | "strict_send" = "strict_receive") {
  const w = JSON.parse(await readFile(".pathfy/testnet.json", "utf8"));
  const c = clientFor("testnet");
  const payer = Keypair.fromSecret(w.accounts[payerName].secret);

  const q = await buildQuote(c, {
    mode,
    source: payer.publicKey(),
    sourceAsset: { type: "native" },
    destination: w.accounts[recipientName].public,
    destAsset: parseAsset(w.assets.PFUSD),
    ...(mode === "strict_receive" ? { destAmount: amount } : { sendAmount: amount }),
  });
  console.log(`\n=== ${name}: quote ${q.id} ${q.mode} verdict ${q.verdict}, ${q.sendMax ? `sendMax ${q.sendMax}` : `destMin ${q.destMin}`}, hash ${q.canonicalHash}`);

  const acc = await getAccount(c, payer.publicKey());
  const tx = buildPaymentTx(q, { sequence: acc!.sequence, allowWillFail });
  tx.sign(payer);
  const out = await submitQuotedTx(c, tx.toXDR(), q);
  console.log(`submit ${out.status} ${out.hash}${out.polled ? " (polled)" : ""}`);
  out.notes.forEach((n) => console.log(`  ${n}`));

  await mkdir("data/e2e", { recursive: true });
  await writeFile(`data/e2e/${name}.quote.json`, JSON.stringify(q, null, 2));
  const r = await fetchReceipt(c, q, out.hash);
  if (!r) {
    console.log("no receipt (transaction not in ledger)");
    return;
  }
  await writeFile(`data/e2e/${name}.receipt.json`, JSON.stringify(r, null, 2));
  console.log(describeReceipt(r, q).join("\n"));
}

const only = process.argv[2];

async function main() {
  if (!only || only === "settle") await run("settle", "payer", "rOk", "100", false);
  if (!only || only === "fail") await run("fail", "payer", "rNoTrust", "100", true);
  // Strict send: spend exactly 50 XLM, the recipient gets at least destMin PFUSD.
  if (!only || only === "send") await run("send", "payer", "rOk", "50", false, "strict_send");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
