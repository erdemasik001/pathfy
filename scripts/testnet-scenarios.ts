/**
 * TESTNET ONLY. For each scenario: run Pathfy pre-flight, then submit the
 * same path payment anyway and read the real result code from the ledger.
 * The prediction must match the chain.
 *
 * Needs .pathfy/testnet.json from scripts/testnet-setup.ts.
 * Output: data/testnet-scenarios.json
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { normalizeCode } from "../src/receipt/explain.js";
import { decodeResult } from "../src/receipt/result.js";
import { parseAsset, type AssetRef } from "../src/assets.js";
import { clientFor } from "../src/horizon/client.js";
import { preflight } from "../src/preflight/run.js";
import { FEE_CAP_STROOPS } from "../src/preflight/types.js";

const server = new Horizon.Server("https://horizon-testnet.stellar.org");

const sdkAsset = (a: AssetRef) => (a.type === "native" ? Asset.native() : new Asset(a.code, a.issuer));

interface Scenario {
  name: string;
  expect: string; // result code suffix the chain should return
  payer: string;
  recipient: string;
  destAsset: "PFUSD" | "PFNONE";
  destAmount: string;
}

const SCENARIOS: Scenario[] = [
  { name: "recipient has no trustline", expect: "NO_TRUST", payer: "payer", recipient: "rNoTrust", destAsset: "PFUSD", destAmount: "100" },
  { name: "recipient trustline limit 10", expect: "LINE_FULL", payer: "payer", recipient: "rFull", destAsset: "PFUSD", destAmount: "100" },
  { name: "payer holds 5 XLM", expect: "UNDERFUNDED", payer: "poor", recipient: "rOk", destAsset: "PFUSD", destAmount: "100" },
  { name: "asset with no market", expect: "TOO_FEW_OFFERS", payer: "payer", recipient: "rNone", destAsset: "PFNONE", destAmount: "10" },
  { name: "everything in order", expect: "SUCCESS", payer: "payer", recipient: "rOk", destAsset: "PFUSD", destAmount: "100" },
];

function opCodeFromHorizon(op: string | undefined): string | null {
  return op ? normalizeCode(op) : null;
}

/** Poll GET /transactions/{hash}; decode the path payment result code from result_xdr. */
async function pollResult(hash: string, timeoutMs: number): Promise<string | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`);
    if (r.ok) {
      const t = (await r.json()) as { result_xdr: string };
      const d = decodeResult(t.result_xdr);
      return d.opCode ? normalizeCode(d.opCode) : d.txCode;
    }
    await new Promise((x) => setTimeout(x, 3_000));
  }
  return null;
}

async function main() {
  const w = JSON.parse(await readFile(".pathfy/testnet.json", "utf8"));
  const c = clientFor("testnet");
  const results = [];

  for (const s of SCENARIOS) {
    const payer = Keypair.fromSecret(w.accounts[s.payer].secret);
    const to = w.accounts[s.recipient].public as string;
    const destAsset = parseAsset(w.assets[s.destAsset]);

    const pf = await preflight(c, {
      mode: "strict_receive",
      source: payer.publicKey(),
      sourceAsset: { type: "native" },
      destination: to,
      destAsset,
      destAmount: s.destAmount,
    });
    const failed = pf.checks.filter((x) => x.status === "FAIL").map((x) => x.maps_to);

    // Submit regardless, using Pathfy's path and bound where it has one.
    const acc = await server.loadAccount(payer.publicKey());
    const tx = new TransactionBuilder(acc, { fee: FEE_CAP_STROOPS.toString(), networkPassphrase: Networks.TESTNET })
      .addOperation(
        Operation.pathPaymentStrictReceive({
          sendAsset: Asset.native(),
          sendMax: pf.bounds?.sendMax ?? "1000",
          destination: to,
          destAsset: sdkAsset(destAsset),
          destAmount: s.destAmount,
          path: (pf.path?.path ?? []).map(sdkAsset),
        }),
      )
      .setTimeout(60)
      .build();
    tx.sign(payer);

    let chainCode: string;
    const hash = Buffer.from(tx.hash()).toString("hex");
    try {
      await server.submitTransaction(tx);
      chainCode = "SUCCESS";
    } catch (e: any) {
      const codes = e?.response?.data?.extras?.result_codes;
      if (codes) chainCode = opCodeFromHorizon(codes.operations?.[0]) ?? `TX:${codes.transaction}`;
      // 504: Core may still apply the tx. Never resubmit; poll by hash until timebounds expire.
      else chainCode = (await pollResult(hash, 75_000)) ?? `TX:not found (${e.message})`;
    }
    const chainSuffix = chainCode;

    const predicted = pf.verdict === "WILL_FAIL" ? failed : ["SUCCESS"];
    const match = predicted.includes(chainSuffix);
    results.push({ ...s, payer: payer.publicKey(), recipient: to, verdict: pf.verdict, predicted, chain: chainCode, match, txHash: hash, ledger: pf.ledger });
    console.log(
      `${match ? "✓" : "✗"} ${s.name.padEnd(28)} pathfy=${pf.verdict.padEnd(11)} predicted=${predicted.join(",").padEnd(16)} chain=${chainCode.padEnd(16)} tx=${hash.slice(0, 12)}…`,
    );
  }

  await mkdir("data", { recursive: true });
  await writeFile("data/testnet-scenarios.json", JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
  if (results.some((r) => !r.match)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
