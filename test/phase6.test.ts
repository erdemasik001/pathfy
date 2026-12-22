/**
 * Phase 6 features on real testnet transactions (fixtures) and a fake Horizon:
 * split receipts, strict send, recipient memos (SEP-29), depth watch.
 */
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { HorizonClient, type FetchLike } from "../src/horizon/client.js";
import { checkDestMemo } from "../src/preflight/checks/destination.js";
import { checkMalformed } from "../src/preflight/checks/malformed.js";
import { canonicalHash } from "../src/quote/canonical.js";
import type { Quote } from "../src/quote/types.js";
import { walkBooks, watchQuote } from "../src/quote/watch.js";
import { decodeResult } from "../src/receipt/result.js";
import { receiptFrom } from "../src/receipt/verify.js";
import { buildPaymentTx, txMismatches } from "../src/settle/transaction.js";
import { DST, ISSUER, SRC, USDC, XLM, account } from "./fixtures/factory.js";

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
const tx = (h: string) => load(`horizon/tx-${h}.json`);
const SPLIT_Q: Quote = load("quote-split.json");
const MEMO_Q: Quote = load("quote-memo.json");
const SEND_Q: Quote = load("quote-send.json");
const SPLIT_TX = tx("156a6b5e95430bffcfa752cd17c63b39e77cf9b25ac3f9e769c7ba8f53809bde");
const MEMO_TX = tx("b18ef9f09b646a11c2dced74e422a2cb92e45bd19cd6a303dc27531f1dbda8cc");
const SEND_TX = tx("dfbfecdcf4ec9134ab542e4f41d2732b76103777dd5989548652aded64108d5b");
const CROSS_TX = tx("229d6a5e608eddd96a259ba03dd462ff63a681f1c625fa24b49db167ffe1994e");

/** Re-issue a fixture quote for a fresh key and a fresh validity window. */
function reissue(q: Quote, kp: Keypair, over: Partial<Quote> = {}): Quote {
  const body: Record<string, unknown> = {
    ...q,
    source: { ...q.source, account: kp.publicKey() },
    validUntil: new Date((Math.floor(Date.now() / 1000) + 60) * 1000).toISOString(),
    ...over,
  };
  delete body.id;
  delete body.canonicalHash;
  const h = canonicalHash(body);
  return { ...(body as Omit<Quote, "id" | "canonicalHash">), id: `q_${h.slice(0, 16)}`, canonicalHash: h };
}

describe("OFFER_CROSS_SELF on chain", () => {
  it("the naive direct payment failed with OFFER_CROSS_SELF (control transaction)", () => {
    expect(decodeResult(CROSS_TX.result_xdr).opCode).toBe("PATH_PAYMENT_STRICT_RECEIVE_OFFER_CROSS_SELF");
  });

  it("the split transaction: two operations, three fills, 10 delivered in total", () => {
    const d = decodeResult(SPLIT_TX.result_xdr);
    expect(d.ops).toHaveLength(2);
    expect(d.ops.every((o) => o.opCode === "PATH_PAYMENT_STRICT_RECEIVE_SUCCESS")).toBe(true);
    expect(d.fills).toHaveLength(3);
    expect(d.delivered).toBe("10.0000000");
  });

  it("the split receipt reports each leg against its own bound", () => {
    const r = receiptFrom(SPLIT_Q, SPLIT_TX);
    expect(r).toMatchObject({ successful: true, memoHashMatches: true, txMatchesQuote: true, withinQuotedBounds: true, deviationBps: 0 });
    expect(r.legs).toHaveLength(2);
    expect(r.legs![0]!.path).toEqual([]);
    expect(r.legs![1]!.path).toEqual(SPLIT_Q.legs![1]!.path);
    expect(r.legs!.map((l) => l.delivered)).toEqual(SPLIT_Q.legs!.map((l) => l.destAmount));
    expect(r.legs!.every((l) => l.withinBound)).toBe(true);
  });

  it("a split quote builds one operation per leg", () => {
    const kp = Keypair.random();
    const q = reissue(SPLIT_Q, kp);
    const t = buildPaymentTx(q, { sequence: "1" });
    expect(t.operations).toHaveLength(2);
    expect(txMismatches(t, q)).toEqual([]);
  });
});

describe("strict send on chain", () => {
  it("spent exactly sendAmount and delivered at least destMin", () => {
    const r = receiptFrom(SEND_Q, SEND_TX);
    expect(r.resultCode).toBe("PATH_PAYMENT_STRICT_SEND_SUCCESS");
    expect(r).toMatchObject({ memoHashMatches: true, txMatchesQuote: true, withinQuotedBounds: true });
    expect(r.actualSourceAmount).toBe(Number(SEND_Q.sendAmount).toFixed(7));
    expect(Number(r.actualDestAmount)).toBeGreaterThanOrEqual(Number(SEND_Q.destMin));
  });
});

describe("recipient memo (SEP-29)", () => {
  it("validates the memo", () => {
    const req = { mode: "strict_receive" as const, source: SRC, sourceAsset: XLM, destination: DST, destAsset: USDC, destAmount: "1" };
    expect(checkMalformed({ ...req, destMemo: { type: "id", value: "4242" } }).status).toBe("PASS");
    expect(checkMalformed({ ...req, destMemo: { type: "id", value: "18446744073709551616" } }).status).toBe("FAIL");
    expect(checkMalformed({ ...req, destMemo: { type: "id", value: "-1" } }).status).toBe("FAIL");
    expect(checkMalformed({ ...req, destMemo: { type: "text", value: "x".repeat(29) } }).status).toBe("FAIL");
  });

  it("DEST_MEMO_POLICY: WARN without a memo when required, PASS with one", () => {
    const exch = account({ id: DST, data: { "config.memo_required": "MQ==" } });
    expect(checkDestMemo(exch).status).toBe("WARN");
    expect(checkDestMemo(exch, { type: "id", value: "4242" })).toMatchObject({ status: "PASS" });
    expect(checkDestMemo(exch, { type: "id", value: "4242" }).evidence).toContain("instead of MEMO_HASH");
  });

  it("the transaction carries the recipient memo; the receipt binds by quote record", () => {
    const r = receiptFrom(MEMO_Q, MEMO_TX);
    expect(MEMO_TX.memo_type).toBe("id");
    expect(r).toMatchObject({ binding: "QUOTE_RECORD", memoMatches: true, memoHashMatches: false, txMatchesQuote: true, quoteHashValid: true, successful: true });
  });

  it("a different memo is a mismatch", () => {
    const kp = Keypair.random();
    const q = reissue(MEMO_Q, kp);
    const t = buildPaymentTx(q, { sequence: "1" });
    expect(t.memo.type).toBe("id");
    expect(txMismatches(t, q)).toEqual([]);
    const other = reissue(MEMO_Q, kp, { memo: { type: "id", value: "1" } });
    expect(txMismatches(t, other)).toContain("memo: expected MEMO_ID 1");
  });
});

// ---- depth watch over a fake Horizon ----

function horizonWith(sourceAmount: string | null, closedAt = "2100-01-01T00:00:00Z") {
  const fetch: FetchLike = async (url) => {
    const p = new URL(url).pathname;
    const body =
      p === "/ledgers"
        ? { _embedded: { records: [{ sequence: 900, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100, closed_at: closedAt }] } }
        : p === "/paths/strict-receive"
          ? {
              _embedded: {
                records:
                  sourceAmount === null
                    ? []
                    : [
                        {
                          source_asset_type: "native",
                          source_amount: sourceAmount,
                          destination_asset_type: "credit_alphanum4",
                          destination_asset_code: "USDC",
                          destination_asset_issuer: ISSUER,
                          destination_amount: "10.0000000",
                          path: [],
                        },
                      ],
              },
            }
          : undefined;
    return body ? { ok: true, status: 200, json: async () => body, text: async () => "" } : { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  return new HorizonClient({ baseUrl: "https://h", network: "testnet", fetch, requestsPerHour: 0 });
}

describe("watchQuote", () => {
  const kp = Keypair.random();
  const q = reissue(load("quote-settle.json"), kp, {
    destination: { account: DST, asset: USDC },
    quotedSourceAmount: "90.0000000",
    sendMax: "90.2250000",
    destAmount: "10",
    path: [],
  });
  const deep = async () => ({ asks: [{ price: 9, amount: 1000 }], pools: [] });
  const thin = async () => ({ asks: [{ price: 9, amount: 11 }], pools: [] });
  const now = () => new Date(Date.parse(q.validUntil) - 30_000);

  it("HOLDS when the price is unchanged", async () => {
    const w = await watchQuote(horizonWith("90.0000000"), q, { now, fetchHop: deep });
    expect(w).toMatchObject({ status: "HOLDS", secondsLeft: 30 });
    expect(w.legs[0]).toMatchObject({ current: "90.0000000", priceSource: "horizon", allowanceUsed: 0 });
  });
  it("AT_RISK when most of the slippage allowance is used", async () => {
    const w = await watchQuote(horizonWith("90.2000000"), q, { now, fetchHop: deep });
    expect(w.status).toBe("AT_RISK");
    expect(w.legs[0]!.allowanceUsed).toBeCloseTo(0.8889, 3);
  });
  it("AT_RISK when the path has become THIN", async () => {
    expect((await watchQuote(horizonWith("90.0000000"), q, { now, fetchHop: thin })).status).toBe("AT_RISK");
  });
  it("BREACHED when the price is past sendMax (the payment would fail OVER_SENDMAX)", async () => {
    const w = await watchQuote(horizonWith("95.0000000"), q, { now, fetchHop: deep });
    expect(w.status).toBe("BREACHED");
    expect(w.message).toContain("OVER_SENDMAX");
  });
  it("falls back to walking the books when Horizon no longer lists the path", async () => {
    const w = await watchQuote(horizonWith(null), q, { now, fetchHop: deep });
    expect(w.legs[0]).toMatchObject({ priceSource: "book-walk", current: "90.0000000" });
    expect(w.status).toBe("HOLDS");
  });
  it("PATH_GONE when nothing can fill it, EXPIRED after validUntil", async () => {
    const none = async () => ({ asks: [], pools: [] });
    expect((await watchQuote(horizonWith(null), q, { now, fetchHop: none })).status).toBe("PATH_GONE");
    const later = () => new Date(Date.parse(q.validUntil) + 1000);
    expect((await watchQuote(horizonWith("90.0000000"), q, { now: later, fetchHop: deep })).status).toBe("EXPIRED");
  });
  it("walkBooks prices both directions", () => {
    expect(walkBooks(true, [[{ price: 2, amount: 100 }], [{ price: 3, amount: 100 }]], 3)).toBe(18);
    expect(walkBooks(false, [[{ price: 2, amount: 100 }]], 10)).toBe(5);
    expect(walkBooks(true, [[{ price: 2, amount: 1 }]], 3)).toBeNull();
  });
});
