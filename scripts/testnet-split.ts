/**
 * TESTNET ONLY. OFFER_CROSS_SELF, avoided by an automatic split.
 *
 * Fresh accounts every run (own issuer, so nothing else is in these books):
 *   XLM→PFUSD book   maker 5 @ 4.9 · PAYER'S OWN OFFER 20 @ 4.95 · maker 1000 @ 5.0
 *   XLM→PFEUR book   maker 1000 @ 4.0
 *   PFEUR→PFUSD book maker 12 @ 1.3     (too thin for the whole payment)
 *
 * Delivering 10 PFUSD directly would walk past 4.9 into the payer's own offer
 * (OFFER_CROSS_SELF). Pathfy splits: part below 4.95 directly, the rest via PFEUR.
 * Then it submits, and a control payment shows what the chain does without the split.
 *
 * Writes data/e2e/split.{quote,receipt}.json and data/e2e/split-control.json.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { credit } from "../src/assets.js";
import { getAccount } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import { buildQuote } from "../src/quote/build.js";
import { decodeResult } from "../src/receipt/result.js";
import { describeReceipt, fetchReceipt } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { buildPaymentTx } from "../src/settle/transaction.js";
import { renderQuote } from "../src/cli.js";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");

async function friendbot(pub: string) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}

async function submit(source: Keypair, ops: any[], signers: Keypair[] = [], memo?: Memo) {
  const acc = await server.loadAccount(source.publicKey());
  const tb = new TransactionBuilder(acc, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET }).setTimeout(60);
  ops.forEach((o) => tb.addOperation(o));
  if (memo) tb.addMemo(memo);
  const tx = tb.build();
  tx.sign(source, ...signers);
  try {
    return { ok: true as const, hash: (await server.submitTransaction(tx)).hash };
  } catch (e: any) {
    return { ok: false as const, hash: Buffer.from(tx.hash()).toString("hex"), codes: e?.response?.data?.extras?.result_codes, resultXdr: e?.response?.data?.extras?.result_xdr };
  }
}

async function must(p: Promise<{ ok: boolean; codes?: unknown }>, what: string) {
  const r = await p;
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r.codes)}`);
}

async function main() {
  const k = { issuer: Keypair.random(), maker: Keypair.random(), payer: Keypair.random(), recipient: Keypair.random() };
  console.log("friendbot: issuer, maker, payer");
  await Promise.all([friendbot(k.issuer.publicKey()), friendbot(k.maker.publicKey()), friendbot(k.payer.publicKey())]);
  const USD = new Asset("PFUSD", k.issuer.publicKey());
  const EUR = new Asset("PFEUR", k.issuer.publicKey());

  console.log("recipient, trustlines, issuance");
  await must(submit(k.payer, [Operation.createAccount({ destination: k.recipient.publicKey(), startingBalance: "10" })]), "create recipient");
  await must(
    submit(
      k.payer,
      [
        Operation.changeTrust({ asset: USD, source: k.recipient.publicKey() }),
        Operation.changeTrust({ asset: USD, source: k.maker.publicKey() }),
        Operation.changeTrust({ asset: EUR, source: k.maker.publicKey() }),
        Operation.changeTrust({ asset: USD }),
      ],
      [k.recipient, k.maker],
    ),
    "trustlines",
  );
  await must(
    submit(k.issuer, [
      Operation.payment({ destination: k.maker.publicKey(), asset: USD, amount: "10000" }),
      Operation.payment({ destination: k.maker.publicKey(), asset: EUR, amount: "10000" }),
      Operation.payment({ destination: k.payer.publicKey(), asset: USD, amount: "50" }),
    ]),
    "issue",
  );

  console.log("books: maker 5 @ 4.9 and 1000 @ 5.0; payer's own 20 @ 4.95; PFEUR route thin");
  await must(
    submit(k.maker, [
      Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "5", price: "4.9" }),
      Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "1000", price: "5" }),
      Operation.manageSellOffer({ selling: EUR, buying: Asset.native(), amount: "1000", price: "4" }),
      Operation.manageSellOffer({ selling: USD, buying: EUR, amount: "12", price: "1.3" }),
    ]),
    "maker offers",
  );
  await must(submit(k.payer, [Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "20", price: "4.95" })]), "own offer");
  await mkdir(".pathfy", { recursive: true });
  await writeFile(".pathfy/split.json", JSON.stringify(Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, { public: kp.publicKey(), secret: kp.secret() }])), null, 2));

  const c = clientFor("testnet");
  const req = {
    mode: "strict_receive" as const,
    source: k.payer.publicKey(),
    sourceAsset: { type: "native" as const },
    destination: k.recipient.publicKey(),
    destAsset: credit("PFUSD", k.issuer.publicKey()),
    destAmount: "10",
  };

  // Control: the naive payment the cheapest Horizon path suggests (direct), without Pathfy's split.
  console.log("\n== control: direct path payment of 10 PFUSD (what a naive integration sends)");
  const control = await submit(k.payer, [
    Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "60", destination: k.recipient.publicKey(), destAsset: USD, destAmount: "10", path: [] }),
  ]);
  const controlCode = control.ok ? "SUCCESS" : control.resultXdr ? decodeResult(control.resultXdr).opCode : JSON.stringify(control.codes);
  console.log(`chain: ${control.ok ? "SUCCESS" : controlCode} (tx ${control.hash})`);

  console.log("\n== Pathfy quote");
  const q = await buildQuote(c, req);
  console.log(renderQuote(q));

  const acc = await getAccount(c, k.payer.publicKey());
  const tx = buildPaymentTx(q, { sequence: acc!.sequence });
  tx.sign(k.payer);
  const out = await submitQuotedTx(c, tx.toXDR(), q);
  console.log(`\nsubmit ${out.status} ${out.hash}`);
  const r = await fetchReceipt(c, q, out.hash);
  await mkdir("data/e2e", { recursive: true });
  await writeFile("data/e2e/split.quote.json", JSON.stringify(q, null, 2));
  await writeFile("data/e2e/split-control.json", JSON.stringify({ txHash: control.hash, ok: control.ok, resultCode: controlCode, codes: control.codes ?? null }, null, 2));
  if (r) {
    await writeFile("data/e2e/split.receipt.json", JSON.stringify(r, null, 2));
    console.log(describeReceipt(r, q).join("\n"));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
