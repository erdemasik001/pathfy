import { describe, expect, it } from "vitest";
import { HorizonClient, type FetchLike } from "../src/horizon/client.js";
import { MalformedRequestError, buildQuote, maxTimeOf, verifyQuoteHash } from "../src/quote/build.js";
import { canonicalHash, canonicalize, hashBody, sha256Hex } from "../src/quote/canonical.js";
import { SLIPPAGE_BPS, assessPath } from "../src/quote/depth.js";
import { pick, selectByDepth, type Candidate, type HopFetcher } from "../src/quote/select.js";
import type { PreflightRequest } from "../src/preflight/types.js";
import { DST, ISSUER, ISSUER2, SRC, USDC, XLM, account, path } from "./fixtures/factory.js";

describe("canonicalize", () => {
  it("sorts keys at every depth and drops whitespace", () => {
    expect(canonicalize({ b: 1, a: { d: true, c: null } })).toBe('{"a":{"c":null,"d":true},"b":"1"}');
  });
  it("serializes numbers and bigints as strings", () => {
    expect(canonicalize([1, 2.5, 10n, -0.0001])).toBe('["1","2.5","10","-0.0001"]');
  });
  it("omits undefined members but keeps array positions", () => {
    expect(canonicalize({ a: undefined, b: [undefined, 1] } as never)).toBe('{"b":[null,"1"]}');
  });
  it("rejects non-finite numbers", () => {
    expect(() => canonicalize(Infinity)).toThrow();
    expect(() => canonicalize(NaN)).toThrow();
  });
  it("escapes strings like JSON", () => {
    expect(canonicalize({ "k\"": "a\nb" })).toBe('{"k\\"":"a\\nb"}');
  });
  it("is independent of key insertion order", () => {
    const a = { x: 1, y: { p: "q", r: [1, { s: 2, t: 3 }] } };
    const b = { y: { r: [1, { t: 3, s: 2 }], p: "q" }, x: 1 };
    expect(canonicalHash(a)).toBe(canonicalHash(b));
  });
  it("excludes id and canonicalHash from the hashed body", () => {
    expect(hashBody({ id: "q_1", canonicalHash: "x", a: 1 })).toBe('{"a":"1"}');
  });
  it("hashes with SHA-256 (known vector)", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("assessPath", () => {
  const deep = { asks: [{ price: 10, amount: 10_000 }], pools: [] };
  const thin = { asks: [{ price: 2, amount: 100 }], pools: [] };

  it("walks strict receive backwards and finds the thinnest hop", () => {
    // hop1 A→B thin (B available 100), hop2 B→C deep at 10 B/C.
    // need C = 50 → need B = 500 on hop 1 → headroom 100/500 = 0.2
    const d = assessPath("strict_receive", [thin, deep], 50);
    expect(d.hops[1]!.need).toBe(50);
    expect(d.hops[0]!.need).toBe(500);
    expect(d.thinnestHop).toBe(0);
    expect(d.headroomRatio).toBeCloseTo(0.2, 10);
    expect(d.verdict).toBe("THIN");
  });
  it("walks strict send forwards", () => {
    // spend 20 A at 2 A/B → need 10 B on hop 1 (100 available → 10x); then 1 C on hop 2
    const d = assessPath("strict_send", [thin, deep], 20);
    expect(d.hops[0]!.need).toBe(10);
    expect(d.hops[1]!.need).toBe(1);
    expect(d.verdict).toBe("DEEP");
  });
  it("treats a hop with no liquidity as zero headroom", () => {
    expect(assessPath("strict_receive", [{ asks: [], pools: [] }], 1).headroomRatio).toBe(0);
  });
});

describe("pick", () => {
  const cand = (src: string, verdict: "DEEP" | "ADEQUATE" | "THIN", headroom: number, selfCross: Candidate["selfCross"] = "PASS"): Candidate => ({
    path: path(XLM, src, USDC, "10"),
    depth: { hops: [], thinnestHop: 0, headroomRatio: headroom, verdict },
    selfCross,
  });

  it("skips a cheaper THIN path (Phase 0 Finding 1)", () => {
    const thinCheap = cand("67.4", "THIN", 0.4);
    const direct = cand("89.9", "DEEP", 12000);
    expect(pick("strict_receive", [thinCheap, direct])).toBe(direct);
  });
  it("compares committed sendMax, not raw cost", () => {
    // ADEQUATE 100.1 × 1.005 = 100.6005 vs DEEP 100.3 × 1.0025 = 100.55075 → DEEP wins
    const adequate = cand("100.1", "ADEQUATE", 2);
    const deep = cand("100.3", "DEEP", 50);
    expect(pick("strict_receive", [adequate, deep])).toBe(deep);
  });
  it("falls back to the most headroom when everything is THIN", () => {
    const a = cand("1", "THIN", 0.1);
    const b = cand("2", "THIN", 0.9);
    expect(pick("strict_receive", [a, b])).toBe(b);
  });
  it("avoids a path that would cross the payer's own offer, even if it is cheaper", () => {
    const crossing = cand("89.0", "DEEP", 50, "FAIL");
    const other = cand("90.0", "ADEQUATE", 3);
    expect(pick("strict_receive", [crossing, other])).toBe(other);
  });
  it("keeps a crossing path over a THIN safe one (a split is tried before falling back)", () => {
    const crossing = cand("89.0", "DEEP", 50, "FAIL");
    const thinSafe = cand("90.0", "THIN", 0.5);
    expect(pick("strict_receive", [crossing, thinSafe])).toBe(crossing);
  });
  it("keeps the crossing path when there is no other (pre-flight then reports FAIL)", () => {
    const crossing = cand("89.0", "DEEP", 50, "FAIL");
    expect(pick("strict_receive", [crossing])).toBe(crossing);
  });
  it("returns null without candidates", () => {
    expect(pick("strict_receive", [])).toBeNull();
  });
});

describe("selectByDepth", () => {
  it("measures at most 3 candidates, cheapest first, and reuses hop data", async () => {
    const calls: string[] = [];
    const fetchHop: HopFetcher = async (a, b) => {
      calls.push(`${a.type === "native" ? "XLM" : a.code}>${b.type === "native" ? "XLM" : b.code}`);
      return { asks: [{ price: 9, amount: 1_000_000 }], pools: [] };
    };
    const records = [4, 1, 3, 2].map((n) => path(XLM, String(90 + n), USDC, "10"));
    const s = await selectByDepth("strict_receive", XLM, "10", records, fetchHop);
    expect(s.candidates.map((c) => c.path.sourceAmount)).toEqual(["91", "92", "93"]);
    expect(s.selected!.path.sourceAmount).toBe("91");
    expect(calls).toHaveLength(3);
  });
});

// ---- buildQuote over a fake Horizon ----

const ledgerBody = { _embedded: { records: [{ sequence: 777, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100, closed_at: "x" }] } };
const rec = (src: string, via: Array<{ code: string; issuer: string }> = []) => ({
  source_asset_type: "native",
  source_amount: src,
  destination_asset_type: "credit_alphanum4",
  destination_asset_code: "USDC",
  destination_asset_issuer: ISSUER,
  destination_amount: "10.0000000",
  path: via.map((v) => ({ asset_type: "credit_alphanum4", asset_code: v.code, asset_issuer: v.issuer })),
});

function horizon(records: unknown[]): HorizonClient {
  const routes: Record<string, unknown> = {
    "/ledgers": ledgerBody,
    [`/accounts/${SRC}`]: account({ id: SRC }),
    [`/accounts/${DST}`]: account({ id: DST, lines: [{ asset: USDC, balance: "0" }] }),
    [`/accounts/${ISSUER}`]: account({ id: ISSUER }),
    [`/accounts/${ISSUER2}`]: account({ id: ISSUER2 }),
    [`/accounts/${SRC}/offers`]: { _embedded: { records: [] } },
    "/paths/strict-receive": { _embedded: { records } },
  };
  const fetch: FetchLike = async (url) => {
    const body = routes[new URL(url).pathname];
    return body === undefined
      ? { ok: false, status: 404, json: async () => ({}), text: async () => "" }
      : { ok: true, status: 200, json: async () => body, text: async () => "" };
  };
  return new HorizonClient({ baseUrl: "https://horizon.test", fetch, requestsPerHour: 0 });
}

const req: PreflightRequest = { mode: "strict_receive", source: SRC, sourceAsset: XLM, destination: DST, destAsset: USDC, destAmount: "10" };
const NOW = () => new Date("2026-12-22T10:00:00.400Z");

/** Direct XLM→USDC is deep; XLM→EURC→USDC is cheaper but EURC→USDC is thin. */
const hops: HopFetcher = async (a, b) => {
  const k = `${a.type === "native" ? "XLM" : a.code}>${b.type === "native" ? "XLM" : b.code}`;
  const book: Record<string, { price: number; amount: number }[]> = {
    "XLM>USDC": [{ price: 9, amount: 100_000 }],
    "XLM>EURC": [{ price: 8, amount: 100_000 }],
    "EURC>USDC": [{ price: 0.9, amount: 5 }],
  };
  return { asks: book[k] ?? [], pools: [] };
};

describe("buildQuote", () => {
  it("is deterministic: same ledger state and clock → same hash", async () => {
    const a = await buildQuote(horizon([rec("90.0000000")]), req, { now: NOW, fetchHop: hops });
    const b = await buildQuote(horizon([rec("90.0000000")]), req, { now: NOW, fetchHop: hops });
    expect(a.canonicalHash).toBe(b.canonicalHash);
    expect(a.canonicalHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.id).toBe(`q_${a.canonicalHash.slice(0, 16)}`);
  });

  it("round-trips through JSON and still verifies; any edit breaks it", async () => {
    const q = await buildQuote(horizon([rec("90.0000000")]), req, { now: NOW, fetchHop: hops });
    const parsed = JSON.parse(JSON.stringify(q));
    expect(verifyQuoteHash(parsed)).toBe(true);
    expect(verifyQuoteHash({ ...parsed, sendMax: "999.0000000" })).toBe(false);
    expect(verifyQuoteHash({ ...parsed, destination: { ...parsed.destination, account: SRC } })).toBe(false);
  });

  it("sets a whole-second 60 s validity window and records the ledger", async () => {
    const q = await buildQuote(horizon([rec("90.0000000")]), req, { now: NOW, fetchHop: hops });
    expect(q.validUntil).toBe("2026-12-22T10:01:00.000Z");
    expect(maxTimeOf(q)).toBe(Date.parse("2026-12-22T10:01:00Z") / 1000);
    expect(q.quotedAtLedger).toBe(777);
    expect(q.depth.ledger).toBe(777);
  });

  it("computes sendMax from depth: DEEP → 25 bps", async () => {
    const q = await buildQuote(horizon([rec("90.0000000")]), req, { now: NOW, fetchHop: hops });
    expect(q.depth.verdict).toBe("DEEP");
    expect(q.slippageBps).toBe(SLIPPAGE_BPS.DEEP);
    expect(q.sendMax).toBe("90.2250000");
    expect(q.verdict).toBe("WILL_SETTLE");
  });

  it("skips the cheaper thin route for the deep one", async () => {
    const q = await buildQuote(horizon([rec("80.0000000", [{ code: "EURC", issuer: ISSUER2 }]), rec("90.0000000")]), req, {
      now: NOW,
      fetchHop: hops,
    });
    expect(q.path).toEqual([]);
    expect(q.quotedSourceAmount).toBe("90.0000000");
    expect(q.alternatives.map((a) => [a.depthVerdict, a.chosen])).toEqual([
      ["THIN", false],
      ["DEEP", true],
    ]);
  });

  it("raises AT_RISK with 200 bps when the only route is thin", async () => {
    const q = await buildQuote(horizon([rec("80.0000000", [{ code: "EURC", issuer: ISSUER2 }])]), req, { now: NOW, fetchHop: hops });
    expect(q.depth.verdict).toBe("THIN");
    expect(q.slippageBps).toBe(200);
    expect(q.sendMax).toBe("81.6000000");
    expect(q.verdict).toBe("AT_RISK");
    const c = q.checks.find((x) => x.id === "PATH_DEPTH")!;
    expect(c.status).toBe("WARN");
    expect(c.remedy).toContain("Reduce the amount");
  });

  it("WILL_FAIL with no path, and still hashes", async () => {
    const q = await buildQuote(horizon([]), req, { now: NOW, fetchHop: hops });
    expect(q.verdict).toBe("WILL_FAIL");
    expect(q.sendMax).toBeUndefined();
    expect(q.depth.thinnestHop).toBe(-1);
    expect(verifyQuoteHash(q)).toBe(true);
  });

  it("refuses malformed input before touching the network", async () => {
    await expect(buildQuote(horizon([]), { ...req, destAmount: "0" }, { now: NOW })).rejects.toBeInstanceOf(MalformedRequestError);
  });

  it("never takes sendMax from the caller", async () => {
    const q = await buildQuote(horizon([rec("90.0000000")]), { ...req, slippageBps: 1 } as PreflightRequest, { now: NOW, fetchHop: hops });
    expect(q.slippageBps).toBe(25);
  });
});

