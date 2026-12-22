/**
 * OFFER_CROSS_SELF avoidance and automatic split, over a fake Horizon.
 *
 * Payer SRC has its own offer selling USDC for XLM at 9.1 — inside the direct
 * XLM→USDC book. Delivering 10 USDC directly would walk past 9.0 into that
 * offer. The XLM→EURC→USDC path never touches it but is thin for 10 USDC.
 */
import { describe, expect, it } from "vitest";
import { HorizonClient, type FetchLike } from "../src/horizon/client.js";
import { buildQuote } from "../src/quote/build.js";
import { maxBelowOwnOffers } from "../src/quote/split.js";
import type { HopFetcher } from "../src/quote/select.js";
import { buildPaymentTx, txMismatches } from "../src/settle/transaction.js";
import type { PreflightRequest } from "../src/preflight/types.js";
import { DST, EURC, ISSUER, ISSUER2, SRC, USDC, XLM, account, offer } from "./fixtures/factory.js";

const OWN = offer("777", USDC, XLM, "100.0000000", "9.1000000");
const code = (type?: string | null, c?: string | null) => (type === "native" ? "XLM" : c!);

interface World {
  books: Record<string, Array<{ price: number; amount: number }>>;
  offers: ReturnType<typeof offer>[];
  /** Source cost per destination unit for each path, keyed by intermediate codes ("" = direct). */
  routes: Record<string, (d: number) => number | null>;
  /** Offers selling USDC (GET /offers?selling=USDC), for second-path discovery. */
  markets?: Array<{ buying: { asset_type: string; asset_code?: string; asset_issuer?: string }; amount: string }>;
}

const base: World = {
  books: {
    "XLM>USDC": [
      { price: 9.0, amount: 6 },
      { price: 9.1, amount: 100 }, // the payer's own offer
      { price: 9.15, amount: 1000 },
    ],
    "XLM>EURC": [{ price: 8, amount: 10_000 }],
    "EURC>USDC": [{ price: 1.2, amount: 8 }],
  },
  offers: [OWN],
  routes: {
    "": (d) => (d <= 6 ? 9 * d : 54 + 9.1 * (d - 6)), // Horizon does not know the payer: it prices in the own offer
    EURC: (d) => (d <= 8 ? 9.6 * d : null),
  },
};

function fake(w: World) {
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const q = u.searchParams;
    let body: unknown;
    switch (u.pathname) {
      case "/ledgers":
        body = { _embedded: { records: [{ sequence: 777, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100, closed_at: "x" }] } };
        break;
      case `/accounts/${SRC}`:
        body = account({ id: SRC, lines: [{ asset: USDC, balance: "100", selling: "100" }] });
        break;
      case `/accounts/${DST}`:
        body = account({ id: DST, lines: [{ asset: USDC, balance: "0" }] });
        break;
      case `/accounts/${ISSUER}`:
      case `/accounts/${ISSUER2}`:
        body = account({ id: u.pathname.split("/")[2]! });
        break;
      case `/accounts/${SRC}/offers`:
        body = { _embedded: { records: w.offers } };
        break;
      case "/order_book":
        body = {
          asks: (w.books[`${code(q.get("buying_asset_type"), q.get("buying_asset_code"))}>${code(q.get("selling_asset_type"), q.get("selling_asset_code"))}`] ?? []).map(
            (l) => ({ price: String(l.price), amount: String(l.amount) }),
          ),
        };
        break;
      case "/offers":
        body = { _embedded: { records: w.markets ?? [] } };
        break;
      case "/liquidity_pools":
        body = { _embedded: { records: [] } };
        break;
      case "/paths/strict-receive": {
        const d = Number(q.get("destination_amount"));
        const from = q.get("source_assets") === "native" ? "XLM" : q.get("source_assets")!.split(":")[0]!;
        const to = q.get("destination_asset_code") ?? "XLM";
        if (`${from}>${to}` !== "XLM>USDC") {
          // Single-hop markets, used by second-path discovery.
          const book = w.books[`${from}>${to}`] ?? [];
          const fill = book.reduce((s, l) => s + l.amount, 0) >= d ? d * book[0]!.price : null;
          const rec = (src: number) => ({
            source_asset_type: from === "XLM" ? "native" : "credit_alphanum4",
            ...(from === "XLM" ? {} : { source_asset_code: from, source_asset_issuer: from === "EURC" ? ISSUER2 : ISSUER }),
            source_amount: src.toFixed(7),
            destination_asset_type: "credit_alphanum4",
            destination_asset_code: to,
            destination_asset_issuer: to === "EURC" ? ISSUER2 : ISSUER,
            destination_amount: d.toFixed(7),
            path: [],
          });
          body = { _embedded: { records: fill === null ? [] : [rec(fill)] } };
          break;
        }
        const records = Object.entries(w.routes)
          .map(([via, cost]) => ({ via, src: cost(d) }))
          .filter((r) => r.src !== null)
          .map((r) => ({
            source_asset_type: "native",
            source_amount: r.src!.toFixed(7),
            destination_asset_type: "credit_alphanum4",
            destination_asset_code: "USDC",
            destination_asset_issuer: ISSUER,
            destination_amount: d.toFixed(7),
            path: r.via ? [{ asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: ISSUER2 }] : [],
          }));
        body = { _embedded: { records } };
        break;
      }
    }
    return body === undefined
      ? { ok: false, status: 404, json: async () => ({}), text: async () => "" }
      : { ok: true, status: 200, json: async () => body, text: async () => "" };
  };
  const hops: HopFetcher = async (a, b) => ({ asks: w.books[`${code(a.type, a.type === "native" ? null : a.code)}>${code(b.type, b.type === "native" ? null : b.code)}`] ?? [], pools: [] });
  return { client: new HorizonClient({ baseUrl: "https://h", network: "testnet", fetch, requestsPerHour: 0 }), hops };
}

const req: PreflightRequest = { mode: "strict_receive", source: SRC, sourceAsset: XLM, destination: DST, destAsset: USDC, destAmount: "10" };
const NOW = () => new Date(Date.now());

describe("maxBelowOwnOffers", () => {
  const chain = [XLM, USDC];
  it("fills only below the own offer, with the 10% margin", () => {
    expect(maxBelowOwnOffers(chain, [base.books["XLM>USDC"]!], [OWN], 10)).toBeCloseTo(6 / 1.1, 5);
  });
  it("returns the full amount when nothing is in the way", () => {
    expect(maxBelowOwnOffers(chain, [base.books["XLM>USDC"]!], [], 10)).toBe(10);
  });
  it("returns 0 when the own offer is the best price", () => {
    const own = offer("1", USDC, XLM, "100", "8.5");
    expect(maxBelowOwnOffers(chain, [[{ price: 8.5, amount: 100 }, ...base.books["XLM>USDC"]!]], [own], 10)).toBe(0);
  });
});

describe("buildQuote with the payer's own offer in the way", () => {
  it("splits into two legs that both avoid the own offer, in one transaction", async () => {
    const f = fake(base);
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    expect(q.legs).toHaveLength(2);
    const [l1, l2] = q.legs!;
    expect(l1!.path).toEqual([]); // direct, below 9.1
    expect(Number(l1!.destAmount)).toBeCloseTo(6 / 1.1, 6);
    expect(l2!.path).toEqual([{ asset: EURC }]);
    expect(Number(l1!.destAmount) + Number(l2!.destAmount)).toBeCloseTo(10, 7);
    expect(q.checks.find((c) => c.id === "NO_SELF_CROSS")).toMatchObject({ status: "PASS" });
    expect(q.checks.find((c) => c.id === "NO_SELF_CROSS")!.evidence).toContain("offer 777");
    expect(Number(q.sendMax)).toBeCloseTo(Number(l1!.sendMax) + Number(l2!.sendMax), 7);
    expect(q.verdict).toBe("WILL_SETTLE");

    const tx = buildPaymentTx(q, { sequence: "1" });
    expect(tx.operations).toHaveLength(2);
    expect(txMismatches(tx, q)).toEqual([]);
    expect(Number(tx.fee)).toBe(200_000); // one fee cap per operation
  });

  it("a transaction with only one of the legs does not match the quote", async () => {
    const f = fake(base);
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    const tx = buildPaymentTx(q, { sequence: "1" });
    expect(txMismatches(tx, { ...q, legs: q.legs!.slice(0, 1) })).toContain("expected exactly 1 operation(s), got 2");
  });

  it("finds the second path through the destination's other markets when Horizon lists only the direct one", async () => {
    // What testnet did: /paths returned only the cheapest path.
    const f = fake({
      ...base,
      routes: { "": base.routes[""]! },
      markets: [{ buying: { asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: ISSUER2 }, amount: "8" }],
    });
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    expect(q.legs?.map((l) => l.path)).toEqual([[], [{ asset: EURC }]]);
    expect(Number(q.legs![1]!.quotedSourceAmount)).toBeCloseTo(9.6 * Number(q.legs![1]!.destAmount), 5);
    expect(q.verdict).toBe("WILL_SETTLE");
  });

  it("prefers a non-THIN path that does not cross over any split", async () => {
    const f = fake({ ...base, books: { ...base.books, "EURC>USDC": [{ price: 1.2, amount: 1000 }] }, routes: { ...base.routes, EURC: (d) => 9.6 * d } });
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    expect(q.legs).toBeUndefined();
    expect(q.path).toEqual([{ asset: EURC }]);
    expect(q.checks.find((c) => c.id === "NO_SELF_CROSS")!.status).toBe("PASS");
  });

  it("without a second path it falls back to nothing better: WILL_FAIL with the remedy", async () => {
    const f = fake({ ...base, routes: { "": base.routes[""]! } });
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    expect(q.legs).toBeUndefined();
    const c = q.checks.find((x) => x.id === "NO_SELF_CROSS")!;
    expect(c.status).toBe("FAIL");
    expect(c.remedy).toMatch(/split/);
    expect(q.verdict).toBe("WILL_FAIL");
  });

  it("without own offers nothing changes", async () => {
    const f = fake({ ...base, offers: [] });
    const q = await buildQuote(f.client, req, { now: NOW, fetchHop: f.hops });
    expect(q.legs).toBeUndefined();
    expect(q.path).toEqual([]);
  });
});
