#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import { AssetParseError, assetName, parseAsset, type AssetRef } from "./assets.js";
import { clientFor, type Network } from "./horizon/client.js";
import { describePath } from "./preflight/checks/path.js";
import { preflight, resultCodePrefix, type PreflightResult } from "./preflight/run.js";
import type { PreflightRequest } from "./preflight/types.js";
import { MalformedRequestError, buildQuote } from "./quote/build.js";
import type { Quote } from "./quote/types.js";
import { readFile, writeFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { getAccount } from "./horizon/accounts.js";
import { buildPaymentTx, SettleRefused } from "./settle/transaction.js";
import { submitQuotedTx } from "./settle/submit.js";
import { describeReceipt, fetchReceipt } from "./receipt/verify.js";
import { explain } from "./receipt/explain.js";

function asset(v: string): AssetRef {
  try {
    return parseAsset(v);
  } catch (e) {
    if (e instanceof AssetParseError) throw new InvalidArgumentError(e.message);
    throw e;
  }
}

function network(v: string): Network {
  if (v !== "mainnet" && v !== "testnet") throw new InvalidArgumentError('must be "mainnet" or "testnet"');
  return v;
}

function int(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new InvalidArgumentError("must be an integer");
  return n;
}

const ICON: Record<string, string> = { PASS: "✓", FAIL: "✗", WARN: "!", SKIPPED: "·" };

export function render(r: PreflightResult): string {
  const lines: string[] = [];
  const req = r.request;
  const amount = req.mode === "strict_receive" ? `${req.destAmount} ${assetName(req.destAsset)} (exact receive)` : `${req.sendAmount} ${assetName(req.sourceAsset)} (exact send)`;
  lines.push(`Pathfy pre-flight · ${req.mode} · ${amount}`);
  if (r.ledger) lines.push(`ledger ${r.ledger}`);
  lines.push("");
  const prefix = resultCodePrefix(req);
  for (const c of r.checks) {
    const code = c.maps_to.startsWith("SEP") ? c.maps_to : prefix + c.maps_to;
    lines.push(`${ICON[c.status]} ${c.status.padEnd(7)} ${c.id.padEnd(19)} ${code}`);
    lines.push(`           ${c.evidence}`);
    if (c.remedy && (c.status === "FAIL" || c.status === "WARN")) lines.push(`           → ${c.remedy}`);
  }
  lines.push("");
  if (r.path) lines.push(`path     ${describePath(req.sourceAsset, r.path)}`);
  if (r.bounds?.sendMax) lines.push(`sendMax  ${r.bounds.sendMax} ${assetName(req.sourceAsset)} (+${r.slippageBps} bps)`);
  if (r.bounds?.destMin) lines.push(`destMin  ${r.bounds.destMin} ${assetName(req.destAsset)} (−${r.slippageBps} bps)`);
  lines.push(`VERDICT  ${r.verdict}`);
  return lines.join("\n");
}

export function renderQuote(q: Quote): string {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const chain = [src, ...q.path.map((h) => assetName(h.asset)), dst].join(" → ");
  const lines = [
    `Pathfy quote ${q.id} · ${q.mode} · ledger ${q.quotedAtLedger}`,
    "",
  ];
  for (const c of q.checks) {
    if (c.status === "PASS") continue;
    lines.push(`${ICON[c.status]} ${c.status.padEnd(7)} ${c.id.padEnd(19)} ${c.maps_to}`);
    lines.push(`           ${c.evidence}`);
    if (c.remedy) lines.push(`           → ${c.remedy}`);
  }
  const passed = q.checks.filter((c) => c.status === "PASS").length;
  lines.push(`${passed}/${q.checks.length} checks passed`, "");
  if (q.alternatives.length > 1) {
    lines.push("paths measured:");
    for (const a of q.alternatives) {
      const p = [src, ...a.path.map((h) => assetName(h.asset)), dst].join(" → ");
      lines.push(`  ${a.chosen ? "▶" : " "} ${p.padEnd(40)} src ${a.sourceAmount.padEnd(18)} headroom ${String(a.headroomRatio).padEnd(10)} ${a.depthVerdict}`);
    }
    lines.push("");
  }
  if (q.legs?.length) {
    q.legs.forEach((l, i) =>
      lines.push(
        `leg ${i + 1}       ${[src, ...l.path.map((h) => assetName(h.asset)), dst].join(" → ")}: deliver ${l.destAmount}, quoted ${l.quotedSourceAmount}, sendMax ${l.sendMax} (+${l.slippageBps} bps, ${l.depth.verdict})`,
      ),
    );
    lines.push(`            (split to avoid crossing the payer's own offer; both legs in one atomic transaction)`);
  } else lines.push(`path        ${chain}`);
  if (q.mode === "strict_receive") {
    lines.push(`deliver     ${q.destAmount} ${dst} (exact)`);
    if (q.quotedSourceAmount) lines.push(`quoted cost ${q.quotedSourceAmount} ${src}`);
    if (q.sendMax) lines.push(`sendMax     ${q.sendMax} ${src} ${q.legs ? "(total of the legs)" : `(+${q.slippageBps} bps)`}`);
  } else {
    lines.push(`spend       ${q.sendAmount} ${src} (exact)`);
    if (q.quotedDestAmount) lines.push(`quoted out  ${q.quotedDestAmount} ${dst}`);
    if (q.destMin) lines.push(`destMin     ${q.destMin} ${dst} (−${q.slippageBps} bps)`);
  }
  lines.push(`depth       ${q.depth.verdict}, headroom ${q.depth.headroomRatio}${q.depth.thinnestHop >= 0 ? ` on hop ${q.depth.thinnestHop + 1}` : ""}`);
  lines.push(`valid until ${q.validUntil}`);
  lines.push(`hash        ${q.canonicalHash}  (→ MEMO_HASH)`);
  lines.push(`VERDICT     ${q.verdict}`);
  return lines.join("\n");
}

function requestFrom(o: Record<string, any>, slippage = true): PreflightRequest {
  if ((o.destAmount === undefined) === (o.sendAmount === undefined)) {
    program.error("give exactly one of --dest-amount (strict receive) or --send-amount (strict send)");
  }
  return {
    mode: o.destAmount !== undefined ? "strict_receive" : "strict_send",
    source: o.from,
    sourceAsset: o.sourceAsset,
    destination: o.to,
    destAsset: o.destAsset,
    destAmount: o.destAmount,
    sendAmount: o.sendAmount,
    slippageBps: slippage ? o.slippageBps : undefined,
    ...(o.destMemo ? { destMemo: parseMemo(o.destMemo) } : {}),
  };
}

function parseMemo(s: string): { type: "id" | "text"; value: string } {
  const i = s.indexOf(":");
  const type = s.slice(0, i);
  if (i < 0 || (type !== "id" && type !== "text")) program.error('--dest-memo must be "id:<number>" or "text:<string>"');
  return { type: type as "id" | "text", value: s.slice(i + 1) };
}

const program = new Command()
  .name("pathfy")
  .description("Prove a Stellar path payment will settle before it is sent.");

program
  .command("check")
  .description("Run all pre-flight checks for a path payment (read-only).")
  .requiredOption("--from <account>", "paying account (G...)")
  .requiredOption("--to <account>", "receiving account (G...)")
  .requiredOption("--dest-asset <asset>", 'asset the recipient receives: "native" or CODE:ISSUER', asset)
  .option("--source-asset <asset>", 'asset the payer spends: "native" or CODE:ISSUER', asset, { type: "native" } as AssetRef)
  .option("--dest-amount <amount>", "strict receive: exact amount delivered")
  .option("--send-amount <amount>", "strict send: exact amount spent")
  .option("--slippage-bps <bps>", "slippage bound (Phase 1 default 50)", int)
  .option("--network <network>", "mainnet | testnet", network, "testnet" as Network)
  .option("--json", "print the full result as JSON")
  .action(async (o) => {
    const r = await preflight(clientFor(o.network), requestFrom(o));
    console.log(o.json ? JSON.stringify(r, null, 2) : render(r));
    process.exitCode = r.verdict === "WILL_FAIL" ? 2 : 0;
  });

program
  .command("quote")
  .description("Build a quote: depth-scored path, sendMax/destMin, validity window and canonical hash (read-only).")
  .requiredOption("--from <account>", "paying account (G...)")
  .requiredOption("--to <account>", "receiving account (G...)")
  .requiredOption("--dest-asset <asset>", 'asset the recipient receives: "native" or CODE:ISSUER', asset)
  .option("--source-asset <asset>", 'asset the payer spends: "native" or CODE:ISSUER', asset, { type: "native" } as AssetRef)
  .option("--dest-amount <amount>", "strict receive: exact amount delivered")
  .option("--send-amount <amount>", "strict send: exact amount spent")
  .option("--network <network>", "mainnet | testnet", network, "testnet" as Network)
  .option("--dest-memo <memo>", 'memo the recipient needs, "id:<number>" or "text:<string>" (replaces MEMO_HASH)')
  .option("--json", "print the quote as JSON")
  .option("--out <file>", "also write the quote JSON to a file")
  .action(async (o) => {
    try {
      const q = await buildQuote(clientFor(o.network), requestFrom(o, false));
      if (o.out) await writeFile(o.out, JSON.stringify(q, null, 2));
      console.log(o.json ? JSON.stringify(q, null, 2) : renderQuote(q));
      process.exitCode = q.verdict === "WILL_FAIL" ? 2 : 0;
    } catch (e) {
      if (e instanceof MalformedRequestError) program.error(`malformed request: ${e.message}`);
      throw e;
    }
  });

async function loadQuote(file: string): Promise<Quote> {
  return JSON.parse(await readFile(file, "utf8")) as Quote;
}

program
  .command("tx")
  .description("Build the unsigned transaction for a quote (MEMO_HASH = quote hash, maxTime = validUntil). Sign it with your own key.")
  .requiredOption("--quote <file>", "quote JSON from `pathfy quote --out`")
  .option("--allow-will-fail", "build even if the quote predicts failure (for demonstrations)")
  .action(async (o) => {
    const q = await loadQuote(o.quote);
    const acc = await getAccount(clientFor(q.network), q.source.account);
    if (!acc) program.error(`source account ${q.source.account} does not exist on ${q.network}`);
    try {
      console.log(buildPaymentTx(q, { sequence: acc!.sequence, allowWillFail: o.allowWillFail }).toXDR());
    } catch (e) {
      if (e instanceof SettleRefused) program.error(e.message);
      throw e;
    }
  });

program
  .command("submit")
  .description("Submit a signed transaction for a quote, then print the receipt. 504s are polled by hash, never resubmitted.")
  .requiredOption("--quote <file>", "quote JSON")
  .option("--xdr <base64>", "signed transaction envelope")
  .option("--sign-with-env <VAR>", "TESTNET ONLY: build and sign locally with the secret key in this environment variable")
  .option("--allow-will-fail", "with --sign-with-env: build even if the quote predicts failure")
  .option("--out <file>", "write the receipt JSON to a file")
  .action(async (o) => {
    const q = await loadQuote(o.quote);
    const c = clientFor(q.network);
    let xdrB64: string | undefined = o.xdr;
    try {
      if (!xdrB64 && o.signWithEnv) {
        if (q.network !== "testnet") program.error("--sign-with-env is testnet-only; sign mainnet transactions with your own wallet");
        const secret = process.env[o.signWithEnv];
        if (!secret) program.error(`environment variable ${o.signWithEnv} is not set`);
        const kp = Keypair.fromSecret(secret!);
        if (kp.publicKey() !== q.source.account) program.error("the key does not belong to the quote's source account");
        const acc = await getAccount(c, q.source.account);
        const tx = buildPaymentTx(q, { sequence: acc!.sequence, allowWillFail: o.allowWillFail });
        tx.sign(kp);
        xdrB64 = tx.toXDR();
      }
      if (!xdrB64) program.error("give --xdr <signed envelope> or --sign-with-env <VAR>");
      const out = await submitQuotedTx(c, xdrB64!, q);
      console.log(`submit         ${out.status}${out.duplicate ? " (already in ledger)" : ""}${out.polled ? " (after polling)" : ""}  tx ${out.hash}`);
      for (const n of out.notes) console.log(`               ${n}`);
      if (out.status === "REJECTED" || out.status === "EXPIRED") {
        const code = out.resultCodes?.transaction ?? "tx_too_late";
        const e = explain(code);
        console.log(`${e.title}: ${e.cause}\n→ ${e.remedy}`);
        process.exitCode = 2;
        return;
      }
      const r = await fetchReceipt(c, q, out.hash);
      if (!r) program.error("transaction not found after submission");
      if (o.out) await writeFile(o.out, JSON.stringify(r, null, 2));
      console.log(describeReceipt(r!, q).join("\n"));
      process.exitCode = r!.successful ? 0 : 2;
    } catch (e) {
      if (e instanceof SettleRefused) program.error(e.message);
      throw e;
    }
  });

program
  .command("receipt")
  .description("Verify a settled transaction against its quote (read-only).")
  .argument("<txHash>")
  .requiredOption("--quote <file>", "quote JSON")
  .option("--json", "print the receipt as JSON")
  .action(async (hash, o) => {
    const q = await loadQuote(o.quote);
    const r = await fetchReceipt(clientFor(q.network), q, hash);
    if (!r) program.error(`transaction ${hash} not found on ${q.network}`);
    console.log(o.json ? JSON.stringify(r, null, 2) : describeReceipt(r!, q).join("\n"));
    process.exitCode = r!.memoHashMatches && r!.txMatchesQuote && r!.quoteHashValid ? 0 : 3;
  });

program
  .command("watch")
  .description("Re-price a quote against the current ledger: does its bound still hold? (read-only)")
  .requiredOption("--quote <file>", "quote JSON")
  .option("--every <seconds>", "repeat until the quote expires")
  .option("--json", "print JSON")
  .action(async (o) => {
    const q = await loadQuote(o.quote);
    const { watchQuote } = await import("./quote/watch.js");
    const c = clientFor(q.network);
    for (;;) {
      const w = await watchQuote(c, q);
      if (o.json) console.log(JSON.stringify(w));
      else {
        console.log(`${w.checkedAt}  ledger ${w.ledger}  ${String(w.secondsLeft).padStart(3)} s left  ${w.status}  ${w.message}`);
        for (const l of w.legs)
          console.log(`  ${[assetName(q.source.asset), ...l.path.map((h) => assetName(h.asset)), assetName(q.destination.asset)].join(" → ")}: quoted ${l.quoted}, now ${l.current ?? "—"}${l.priceSource === "book-walk" ? " (book walk)" : ""}, bound ${l.bound}, allowance used ${l.allowanceUsed === null ? "—" : Math.round(l.allowanceUsed * 100) + "%"}, depth ${l.depthVerdict} ${l.headroomRatio}×`);
      }
      process.exitCode = w.status === "HOLDS" ? 0 : w.status === "AT_RISK" ? 1 : 2;
      if (!o.every || w.status === "EXPIRED") break;
      await new Promise((r) => setTimeout(r, Number(o.every) * 1000));
    }
  });

program
  .command("explain")
  .description("Explain a path payment result code in plain language.")
  .argument("<code>", "e.g. PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST, op_no_trust, tx_too_late")
  .action((code) => {
    const e = explain(code);
    console.log(`${e.title}\ncause   ${e.cause}\nremedy  ${e.remedy}${e.preventedBy ? `\ncaught by pre-flight check ${e.preventedBy}` : ""}`);
  });

program
  .command("serve")
  .description("Run the REST API and the explorer (env: PORT, PATHFY_DB, PATHFY_NETWORKS, CORRIDOR_REFRESH_MIN)")
  .action(async () => {
    const { main } = await import("./api/main.js");
    await main();
  });

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("cli.ts")) {
  program.parseAsync().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
