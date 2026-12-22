/**
 * TESTNET ONLY. Settles through a running Pathfy server, the way a wallet would:
 * POST /quote → build + sign locally (the key never reaches the server) → POST /settle.
 * Runs one settlement and one deliberate NO_TRUST failure.
 *
 *   PATHFY_URL=http://localhost:3000 npx tsx scripts/api-e2e.ts
 */
import { readFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { getAccount } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import type { Quote } from "../src/quote/types.js";
import { buildPaymentTx } from "../src/settle/transaction.js";

const base = process.env.PATHFY_URL ?? "http://localhost:3000";

async function post(path: string, body: unknown) {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
}

async function settle(label: string, payer: Keypair, to: string, destAsset: string, destAmount: string) {
  const qr = await post("/quote", { network: "testnet", from: payer.publicKey(), to, destAsset, destAmount });
  if (qr.status !== 201) throw new Error(`quote: ${qr.status} ${JSON.stringify(qr.json)}`);
  const q = qr.json as Quote;
  console.log(`\n== ${label}\nquote    ${q.id}  ${q.verdict}  sendMax ${q.sendMax}`);
  for (const c of q.checks.filter((c) => c.status !== "PASS")) console.log(`         ${c.status} ${c.id}: ${c.evidence}`);

  const acc = await getAccount(clientFor("testnet"), payer.publicKey());
  // allowWillFail only so the demo can show what the chain does with a payment Pathfy predicted would fail.
  const tx = buildPaymentTx(q, { sequence: acc!.sequence, allowWillFail: true });
  tx.sign(payer);

  const sr = await post("/settle", { quoteId: q.id, xdr: tx.toXDR() });
  const r = sr.json.receipt;
  console.log(`settle   ${sr.json.submit?.status ?? sr.status}  tx ${sr.json.submit?.hash ?? JSON.stringify(sr.json)}`);
  if (r) {
    console.log(`result   ${r.resultCode}${r.successful ? "" : ` (${r.explanation.title})`}`);
    console.log(`proof    memoHashMatches=${r.memoHashMatches} txMatchesQuote=${r.txMatchesQuote} quoteHashValid=${r.quoteHashValid}`);
    if (r.successful) console.log(`amounts  paid ${r.actualSourceAmount} XLM, delivered ${r.actualDestAmount}, deviation ${r.deviationBps} bps`);
  }
  console.log(`explorer ${process.env.PUBLIC_URL ?? base}/receipts/${sr.json.submit?.hash}`);
}

async function main() {
  const w = JSON.parse(await readFile(".pathfy/testnet.json", "utf8"));
  const payer = Keypair.fromSecret(w.accounts.payer.secret);
  await settle("settlement: payer pays XLM, recipient gets exactly 25 PFUSD", payer, w.accounts.rOk.public, w.assets.PFUSD, "25");
  await settle("deliberate failure: recipient has no PFUSD trustline", payer, w.accounts.rNoTrust.public, w.assets.PFUSD, "25");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
