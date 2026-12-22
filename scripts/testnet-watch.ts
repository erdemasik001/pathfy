/**
 * TESTNET ONLY. Depth watch: a quote's bound breaks while it is still valid.
 *
 *   1. Fresh book: maker sells 100 PFUSD @ 5.0 and 1000 @ 5.3 XLM.
 *   2. Quote 10 PFUSD (DEEP, sendMax 50.125) → watch says HOLDS.
 *   3. The maker cancels the 5.0 offer → watch says BREACHED (cost now 53).
 *   4. Submit the quoted transaction anyway → the chain answers OVER_SENDMAX.
 *
 * Writes data/e2e/watch.{quote,receipt}.json and data/e2e/watch-log.json.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { credit } from "../src/assets.js";
import { getAccount, getOffers } from "../src/horizon/accounts.js";
import { clientFor } from "../src/horizon/client.js";
import { buildQuote } from "../src/quote/build.js";
import { watchQuote, type WatchResult } from "../src/quote/watch.js";
import { describeReceipt, fetchReceipt } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { buildPaymentTx } from "../src/settle/transaction.js";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function friendbot(pub: string) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}

async function submit(source: Keypair, ops: any[], signers: Keypair[] = []) {
  const acc = await server.loadAccount(source.publicKey());
  const tb = new TransactionBuilder(acc, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET }).setTimeout(60);
  ops.forEach((o) => tb.addOperation(o));
  const tx = tb.build();
  tx.sign(source, ...signers);
  return (await server.submitTransaction(tx)).hash;
}

function show(label: string, w: WatchResult) {
  const l = w.legs[0]!;
  console.log(`${label.padEnd(26)} ledger ${w.ledger}  ${w.status.padEnd(9)} quoted ${l.quoted}  now ${l.current} (${l.priceSource})  sendMax ${l.bound}  allowance used ${l.allowanceUsed}`);
}

async function main() {
  const k = { issuer: Keypair.random(), maker: Keypair.random(), payer: Keypair.random(), recipient: Keypair.random() };
  console.log("friendbot: issuer, maker, payer");
  await Promise.all([friendbot(k.issuer.publicKey()), friendbot(k.maker.publicKey()), friendbot(k.payer.publicKey())]);
  const USD = new Asset("PFUSD", k.issuer.publicKey());
  await submit(k.payer, [Operation.createAccount({ destination: k.recipient.publicKey(), startingBalance: "10" })]);
  await submit(
    k.payer,
    [Operation.changeTrust({ asset: USD, source: k.recipient.publicKey() }), Operation.changeTrust({ asset: USD, source: k.maker.publicKey() })],
    [k.recipient, k.maker],
  );
  await submit(k.issuer, [Operation.payment({ destination: k.maker.publicKey(), asset: USD, amount: "10000" })]);
  await submit(k.maker, [
    Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "100", price: "5" }),
    Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "1000", price: "5.3" }),
  ]);
  console.log("book: 100 @ 5.0, 1000 @ 5.3");

  const c = clientFor("testnet");
  const q = await buildQuote(c, {
    mode: "strict_receive",
    source: k.payer.publicKey(),
    sourceAsset: { type: "native" },
    destination: k.recipient.publicKey(),
    destAsset: credit("PFUSD", k.issuer.publicKey()),
    destAmount: "10",
  });
  console.log(`quote ${q.id} ${q.verdict}, quoted ${q.quotedSourceAmount}, sendMax ${q.sendMax} (+${q.slippageBps} bps), valid until ${q.validUntil}`);

  // Sign now, as a wallet would right after quoting.
  const acc = await getAccount(c, k.payer.publicKey());
  const tx = buildPaymentTx(q, { sequence: acc!.sequence });
  tx.sign(k.payer);

  const log: WatchResult[] = [];
  const w1 = await watchQuote(c, q);
  log.push(w1);
  show("right after quoting", w1);

  const cheap = (await getOffers(c, k.maker.publicKey())).find((o) => o.price === "5.0000000")!;
  await submit(k.maker, [Operation.manageSellOffer({ selling: USD, buying: Asset.native(), amount: "0", price: "5", offerId: cheap.id })]);
  console.log(`maker cancelled offer ${cheap.id} (100 @ 5.0)`);
  await sleep(6000); // let Horizon's path graph catch up with the next ledger
  const w2 = await watchQuote(c, q);
  log.push(w2);
  show("after the offer was pulled", w2);

  console.log("submitting the signed transaction anyway…");
  const out = await submitQuotedTx(c, tx.toXDR(), q);
  console.log(`submit ${out.status} ${out.hash}`);
  await mkdir("data/e2e", { recursive: true });
  await writeFile("data/e2e/watch.quote.json", JSON.stringify(q, null, 2));
  await writeFile("data/e2e/watch-log.json", JSON.stringify(log, null, 2));
  const r = await fetchReceipt(c, q, out.hash);
  if (r) {
    await writeFile("data/e2e/watch.receipt.json", JSON.stringify(r, null, 2));
    console.log(describeReceipt(r, q).join("\n"));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
