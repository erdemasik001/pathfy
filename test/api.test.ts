/**
 * REST API and explorer over a fake Horizon (no network).
 * Settlement and receipt routes replay the real testnet transactions in test/fixtures.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/server.js";
import { HorizonClient, type FetchLike } from "../src/horizon/client.js";
import type { Quote } from "../src/quote/types.js";
import { Store } from "../src/store/db.js";
import { DST, ISSUER, SRC, USDC, account } from "./fixtures/factory.js";

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
const SETTLE_Q: Quote = load("quote-settle.json");
const FAIL_Q: Quote = load("quote-fail.json");
const SETTLE_TX = load("horizon/tx-f6628689f34a5016253b34c3524866038edf15def0185f3559a30c1357162a1d.json");
const FAIL_TX = load("horizon/tx-4ea8245ef3093df14fe2f17ff5a0aaedbf054ad47f75a6a19bc3a86462ee4db0.json");

const ledgerBody = { _embedded: { records: [{ sequence: 777, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100, closed_at: "2100-01-01T00:00:00Z" }] } };
const pathRec = {
  source_asset_type: "native",
  source_amount: "90.0000000",
  destination_asset_type: "credit_alphanum4",
  destination_asset_code: "USDC",
  destination_asset_issuer: ISSUER,
  destination_amount: "10.0000000",
  path: [],
};

function fakeHorizon(extra: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    "/ledgers": ledgerBody,
    [`/accounts/${SRC}`]: account({ id: SRC }),
    [`/accounts/${DST}`]: account({ id: DST, lines: [{ asset: USDC, balance: "0" }] }),
    [`/accounts/${ISSUER}`]: account({ id: ISSUER }),
    [`/accounts/${SRC}/offers`]: { _embedded: { records: [] } },
    "/paths/strict-receive": { _embedded: { records: [pathRec] } },
    "/order_book": { asks: [{ price: "9", amount: "100000" }], bids: [] },
    "/liquidity_pools": { _embedded: { records: [] } },
    ...extra,
  };
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const body = routes[`${init?.method ?? "GET"} ${path}`] ?? routes[path];
    return body === undefined
      ? { ok: false, status: 404, json: async () => ({}), text: async () => "" }
      : { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { client: new HorizonClient({ baseUrl: "https://horizon.test", network: "testnet", fetch, requestsPerHour: 0 }), calls };
}

let store: Store;
function app(extra: Record<string, unknown> = {}) {
  store = new Store(":memory:");
  const h = fakeHorizon(extra);
  return { ...buildApp({ store, clients: { testnet: h.client } }), calls: h.calls };
}
afterEach(() => store?.close());

const quoteReq = { from: SRC, to: DST, destAsset: `USDC:${ISSUER}`, destAmount: "10" };

describe("POST /quote", () => {
  it("issues and stores a quote; the bound is computed, not supplied", async () => {
    const { app: a, metrics } = app();
    const res = await a.inject({ method: "POST", url: "/quote", payload: quoteReq });
    expect(res.statusCode).toBe(201);
    const q = res.json() as Quote;
    expect(q.verdict).toBe("WILL_SETTLE");
    expect(q.network).toBe("testnet");
    expect(q.sendMax).toBe("90.2250000"); // DEEP → 25 bps
    expect(store.getQuote(q.id)?.canonicalHash).toBe(q.canonicalHash);
    expect(metrics.quotes.get({ verdict: "WILL_SETTLE" })).toBe(1);
  });

  it.each(["sendMax", "destMin", "path", "slippageBps"])("rejects a caller-supplied %s", async (k) => {
    const { app: a, calls } = app();
    const res = await a.inject({ method: "POST", url: "/quote", payload: { ...quoteReq, [k]: "1" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Pathfy derives");
    expect(calls).toEqual([]); // nothing reached Horizon
  });

  it("validates accounts, amounts, assets and mode", async () => {
    const { app: a } = app();
    const bad = async (payload: object) => (await a.inject({ method: "POST", url: "/quote", payload })).statusCode;
    expect(await bad({ ...quoteReq, from: "GABC" })).toBe(400);
    expect(await bad({ ...quoteReq, destAmount: "1.12345678" })).toBe(400);
    expect(await bad({ ...quoteReq, destAmount: "-1" })).toBe(400);
    expect(await bad({ ...quoteReq, destAsset: "USDC:nope" })).toBe(400);
    expect(await bad({ ...quoteReq, sendAmount: "5" })).toBe(400);
    expect(await bad({ ...quoteReq, network: "futurenet" })).toBe(400);
    expect(await bad({ ...quoteReq, network: "mainnet" })).toBe(400); // not configured in this app
  });

  it("returns WILL_FAIL quotes with the failing check, not an HTTP error", async () => {
    const { app: a, metrics } = app({ [`/accounts/${DST}`]: account({ id: DST }) });
    const q = (await a.inject({ method: "POST", url: "/quote", payload: quoteReq })).json() as Quote;
    expect(q.verdict).toBe("WILL_FAIL");
    expect(q.checks.find((c) => c.id === "DEST_TRUSTLINE")?.status).toBe("FAIL");
    expect(metrics.preflightFailures.get({ code: "NO_TRUST" })).toBe(1);
  });
});

describe("Phase 6 routes", () => {
  it("carries a recipient memo (SEP-29) into the quote and validates it", async () => {
    const { app: a } = app();
    const q = (await a.inject({ method: "POST", url: "/quote", payload: { ...quoteReq, destMemo: { type: "id", value: "4242" } } })).json() as Quote;
    expect(q.memo).toEqual({ type: "id", value: "4242" });
    expect(q.checks.find((c) => c.id === "DEST_MEMO_POLICY")?.evidence).toContain("MEMO_ID 4242");
    const bad = await a.inject({ method: "POST", url: "/quote", payload: { ...quoteReq, destMemo: { type: "id", value: "x" } } });
    expect(bad.statusCode).toBe(400);
    const wrongType = await a.inject({ method: "POST", url: "/quote", payload: { ...quoteReq, destMemo: { type: "hash", value: "ab" } } });
    expect(wrongType.statusCode).toBe(400);
  });

  it("links a transaction with a recipient memo to its quote by record", async () => {
    const memoQ = JSON.parse(readFileSync(new URL("./fixtures/quote-memo.json", import.meta.url), "utf8")) as Quote;
    const memoTx = JSON.parse(readFileSync(new URL("./fixtures/horizon/tx-b18ef9f09b646a11c2dced74e422a2cb92e45bd19cd6a303dc27531f1dbda8cc.json", import.meta.url), "utf8"));
    const { app: a } = app({ [`/transactions/${memoTx.hash}`]: memoTx });
    store.saveQuote(memoQ);
    const r = (await a.inject({ url: `/receipt/${memoTx.hash}` })).json().receipt;
    expect(r).toMatchObject({ quoteId: memoQ.id, binding: "QUOTE_RECORD", memoMatches: true, txMatchesQuote: true });
  });

  it("watches an open quote's bound", async () => {
    const { app: a, metrics } = app();
    const q = (await a.inject({ method: "POST", url: "/quote", payload: quoteReq })).json() as Quote;
    const w = (await a.inject({ url: `/quote/${q.id}/watch` })).json();
    expect(w).toMatchObject({ quoteId: q.id, status: "HOLDS" });
    expect(w.legs[0]).toMatchObject({ current: "90.0000000", bound: "90.2250000" });
    expect(metrics.watches.get({ status: "HOLDS" })).toBe(1);
    expect((await a.inject({ url: "/quote/q_0000000000000000/watch" })).statusCode).toBe(404);
  });
});

describe("GET /quote/:id", () => {
  it("returns a stored quote with its receipts, 404 otherwise", async () => {
    const { app: a } = app();
    store.saveQuote(SETTLE_Q);
    const res = await a.inject({ url: `/quote/${SETTLE_Q.id}` });
    expect(res.json()).toMatchObject({ id: SETTLE_Q.id, receipts: [] });
    expect((await a.inject({ url: "/quote/q_0000000000000000" })).statusCode).toBe(404);
  });

  it("refuses to store a tampered quote", () => {
    store = new Store();
    expect(() => store.saveQuote({ ...SETTLE_Q, sendMax: "1.0000000" })).toThrow(/does not verify/);
  });
});

describe("GET /receipt/:txHash", () => {
  it("finds an unknown transaction on-chain and links it to its quote through MEMO_HASH", async () => {
    const { app: a } = app({ [`/transactions/${SETTLE_TX.hash}`]: SETTLE_TX });
    store.saveQuote(SETTLE_Q);
    const res = await a.inject({ url: `/receipt/${SETTLE_TX.hash}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().receipt).toMatchObject({ quoteId: SETTLE_Q.id, memoHashMatches: true, txMatchesQuote: true, successful: true });
    expect(store.getReceipt(SETTLE_TX.hash)).not.toBeNull();
  });

  it("explains a failed transaction", async () => {
    const { app: a } = app({ [`/transactions/${FAIL_TX.hash}`]: FAIL_TX });
    store.saveQuote(FAIL_Q);
    const r = (await a.inject({ url: `/receipt/${FAIL_TX.hash}` })).json().receipt;
    expect(r.resultCode).toBe("PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST");
    expect(r.explanation.preventedBy).toBe("DEST_TRUSTLINE");
  });

  it("says why a transaction cannot be linked", async () => {
    const noMemo = { ...SETTLE_TX, memo_type: "none", memo: undefined };
    const { app: a } = app({ [`/transactions/${SETTLE_TX.hash}`]: noMemo });
    const r1 = await a.inject({ url: `/receipt/${SETTLE_TX.hash}` });
    expect(r1.statusCode).toBe(404);
    expect(r1.json().error).toContain("no MEMO_HASH");

    const { app: b } = app({ [`/transactions/${SETTLE_TX.hash}`]: SETTLE_TX });
    const r2 = await b.inject({ url: `/receipt/${SETTLE_TX.hash}` });
    expect(r2.json()).toMatchObject({ quoteHash: SETTLE_Q.canonicalHash });

    expect((await b.inject({ url: "/receipt/xyz" })).statusCode).toBe(400);
  });
});

describe("POST /settle", () => {
  it("never submits to mainnet", async () => {
    const { app: a, calls } = app();
    const q: Quote = JSON.parse(readFileSync("data/quotes/xlm-usdc-1000.json", "utf8"));
    store.saveQuote(q);
    const res = await a.inject({ method: "POST", url: "/settle", payload: { quoteId: q.id, xdr: SETTLE_TX.envelope_xdr } });
    expect(res.statusCode).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("validates the body and refuses unknown quotes", async () => {
    const { app: a } = app();
    expect((await a.inject({ method: "POST", url: "/settle", payload: { quoteId: "nope", xdr: "x" } })).statusCode).toBe(400);
    expect((await a.inject({ method: "POST", url: "/settle", payload: { quoteId: "q_0000000000000000", xdr: "x" } })).statusCode).toBe(404);
  });

  it("does not post a transaction for an expired quote", async () => {
    // The fixture quote expired long ago; its signed envelope is the real one from the chain.
    const { app: a, calls } = app();
    store.saveQuote(SETTLE_Q);
    const res = await a.inject({ method: "POST", url: "/settle", payload: { quoteId: SETTLE_Q.id, xdr: SETTLE_TX.envelope_xdr } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ submit: { status: "EXPIRED" }, receipt: null, explanation: { title: "Quote expired" } });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("rejects a transaction built for a different quote", async () => {
    const { app: a } = app();
    store.saveQuote(FAIL_Q);
    const res = await a.inject({ method: "POST", url: "/settle", payload: { quoteId: FAIL_Q.id, xdr: SETTLE_TX.envelope_xdr } });
    expect([422, 400]).toContain(res.statusCode);
  });
});

describe("explorer", () => {
  it("renders the home page with corridors, quotes and receipts", async () => {
    const { app: a } = app();
    store.saveQuote(SETTLE_Q);
    store.saveCorridorRound(load("corridor-round.json"));
    const html = (await a.inject({ url: "/" })).body;
    expect(html).toContain("Corridor depth map");
    expect(html).toContain("XLM → USDC");
    expect(html).toContain(SETTLE_Q.id);
  });

  it("renders a quote page with every check and the hash", async () => {
    const { app: a } = app();
    store.saveQuote(FAIL_Q);
    const html = (await a.inject({ url: `/quotes/${FAIL_Q.id}` })).body.replaceAll("<wbr>", "");
    for (const c of FAIL_Q.checks) expect(html).toContain(c.id);
    expect(html).toContain(FAIL_Q.canonicalHash);
    expect(html).toContain("PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST");
  });

  it("renders a receipt page with the MEMO_HASH proof and the fills", async () => {
    const { app: a } = app({ [`/transactions/${SETTLE_TX.hash}`]: SETTLE_TX });
    store.saveQuote(SETTLE_Q);
    const html = (await a.inject({ url: `/receipts/${SETTLE_TX.hash}` })).body;
    expect(html).toContain("MEMO_HASH equals the quote hash");
    expect(html).toContain("Order book");
    expect(html).toContain("1400621");
  });

  it("search redirects by quote id, quote hash or tx hash", async () => {
    const { app: a } = app();
    store.saveQuote(SETTLE_Q);
    expect((await a.inject({ url: `/search?q=${SETTLE_Q.id}` })).headers.location).toBe(`/quotes/${SETTLE_Q.id}`);
    expect((await a.inject({ url: `/search?q=${SETTLE_Q.canonicalHash}` })).headers.location).toBe(`/quotes/${SETTLE_Q.id}`);
    expect((await a.inject({ url: `/search?q=${SETTLE_TX.hash.toUpperCase()}` })).headers.location).toBe(`/receipts/${SETTLE_TX.hash}`);
    const bad = await a.inject({ url: "/search?q=<script>" });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers["content-type"]).toContain("text/html");
  });

  it("the form issues a quote with the same rules as POST /quote and redirects to it", async () => {
    const { app: a } = app();
    const post = (f: Record<string, string>) =>
      a.inject({ method: "POST", url: "/check", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(f).toString() });
    const form = { network: "testnet", from: SRC, to: DST, sourceAsset: "XLM", destAsset: `USDC:${ISSUER}`, amount: "10", mode: "receive" };
    const ok = await post(form);
    expect(ok.statusCode).toBe(303);
    const id = String(ok.headers.location).replace("/quotes/", "");
    expect(store.getQuote(id)).toMatchObject({ verdict: "WILL_SETTLE", destAmount: "10", sendMax: "90.2250000" });
    // The bound cannot be set through the form either: unknown fields are dropped.
    const again = await post({ ...form, sendMax: "1" });
    expect(store.getQuote(String(again.headers.location).replace("/quotes/", ""))?.sendMax).toBe("90.2250000");

    const bad = await post({ ...form, from: '"><script>x' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain("The sender must be a Stellar account");
    expect(bad.body).not.toContain("<script>x");
    expect((await post({ ...form, destAsset: "USDC" })).body).toContain("CODE:ISSUER");
  });

  it("shows a receipt saved before memoMatches existed as matching its quote", async () => {
    const { app: a } = app({ [`/transactions/${SETTLE_TX.hash}`]: SETTLE_TX });
    store.saveQuote(SETTLE_Q);
    await a.inject({ url: `/receipts/${SETTLE_TX.hash}` });
    const { binding: _b, memoMatches: _m, ...old } = store.getReceipt(SETTLE_TX.hash)!.receipt;
    store.saveReceipt(old as never, "testnet");
    expect(store.getReceipt(SETTLE_TX.hash)!.receipt).toMatchObject({ binding: "MEMO_HASH", memoMatches: true });
    const html = (await a.inject({ url: "/" })).body;
    expect(html).toContain("matches its quote");
    expect(html).not.toContain("does not match");
  });

  it("answers the form with the quote page itself when the store is ephemeral", async () => {
    store = new Store(":memory:");
    const { app: a } = buildApp({ store, clients: { testnet: fakeHorizon().client }, ephemeral: true });
    const payload = new URLSearchParams({ network: "testnet", from: SRC, to: DST, sourceAsset: "XLM", destAsset: `USDC:${ISSUER}`, amount: "10", mode: "receive" }).toString();
    const res = await a.inject({ method: "POST", url: "/check", headers: { "content-type": "application/x-www-form-urlencoded" }, payload });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("This payment will settle");
  });

  it("serves only the listed static files", async () => {
    const { app: a } = app();
    const svg = await a.inject({ url: "/assets/icons/home.svg" });
    expect(svg.statusCode).toBe(200);
    expect(svg.headers["content-type"]).toContain("image/svg+xml");
    expect((await a.inject({ url: "/assets/fonts/manrope.woff2" })).statusCode).toBe(200);
    expect((await a.inject({ url: "/assets/icons/..%2F..%2Fpackage.json" })).statusCode).toBe(404);
  });

  it("escapes stored content", async () => {
    const { app: a } = app();
    const res = await a.inject({ url: "/quotes/<img src=x>" });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("<img src=x>");
    expect(res.body).toContain("&lt;img");
  });
});

describe("/health and /metrics", () => {
  it("exposes Prometheus metrics", async () => {
    const { app: a } = app();
    await a.inject({ method: "POST", url: "/quote", payload: quoteReq });
    await a.inject({ method: "POST", url: "/quote", payload: { ...quoteReq, sendMax: "1" } });
    const text = (await a.inject({ url: "/metrics" })).body;
    expect(text).toContain('pathfy_quotes_issued_total{verdict="WILL_SETTLE"} 1');
    expect(text).toContain('pathfy_http_requests_total{method="POST",route="/quote",status="400"} 1');
    expect(text).toContain('pathfy_quotes_stored{verdict="WILL_SETTLE"} 1');
    expect(text).toMatch(/pathfy_horizon_requests\{network="testnet"\} \d+/);
    expect((await a.inject({ url: "/health" })).json()).toMatchObject({ ok: true, networks: ["testnet"], quotes: 1 });
  });
});
