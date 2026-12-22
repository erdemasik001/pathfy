/**
 * Transaction construction from a quote, and the inverse: proving a signed
 * transaction is exactly the one the quote describes.
 *
 * The transaction carries:
 *   - one PathPaymentStrictReceive / PathPaymentStrictSend with Pathfy's bound
 *     (one per leg when the quote is split to avoid OFFER_CROSS_SELF)
 *   - MEMO_HASH = the quote's canonical SHA-256 (32 bytes)
 *   - timebounds.maxTime = quote.validUntil (an expired quote cannot settle)
 *   - fee = FEE_CAP_STROOPS per operation (surge-pricing guidance)
 * Pathfy never holds keys: the caller signs.
 */
import {
  Account,
  Asset,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
  type FeeBumpTransaction,
} from "@stellar/stellar-sdk";
import { assetEquals, fromHorizon, type AssetRef } from "../assets.js";
import { NETWORKS } from "../horizon/client.js";
import { FEE_CAP_STROOPS } from "../preflight/types.js";
import { maxTimeOf, verifyQuoteHash } from "../quote/build.js";
import type { Quote } from "../quote/types.js";

export class SettleRefused extends Error {}

export const toSdkAsset = (a: AssetRef): Asset => (a.type === "native" ? Asset.native() : new Asset(a.code, a.issuer));

export function fromSdkAsset(a: Asset): AssetRef {
  return a.isNative() ? { type: "native" } : fromHorizon({ asset_type: a.getAssetType(), asset_code: a.getCode(), asset_issuer: a.getIssuer() });
}

export interface BuildTxOptions {
  /** Current sequence number of the source account (string, as Horizon returns it). */
  sequence: string;
  /** Unix seconds; defaults to Date.now(). */
  nowSec?: number;
  /** Build even if the quote's verdict is WILL_FAIL (used to demonstrate failures). */
  allowWillFail?: boolean;
}

/** Refuse quotes that are tampered, expired or predicted to fail. */
export function assertSettleable(q: Quote, nowSec: number, allowWillFail = false): void {
  if (!verifyQuoteHash(q)) throw new SettleRefused("quote hash does not verify: the quote was modified");
  if (nowSec >= maxTimeOf(q)) throw new SettleRefused(`quote expired at ${q.validUntil}; request a new quote`);
  if (q.verdict === "WILL_FAIL" && !allowWillFail) {
    const failed = q.checks.filter((c) => c.status === "FAIL").map((c) => c.maps_to);
    throw new SettleRefused(`quote verdict is WILL_FAIL (${failed.join(", ")}); fix the failing checks and re-quote`);
  }
  if (q.mode === "strict_receive" && !q.sendMax) throw new SettleRefused("quote has no sendMax (no path)");
  if (q.mode === "strict_send" && !q.destMin) throw new SettleRefused("quote has no destMin (no path)");
}

export function buildPaymentTx(q: Quote, opts: BuildTxOptions): Transaction {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  assertSettleable(q, nowSec, opts.allowWillFail);

  const ops = expectedOps(q).map((e) =>
    q.mode === "strict_receive"
      ? Operation.pathPaymentStrictReceive({
          sendAsset: toSdkAsset(q.source.asset),
          sendMax: e.sendMax!,
          destination: q.destination.account,
          destAsset: toSdkAsset(q.destination.asset),
          destAmount: e.destAmount!,
          path: e.path.map(toSdkAsset),
        })
      : Operation.pathPaymentStrictSend({
          sendAsset: toSdkAsset(q.source.asset),
          sendAmount: e.sendAmount!,
          destination: q.destination.account,
          destAsset: toSdkAsset(q.destination.asset),
          destMin: e.destMin!,
          path: e.path.map(toSdkAsset),
        }),
  );

  // `fee` is per operation: a split quote reserves one fee cap per leg.
  const builder = new TransactionBuilder(new Account(q.source.account, opts.sequence), {
    fee: FEE_CAP_STROOPS.toString(),
    networkPassphrase: NETWORKS[q.network].passphrase,
    timebounds: { minTime: 0, maxTime: maxTimeOf(q) },
  });
  for (const op of ops) builder.addOperation(op);
  return builder.addMemo(memoOf(q)).build();
}

/** MEMO_HASH = quote hash, unless the recipient needs its own memo (then the quote record is the binding). */
export function memoOf(q: Quote): Memo {
  if (!q.memo) return Memo.hash(q.canonicalHash);
  return q.memo.type === "id" ? Memo.id(q.memo.value) : Memo.text(q.memo.value);
}

interface ExpectedOp {
  path: AssetRef[];
  sendMax?: string;
  destAmount?: string;
  sendAmount?: string;
  destMin?: string;
}

/** The operations a quote's transaction must contain, in order: one per leg, or one. */
export function expectedOps(q: Quote): ExpectedOp[] {
  if (q.legs?.length)
    return q.legs.map((l) => ({ path: l.path.map((h) => h.asset), sendMax: l.sendMax, destAmount: l.destAmount }));
  return [
    {
      path: q.path.map((h) => h.asset),
      sendMax: q.sendMax,
      destAmount: q.destAmount,
      sendAmount: q.sendAmount,
      destMin: q.destMin,
    },
  ];
}
/**
 * Compare a (signed) transaction with the quote, field by field.
 * Returns the list of mismatches; empty means the transaction is the quoted one.
 */
export function txMismatches(tx: Transaction | FeeBumpTransaction, q: Quote): string[] {
  const m: string[] = [];
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  if (inner.networkPassphrase !== NETWORKS[q.network].passphrase) m.push(`network: expected ${q.network}`);
  if (inner.source !== q.source.account) m.push(`source: ${inner.source} ≠ ${q.source.account}`);
  if (q.memo) {
    const v = inner.memo.value === null ? "" : Buffer.isBuffer(inner.memo.value) ? inner.memo.value.toString("utf8") : String(inner.memo.value);
    if (inner.memo.type !== q.memo.type || v !== q.memo.value) m.push(`memo: expected MEMO_${q.memo.type.toUpperCase()} ${q.memo.value}`);
  } else if (inner.memo.type !== "hash" || Buffer.from(inner.memo.value as Buffer).toString("hex") !== q.canonicalHash)
    m.push(`memo: expected MEMO_HASH ${q.canonicalHash}`);
  const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
  if (maxTime !== maxTimeOf(q)) m.push(`timebounds.maxTime: ${maxTime} ≠ ${maxTimeOf(q)}`);
  const want = expectedOps(q);
  if (inner.operations.length !== want.length) {
    m.push(`expected exactly ${want.length} operation(s), got ${inner.operations.length}`);
    return m;
  }
  const expectType = q.mode === "strict_receive" ? "pathPaymentStrictReceive" : "pathPaymentStrictSend";
  const eq = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && Number(a) === Number(b);
  inner.operations.forEach((op, i) => {
    const e = want[i]!;
    const at = want.length > 1 ? ` (operation ${i + 1})` : "";
    if (op.source && op.source !== q.source.account) m.push(`operation source${at}: ${op.source}`);
    if (op.type !== expectType) {
      m.push(`operation${at}: ${op.type} ≠ ${expectType}`);
      return;
    }
    // Both result types share these fields; read them structurally.
    const o = op as unknown as {
      destination: string;
      sendAsset: Asset;
      destAsset: Asset;
      path: Asset[];
      sendMax?: string;
      destAmount?: string;
      sendAmount?: string;
      destMin?: string;
    };
    if (o.destination !== q.destination.account) m.push(`destination${at}: ${o.destination}`);
    if (!assetEquals(fromSdkAsset(o.sendAsset), q.source.asset)) m.push(`sendAsset differs${at}`);
    if (!assetEquals(fromSdkAsset(o.destAsset), q.destination.asset)) m.push(`destAsset differs${at}`);
    if (o.path.length !== e.path.length || o.path.some((a, j) => !assetEquals(fromSdkAsset(a), e.path[j]!))) m.push(`path differs${at}`);
    if (q.mode === "strict_receive") {
      if (!eq(o.sendMax, e.sendMax)) m.push(`sendMax${at}: ${o.sendMax} ≠ ${e.sendMax}`);
      if (!eq(o.destAmount, e.destAmount)) m.push(`destAmount${at}: ${o.destAmount} ≠ ${e.destAmount}`);
    } else {
      if (!eq(o.sendAmount, e.sendAmount)) m.push(`sendAmount${at}: ${o.sendAmount} ≠ ${e.sendAmount}`);
      if (!eq(o.destMin, e.destMin)) m.push(`destMin${at}: ${o.destMin} ≠ ${e.destMin}`);
    }
  });
  return m;
}

export function parseTx(xdrB64: string, q: Quote): Transaction | FeeBumpTransaction {
  return TransactionBuilder.fromXDR(xdrB64, NETWORKS[q.network].passphrase);
}

export function txHashHex(tx: Transaction | FeeBumpTransaction): string {
  return Buffer.from(tx.hash()).toString("hex");
}
