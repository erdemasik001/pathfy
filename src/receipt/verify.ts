/**
 * Receipt: what the ledger says happened, checked against the quote.
 *
 * Everything is read from the chain — the transaction record (envelope,
 * memo, result) — and compared with the quote JSON. A third party holding
 * only the quote and the tx hash can reproduce every field.
 */
import { assetEquals, assetName, type AssetRef } from "../assets.js";
import type { HorizonClient } from "../horizon/client.js";
import { verifyQuoteHash } from "../quote/build.js";
import type { PathHop, Quote } from "../quote/types.js";
import { parseTx, txMismatches } from "../settle/transaction.js";
import { explain, type Explanation } from "./explain.js";
import { chainFromFills, decodeResult, type Fill } from "./result.js";

export interface Receipt {
  quoteId: string;
  quoteHash: string;
  txHash: string;
  ledger: number;
  successful: boolean;
  /** Full XDR result code, e.g. PATH_PAYMENT_STRICT_RECEIVE_SUCCESS, or a tx_* code. */
  resultCode: string;
  actualSourceAmount: string;
  actualDestAmount: string;
  /** Intermediate assets actually traversed, reconstructed from the fills. */
  actualPath: PathHop[];
  /** Every offer / pool the payment consumed. */
  fills: Fill[];
  /** Split quotes: what each path payment actually did, in order. */
  legs?: Array<{ path: PathHop[]; paid: string; delivered: string; withinBound: boolean }>;
  /**
   * How the transaction is tied to the quote. MEMO_HASH: the memo is the quote hash (on-chain).
   * QUOTE_RECORD: the recipient needed its own memo, so the tie is the quote record matching the transaction.
   */
  binding: "MEMO_HASH" | "QUOTE_RECORD";
  /** The tx's MEMO_HASH equals the quote's canonical hash (false for QUOTE_RECORD binding). */
  memoHashMatches: boolean;
  /** The tx's memo is the one the quote prescribes (MEMO_HASH, or the recipient's memo). */
  memoMatches: boolean;
  /** The quote JSON itself still hashes to its canonicalHash. */
  quoteHashValid: boolean;
  /** Envelope fields (source, destination, assets, path, bounds, maxTime) equal the quote's. */
  txMatchesQuote: boolean;
  mismatches: string[];
  withinQuotedBounds: boolean;
  /** Positive = worse for the payer than quoted. strict_receive: extra source spent; strict_send: less delivered. */
  deviationBps: number | null;
  feeCharged: string;
  settledAt: string;
  explanation: Explanation;
}

interface TxRecord {
  hash: string;
  ledger: number;
  successful: boolean;
  created_at: string;
  memo_type: string;
  memo?: string;
  envelope_xdr: string;
  result_xdr: string;
}

function sumFor(fills: Fill[], side: "paid" | "received", asset: AssetRef): number {
  return fills.filter((f) => assetEquals(f[side].asset, asset)).reduce((s, f) => s + Number(f[side].amount), 0);
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Pure: build the receipt from a Horizon transaction record and the quote. */
export function receiptFrom(q: Quote, rec: TxRecord): Receipt {
  const decoded = decodeResult(rec.result_xdr);
  const resultCode = decoded.opCode ?? decoded.txCode;
  const ok = rec.successful && decoded.opCode?.endsWith("_SUCCESS") === true;

  const memoHashMatches = rec.memo_type === "hash" && !!rec.memo && Buffer.from(rec.memo, "base64").toString("hex") === q.canonicalHash;
  // Horizon returns MEMO_TEXT as text and MEMO_ID as a decimal string.
  const memoMatches = q.memo ? rec.memo_type === q.memo.type && rec.memo === q.memo.value : memoHashMatches;
  let mismatches: string[];
  try {
    mismatches = txMismatches(parseTx(rec.envelope_xdr, q), q);
  } catch (e) {
    mismatches = [`envelope could not be parsed: ${(e as Error).message}`];
  }

  const src = q.source.asset;
  const dst = q.destination.asset;
  // Source spent = what was paid in the source asset on fills that started from it.
  // Same-asset payments have no fills: source = delivered.
  const sameAsset = assetEquals(src, dst);
  const actualSource = ok ? (sameAsset ? Number(decoded.delivered) : firstHopPaid(decoded.fills, src)) : 0;
  const actualDest = ok ? Number(decoded.delivered) : 0;

  const pathOf = (fills: Fill[]): PathHop[] => {
    const chain = chainFromFills(src, dst, fills);
    return chain ? chain.slice(1, -1).map((asset) => ({ asset })) : [];
  };
  const legs =
    ok && q.legs?.length && decoded.ops.length === q.legs.length
      ? decoded.ops.map((o, i) => {
          const paid = sameAsset ? Number(o.delivered) : firstHopPaid(o.fills, src);
          return {
            path: pathOf(o.fills),
            paid: paid.toFixed(7),
            delivered: o.delivered ?? "0.0000000",
            withinBound: paid <= Number(q.legs![i]!.sendMax) + 1e-7 && Math.abs(Number(o.delivered) - Number(q.legs![i]!.destAmount)) < 1e-7,
          };
        })
      : undefined;
  const actualPath: PathHop[] = ok ? (legs ? legs[0]!.path : pathOf(decoded.fills)) : [];

  let withinQuotedBounds = false;
  let deviationBps: number | null = null;
  if (ok) {
    if (q.mode === "strict_receive") {
      withinQuotedBounds =
        actualSource <= Number(q.sendMax) + 1e-7 && Math.abs(actualDest - Number(q.destAmount)) < 1e-7 && (legs ? legs.every((l) => l.withinBound) : true);
      if (q.quotedSourceAmount) deviationBps = r2(((actualSource - Number(q.quotedSourceAmount)) / Number(q.quotedSourceAmount)) * 10_000);
    } else {
      withinQuotedBounds = Math.abs(actualSource - Number(q.sendAmount)) < 1e-7 && actualDest >= Number(q.destMin) - 1e-7;
      if (q.quotedDestAmount) deviationBps = r2(((Number(q.quotedDestAmount) - actualDest) / Number(q.quotedDestAmount)) * 10_000);
    }
  }

  return {
    quoteId: q.id,
    quoteHash: q.canonicalHash,
    txHash: rec.hash,
    ledger: rec.ledger,
    successful: ok,
    resultCode,
    actualSourceAmount: actualSource.toFixed(7),
    actualDestAmount: actualDest.toFixed(7),
    actualPath,
    fills: decoded.fills,
    ...(legs ? { legs } : {}),
    binding: q.memo ? "QUOTE_RECORD" : "MEMO_HASH",
    memoHashMatches,
    memoMatches,
    quoteHashValid: verifyQuoteHash(q),
    txMatchesQuote: mismatches.length === 0,
    mismatches,
    withinQuotedBounds,
    deviationBps,
    feeCharged: decoded.feeCharged,
    settledAt: rec.created_at,
    explanation: explain(resultCode),
  };
}

/**
 * Amount of the source asset paid on the first hop. In a multi-hop path the
 * source asset is only ever paid on the first hop, so summing its "paid" side
 * is exact (an intermediate equal to the source asset is not a valid path).
 */
function firstHopPaid(fills: Fill[], src: AssetRef): number {
  return sumFor(fills, "paid", src);
}

export async function fetchReceipt(c: HorizonClient, q: Quote, txHash: string): Promise<Receipt | null> {
  const rec = await c.getOrNull<TxRecord>(`/transactions/${txHash}`);
  return rec ? receiptFrom(q, rec) : null;
}

export function describeReceipt(r: Receipt, q: Quote): string[] {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const lines = [
    `receipt for ${r.txHash} (ledger ${r.ledger})`,
    `result         ${r.resultCode}${r.successful ? "" : `  — ${r.explanation.title}`}`,
  ];
  if (!r.successful) {
    lines.push(`cause          ${r.explanation.cause}`, `remedy         ${r.explanation.remedy}`);
    if (r.explanation.preventedBy) {
      const pf = q.checks.find((c) => c.id === r.explanation.preventedBy);
      lines.push(`pre-flight     ${r.explanation.preventedBy} was ${pf?.status ?? "not run"} in quote ${q.id}`);
    }
  } else {
    lines.push(`paid           ${r.actualSourceAmount} ${src}  (quoted ${q.quotedSourceAmount ?? q.sendAmount}${q.sendMax ? `, sendMax ${q.sendMax}` : ""})`);
    lines.push(`delivered      ${r.actualDestAmount} ${dst}  (${q.destAmount ? `exact ${q.destAmount}` : `destMin ${q.destMin}`})`);
    if (r.legs)
      r.legs.forEach((l, i) =>
        lines.push(`leg ${i + 1}          ${[src, ...l.path.map((h) => assetName(h.asset)), dst].join(" → ")}: paid ${l.paid}, delivered ${l.delivered}${l.withinBound ? "" : " (OUTSIDE its bound)"}`),
      );
    else lines.push(`path           ${[src, ...r.actualPath.map((h) => assetName(h.asset)), dst].join(" → ")}`);
    for (const f of r.fills)
      lines.push(`  fill         ${f.venue === "liquidity_pool" ? "pool " + f.id.slice(0, 8) + "…" : "offer " + f.id}: ${f.paid.amount} ${assetName(f.paid.asset)} → ${f.received.amount} ${assetName(f.received.asset)}`);
    lines.push(`deviation      ${r.deviationBps} bps vs quote; within bounds: ${r.withinQuotedBounds}`);
  }
  if (r.binding === "QUOTE_RECORD")
    lines.push(
      `memo           ${r.memoMatches ? "matches" : "DOES NOT match"} the recipient's MEMO_${q.memo!.type.toUpperCase()} ${q.memo!.value}; bound to quote ${q.id} by its record, not on-chain`,
    );
  else lines.push(`MEMO_HASH      ${r.memoHashMatches ? "matches" : "DOES NOT match"} quote hash ${q.canonicalHash}`);
  lines.push(`quote JSON     ${r.quoteHashValid ? "hashes to its canonicalHash" : "HAS BEEN MODIFIED"}`);
  lines.push(`tx ↔ quote     ${r.txMatchesQuote ? "envelope matches the quote" : "MISMATCH: " + r.mismatches.join("; ")}`);
  return lines;
}
