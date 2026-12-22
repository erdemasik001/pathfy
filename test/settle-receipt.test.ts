/**
 * Settlement and receipts. Receipt tests run on real testnet transactions
 * captured as fixtures (test/fixtures/horizon), never on the live network.
 */
import { readFileSync } from "node:fs";
import { Keypair, Memo, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { HorizonClient, NETWORKS, type FetchLike } from "../src/horizon/client.js";
import { canonicalHash } from "../src/quote/canonical.js";
import { maxTimeOf } from "../src/quote/build.js";
import type { Quote } from "../src/quote/types.js";
import { EXPLAINED_CODES, explain, normalizeCode } from "../src/receipt/explain.js";
import { chainFromFills, decodeResult } from "../src/receipt/result.js";
import { receiptFrom } from "../src/receipt/verify.js";
import { submitQuotedTx } from "../src/settle/submit.js";
import { SettleRefused, buildPaymentTx, txHashHex, txMismatches } from "../src/settle/transaction.js";
import { USDC, XLM, EURC } from "./fixtures/factory.js";

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
const SETTLE_Q: Quote = load("quote-settle.json");
const FAIL_Q: Quote = load("quote-fail.json");
const SETTLE_TX = load("horizon/tx-f6628689f34a5016253b34c3524866038edf15def0185f3559a30c1357162a1d.json");
const FAIL_TX = load("horizon/tx-4ea8245ef3093df14fe2f17ff5a0aaedbf054ad47f75a6a19bc3a86462ee4db0.json");

/** Re-sign a quote under a fresh key so tests can build and sign transactions. */
function quoteFor(kp: Keypair, over: Partial<Quote> = {}, validFor = 60): Quote {
  const nowSec = Math.floor(Date.now() / 1000);
  const body: Record<string, unknown> = {
    ...SETTLE_Q,
    source: { ...SETTLE_Q.source, account: kp.publicKey() },
    validUntil: new Date((nowSec + validFor) * 1000).toISOString(),
    ...over,
  };
  delete body.id;
  delete body.canonicalHash;
  const h = canonicalHash(body);
  return { ...(body as Omit<Quote, "id" | "canonicalHash">), id: `q_${h.slice(0, 16)}`, canonicalHash: h };
}

describe("buildPaymentTx", () => {
  const kp = Keypair.random();
  const q = quoteFor(kp);

  it("puts the quote hash in MEMO_HASH and validUntil in maxTime", () => {
    const tx = buildPaymentTx(q, { sequence: "100" });
    expect(tx.memo.type).toBe("hash");
    expect(Buffer.from(tx.memo.value as Buffer).toString("hex")).toBe(q.canonicalHash);
    expect(Number(tx.timeBounds!.maxTime)).toBe(maxTimeOf(q));
    expect(tx.fee).toBe("100000");
    expect(tx.networkPassphrase).toBe(NETWORKS.testnet.passphrase);
    expect(txMismatches(tx, q)).toEqual([]);
  });

  it("refuses an expired quote", () => {
    expect(() => buildPaymentTx(quoteFor(kp, {}, -1), { sequence: "1" })).toThrow(/expired/);
  });

  it("refuses a tampered quote", () => {
    expect(() => buildPaymentTx({ ...q, sendMax: "1.0000000" }, { sequence: "1" })).toThrow(/modified/);
  });

  it("refuses WILL_FAIL unless explicitly allowed", () => {
    const failing = quoteFor(kp, { verdict: "WILL_FAIL", checks: FAIL_Q.checks });
    expect(() => buildPaymentTx(failing, { sequence: "1" })).toThrow(SettleRefused);
    expect(() => buildPaymentTx(failing, { sequence: "1", allowWillFail: true })).not.toThrow();
  });

  it("detects a signed transaction that differs from the quote", () => {
    const other = quoteFor(kp, { sendMax: "999.0000000" });
    const tx = buildPaymentTx(other, { sequence: "1" });
    expect(txMismatches(tx, q).join(" ")).toMatch(/sendMax.*memo|memo.*sendMax/s);
  });

  it("detects a swapped memo", () => {
    const tx = buildPaymentTx(q, { sequence: "1" });
    const rebuilt = TransactionBuilder.cloneFrom(tx, { fee: "100000" }).addMemo(Memo.hash("00".repeat(32))).build();
    expect(txMismatches(rebuilt, q)).toEqual([`memo: expected MEMO_HASH ${q.canonicalHash}`]);
  });
});

// ---- submit over a scripted Horizon ----

interface Script {
  existing?: unknown; // GET /transactions/{hash} before submitting
  post: { status: number; body: unknown } | "throw";
  afterPoll?: Array<unknown | null>; // successive GET /transactions/{hash} results while polling
  ledgerClosedAt?: string;
}

function scripted(s: Script) {
  let gets = 0;
  let posts = 0;
  const polls = [...(s.afterPoll ?? [])];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const respond = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (init?.method === "POST") {
      posts++;
      if (s.post === "throw") throw new Error("socket hang up");
      return respond(s.post.status, s.post.body);
    }
    if (u.pathname.startsWith("/transactions/")) {
      const first = gets++ === 0;
      const body = first ? s.existing : polls.length ? polls.shift() : null;
      return body ? respond(200, body) : respond(404, {});
    }
    if (u.pathname === "/ledgers") return respond(200, { _embedded: { records: [{ closed_at: s.ledgerClosedAt ?? "2100-01-01T00:00:00Z" }] } });
    return respond(404, {});
  };
  return { client: new HorizonClient({ baseUrl: "https://h", fetch, requestsPerHour: 0 }), posts: () => posts, gets: () => gets };
}

describe("submitQuotedTx", () => {
  const kp = Keypair.random();
  const q = quoteFor(kp);
  const signed = () => {
    const tx = buildPaymentTx(q, { sequence: String(Math.floor(Math.random() * 1e9)) });
    tx.sign(kp);
    return { xdr: tx.toXDR(), hash: txHashHex(tx) };
  };
  const fast = { sleep: async () => {}, pollMs: 0 };

  it("returns SUCCESS on 200", async () => {
    const s = scripted({ post: { status: 200, body: { ledger: 9 } } });
    const t = signed();
    const r = await submitQuotedTx(s.client, t.xdr, q, fast);
    expect(r).toMatchObject({ status: "SUCCESS", hash: t.hash, ledger: 9, duplicate: false });
  });

  it("does not resubmit a hash already in the ledger", async () => {
    const t = signed();
    const s = scripted({ existing: { hash: t.hash, ledger: 5, successful: true }, post: { status: 500, body: {} } });
    const r = await submitQuotedTx(s.client, t.xdr, q, fast);
    expect(r).toMatchObject({ status: "SUCCESS", duplicate: true, ledger: 5 });
    expect(s.posts()).toBe(0);
  });

  it("on 504 polls by hash instead of resubmitting, and finds the late inclusion", async () => {
    const t = signed();
    const s = scripted({ post: { status: 504, body: "Gateway Timeout" }, afterPoll: [null, null, { hash: t.hash, ledger: 11, successful: true }] });
    const r = await submitQuotedTx(s.client, t.xdr, q, fast);
    expect(r).toMatchObject({ status: "SUCCESS", polled: true, ledger: 11 });
    expect(s.posts()).toBe(1);
  });

  it("on a network error also polls, never posts twice", async () => {
    const t = signed();
    const s = scripted({ post: "throw", afterPoll: [{ hash: t.hash, ledger: 12, successful: false }] });
    const r = await submitQuotedTx(s.client, t.xdr, q, fast);
    expect(r.status).toBe("FAILED");
    expect(s.posts()).toBe(1);
  });

  it("never posts once maxTime has passed", async () => {
    const t = signed();
    const after = new Date((maxTimeOf(q) + 6) * 1000).toISOString();
    const s = scripted({ post: { status: 200, body: {} }, ledgerClosedAt: after });
    const r = await submitQuotedTx(s.client, t.xdr, q, { ...fast, nowSec: () => maxTimeOf(q) + 10 });
    expect(r).toMatchObject({ status: "EXPIRED", resultCodes: { transaction: "tx_too_late" } });
    expect(s.posts()).toBe(0);
  });

  it("declares EXPIRED only after a ledger closes past maxTime", async () => {
    const t = signed();
    const after = new Date((maxTimeOf(q) + 6) * 1000).toISOString();
    const s = scripted({ post: { status: 504, body: "" }, ledgerClosedAt: after });
    let ticks = 0; // valid when submitted, expires while polling
    const r = await submitQuotedTx(s.client, t.xdr, q, { ...fast, nowSec: () => maxTimeOf(q) + (ticks++ < 2 ? -5 : 10) });
    expect(s.posts()).toBe(1);
    expect(r.status).toBe("EXPIRED");
    expect(r.notes.join(" ")).toContain("can never be applied");
  });

  it("maps tx_failed to FAILED and other 400s to REJECTED", async () => {
    const t1 = signed();
    const failed = scripted({
      post: { status: 400, body: { extras: { result_codes: { transaction: "tx_failed", operations: ["op_no_trust"] } } } },
      afterPoll: [{ hash: t1.hash, ledger: 3, successful: false }],
    });
    expect(await submitQuotedTx(failed.client, t1.xdr, q, fast)).toMatchObject({ status: "FAILED", ledger: 3 });
    const t2 = signed();
    const bad = scripted({ post: { status: 400, body: { extras: { result_codes: { transaction: "tx_bad_seq" } } } } });
    expect(await submitQuotedTx(bad.client, t2.xdr, q, fast)).toMatchObject({ status: "REJECTED", resultCodes: { transaction: "tx_bad_seq" } });
  });

  it("shares one attempt between concurrent submissions of the same transaction", async () => {
    const t = signed();
    const s = scripted({ post: { status: 200, body: { ledger: 1 } } });
    const [a, b] = await Promise.all([submitQuotedTx(s.client, t.xdr, q, fast), submitQuotedTx(s.client, t.xdr, q, fast)]);
    expect(a).toBe(b);
    expect(s.posts()).toBe(1);
  });

  it("refuses a transaction that does not match the quote", async () => {
    const other = quoteFor(kp, { sendMax: "999.0000000" });
    const tx = buildPaymentTx(other, { sequence: "1" });
    tx.sign(kp);
    const s = scripted({ post: { status: 200, body: {} } });
    await expect(submitQuotedTx(s.client, tx.toXDR(), q, fast)).rejects.toThrow(/does not match/);
    expect(s.posts()).toBe(0);
  });
});

describe("decodeResult (real testnet results)", () => {
  it("reads a successful path payment and its order book fill", () => {
    const d = decodeResult(SETTLE_TX.result_xdr);
    expect(d.txCode).toBe("tx_success");
    expect(d.opCode).toBe("PATH_PAYMENT_STRICT_RECEIVE_SUCCESS");
    expect(d.delivered).toBe("100.0000000");
    expect(d.fills).toHaveLength(1);
    expect(d.fills[0]).toMatchObject({ venue: "order_book", paid: { asset: XLM, amount: "500.0000000" }, received: { amount: "100.0000000" } });
  });
  it("reads a failed path payment", () => {
    const d = decodeResult(FAIL_TX.result_xdr);
    expect(d.txCode).toBe("tx_failed");
    expect(d.opCode).toBe("PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST");
    expect(d.fills).toEqual([]);
  });
});

describe("chainFromFills", () => {
  const fill = (paid: typeof XLM, received: typeof XLM) => ({
    venue: "order_book" as const,
    id: "1",
    paid: { asset: paid, amount: "1" },
    received: { asset: received, amount: "1" },
  });
  it("follows paid → received from source to destination", () => {
    expect(chainFromFills(XLM, EURC, [fill(USDC, EURC), fill(XLM, USDC), fill(XLM, USDC)])).toEqual([XLM, USDC, EURC]);
  });
  it("returns null when the fills do not connect", () => {
    expect(chainFromFills(XLM, EURC, [fill(XLM, USDC)])).toBeNull();
  });
});

describe("receiptFrom (real testnet transactions)", () => {
  it("settlement: memo matches, envelope matches, within bounds, zero deviation", () => {
    const r = receiptFrom(SETTLE_Q, SETTLE_TX);
    expect(r).toMatchObject({
      successful: true,
      resultCode: "PATH_PAYMENT_STRICT_RECEIVE_SUCCESS",
      memoHashMatches: true,
      quoteHashValid: true,
      txMatchesQuote: true,
      withinQuotedBounds: true,
      deviationBps: 0,
      actualSourceAmount: "500.0000000",
      actualDestAmount: "100.0000000",
      actualPath: [],
      ledger: SETTLE_TX.ledger,
    });
  });

  it("deliberate failure: NO_TRUST, explained, and tied to the pre-flight check that predicted it", () => {
    const r = receiptFrom(FAIL_Q, FAIL_TX);
    expect(r.successful).toBe(false);
    expect(r.resultCode).toBe("PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST");
    expect(r.memoHashMatches).toBe(true);
    expect(r.explanation.preventedBy).toBe("DEST_TRUSTLINE");
    expect(FAIL_Q.checks.find((c) => c.id === "DEST_TRUSTLINE")!.status).toBe("FAIL");
    expect(r.withinQuotedBounds).toBe(false);
    expect(r.deviationBps).toBeNull();
  });

  it("a receipt checked against the wrong quote does not match", () => {
    const r = receiptFrom(FAIL_Q, SETTLE_TX);
    expect(r.memoHashMatches).toBe(false);
    expect(r.txMatchesQuote).toBe(false);
  });

  it("a tampered quote is flagged even when the memo matches", () => {
    const r = receiptFrom({ ...SETTLE_Q, sendMax: "9999.0000000" }, SETTLE_TX);
    expect(r.memoHashMatches).toBe(true);
    expect(r.quoteHashValid).toBe(false);
  });
});

describe("explain", () => {
  it("covers every path payment result code and names the pre-flight check", () => {
    for (const code of ["MALFORMED", "UNDERFUNDED", "SRC_NO_TRUST", "SRC_NOT_AUTHORIZED", "NO_DESTINATION", "NO_TRUST", "NOT_AUTHORIZED", "LINE_FULL", "NO_ISSUER", "TOO_FEW_OFFERS", "OFFER_CROSS_SELF", "OVER_SENDMAX", "UNDER_DESTMIN"]) {
      expect(EXPLAINED_CODES.operation).toContain(code);
      expect(explain(`PATH_PAYMENT_STRICT_RECEIVE_${code}`).preventedBy).toBeDefined();
    }
  });
  it("accepts Horizon short forms and tx codes", () => {
    expect(normalizeCode("op_over_source_max")).toBe("OVER_SENDMAX");
    expect(explain("op_no_trust").title).toMatch(/trustline/);
    expect(explain("tx_too_late").title).toBe("Quote expired");
    expect(explain("SOMETHING_ELSE").title).toBe("Unrecognized result");
  });
});
