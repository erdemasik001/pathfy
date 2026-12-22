/**
 * TESTNET ONLY. Builds a small, reproducible world for pre-flight scenarios:
 *
 *   issuer    issues PFUSD (traded) and PFNONE (never traded)
 *   maker     holds PFUSD and sells it for XLM at 5 XLM / PFUSD
 *   payer     well-funded XLM payer
 *   poor      payer with 5 XLM
 *   rNoTrust  recipient without a PFUSD trustline          → NO_TRUST
 *   rFull     recipient with PFUSD limit 10                → LINE_FULL (for 100)
 *   rNone     recipient with a PFNONE trustline            → TOO_FEW_OFFERS
 *   rOk       recipient with a PFUSD trustline             → WILL_SETTLE
 *
 * Writes keys to .pathfy/testnet.json (gitignored). Re-run with --force to rebuild
 * (testnet is reset periodically).
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const HORIZON = "https://horizon-testnet.stellar.org";
const FILE = ".pathfy/testnet.json";
const server = new Horizon.Server(HORIZON);

async function friendbot(pub: string) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function submit(source: Keypair, ops: ReturnType<typeof Operation.payment>[], signers: Keypair[] = []) {
  const acc = await server.loadAccount(source.publicKey());
  const tb = new TransactionBuilder(acc, { fee: String(Number(BASE_FEE) * 10), networkPassphrase: Networks.TESTNET }).setTimeout(60);
  ops.forEach((o) => tb.addOperation(o));
  const tx = tb.build();
  tx.sign(source, ...signers);
  try {
    const r = await server.submitTransaction(tx);
    return r.hash;
  } catch (e: any) {
    const codes = e?.response?.data?.extras?.result_codes;
    throw new Error(`submit failed: ${JSON.stringify(codes ?? e.message)}`);
  }
}

async function main() {
  if (existsSync(FILE) && !process.argv.includes("--force")) {
    console.log(`${FILE} exists; use --force to rebuild`);
    return;
  }
  const k = {
    issuer: Keypair.random(),
    maker: Keypair.random(),
    payer: Keypair.random(),
    poor: Keypair.random(),
    rNoTrust: Keypair.random(),
    rFull: Keypair.random(),
    rNone: Keypair.random(),
    rOk: Keypair.random(),
  };
  console.log("friendbot: issuer, maker, payer");
  await Promise.all([friendbot(k.issuer.publicKey()), friendbot(k.maker.publicKey()), friendbot(k.payer.publicKey())]);

  const PFUSD = new Asset("PFUSD", k.issuer.publicKey());
  const PFNONE = new Asset("PFNONE", k.issuer.publicKey());

  console.log("create recipients and the poor payer");
  await submit(k.payer, [
    Operation.createAccount({ destination: k.poor.publicKey(), startingBalance: "5" }),
    ...[k.rNoTrust, k.rFull, k.rNone, k.rOk].map((r) => Operation.createAccount({ destination: r.publicKey(), startingBalance: "10" })),
  ]);

  console.log("trustlines");
  await submit(
    k.payer,
    [
      Operation.changeTrust({ asset: PFUSD, limit: "10", source: k.rFull.publicKey() }),
      Operation.changeTrust({ asset: PFNONE, source: k.rNone.publicKey() }),
      Operation.changeTrust({ asset: PFUSD, source: k.rOk.publicKey() }),
      Operation.changeTrust({ asset: PFUSD, source: k.maker.publicKey() }),
    ],
    [k.rFull, k.rNone, k.rOk, k.maker],
  );

  console.log("issue PFUSD to maker, maker sells PFUSD for XLM at 5 XLM/PFUSD");
  await submit(k.issuer, [Operation.payment({ destination: k.maker.publicKey(), asset: PFUSD, amount: "100000" })]);
  await submit(k.maker, [Operation.manageSellOffer({ selling: PFUSD, buying: Asset.native(), amount: "10000", price: "5" })]);

  const out = {
    network: "testnet",
    createdAt: new Date().toISOString(),
    assets: { PFUSD: `PFUSD:${k.issuer.publicKey()}`, PFNONE: `PFNONE:${k.issuer.publicKey()}` },
    accounts: Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, { public: kp.publicKey(), secret: kp.secret() }])),
  };
  await mkdir(".pathfy", { recursive: true });
  await writeFile(FILE, JSON.stringify(out, null, 2));
  console.log(`wrote ${FILE}`);
  for (const [n, a] of Object.entries(out.accounts)) console.log(`  ${n.padEnd(9)} ${a.public}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
