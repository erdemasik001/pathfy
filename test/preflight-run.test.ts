/**
 * End-to-end pre-flight over fixtures: evaluate() on snapshots, and
 * gatherSnapshot() against a fake Horizon (no network).
 */
import { describe, expect, it } from "vitest";
import { HorizonClient, type FetchLike } from "../src/horizon/client.js";
import { evaluate, gatherSnapshot, preflight } from "../src/preflight/run.js";
import type { PreflightRequest } from "../src/preflight/types.js";
import { DST, ISSUER, SRC, USDC, XLM, account, happySnapshot, path } from "./fixtures/factory.js";

const req: PreflightRequest = {
  mode: "strict_receive",
  source: SRC,
  sourceAsset: XLM,
  destination: DST,
  destAsset: USDC,
  destAmount: "100",
};

const status = (r: ReturnType<typeof evaluate>, id: string) => r.checks.find((c) => c.id === id)!.status;

describe("evaluate", () => {
  it("WILL_SETTLE on the happy path, with all 13 checks reported in order", () => {
    const r = evaluate(req, happySnapshot());
    expect(r.verdict).toBe("WILL_SETTLE");
    expect(r.checks.map((c) => c.maps_to)).toEqual([
      "MALFORMED",
      "NO_DESTINATION",
      "NO_TRUST",
      "NOT_AUTHORIZED",
      "LINE_FULL",
      "SRC_NO_TRUST",
      "SRC_NOT_AUTHORIZED",
      "UNDERFUNDED",
      "TOO_FEW_OFFERS",
      "NO_ISSUER",
      "OFFER_CROSS_SELF",
      "OVER_SENDMAX",
      "SEP-29",
    ]);
    expect(r.bounds).toEqual({ sendMax: "904.5000000" });
  });

  it("UNDERFUNDED is judged against sendMax, not the quoted amount", () => {
    // free = 906.01 − 1 − 0.01 = 905 ≥ quoted 900 but < sendMax 904.5? no: 905 ≥ 904.5 → pass
    expect(status(evaluate(req, happySnapshot({ sourceAccount: account({ id: SRC, xlm: "906.01", subentries: 0 }) })), "SRC_BALANCE")).toBe("PASS");
    // free = 904.01 − 1 − 0.01 = 903: covers the quote (900) but not sendMax (904.5)
    const r = evaluate(req, happySnapshot({ sourceAccount: account({ id: SRC, xlm: "904.01", subentries: 0 }) }));
    expect(status(r, "SRC_BALANCE")).toBe("FAIL");
    expect(r.verdict).toBe("WILL_FAIL");
  });

  it("reports every independent failure, not just the first", () => {
    const r = evaluate(req, happySnapshot({ destAccount: account({ id: DST }), paths: [] }));
    expect(status(r, "DEST_TRUSTLINE")).toBe("FAIL");
    expect(status(r, "PATH_EXISTS")).toBe("FAIL");
    expect(status(r, "SRC_BALANCE")).toBe("SKIPPED");
  });

  it("strict send checks LINE_FULL against the path's destination amount", () => {
    const send: PreflightRequest = { ...req, mode: "strict_send", destAmount: undefined, sendAmount: "900" };
    const snap = happySnapshot({
      destAccount: account({ id: DST, lines: [{ asset: USDC, balance: "0", limit: "99" }] }),
      paths: [path(XLM, "900", USDC, "100")],
    });
    const r = evaluate(send, snap);
    expect(status(r, "DEST_LINE_CAPACITY")).toBe("FAIL");
    expect(r.bounds).toEqual({ destMin: "99.5000000" });
    expect(r.checks.find((c) => c.maps_to === "UNDER_DESTMIN")!.id).toBe("DEST_MIN_BOUND");
  });

  it("skips everything after a malformed input", () => {
    const r = evaluate({ ...req, destAmount: "0" }, null);
    expect(r.verdict).toBe("WILL_FAIL");
    expect(r.checks.filter((c) => c.status === "SKIPPED")).toHaveLength(12);
  });
});

/** Fake Horizon: route table keyed by pathname. */
function fakeHorizon(routes: Record<string, unknown>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    const body = routes[u.pathname];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => "not found" };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

describe("gatherSnapshot over a fake Horizon", () => {
  const routes = {
    "/ledgers": { _embedded: { records: [{ sequence: 42, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100, closed_at: "x" }] } },
    [`/accounts/${SRC}`]: account({ id: SRC }),
    [`/accounts/${ISSUER}`]: account({ id: ISSUER }),
    [`/accounts/${SRC}/offers`]: { _embedded: { records: [] } },
    "/paths/strict-receive": {
      _embedded: {
        records: [
          {
            source_asset_type: "native",
            source_amount: "900.0000000",
            destination_asset_type: "credit_alphanum4",
            destination_asset_code: "USDC",
            destination_asset_issuer: ISSUER,
            destination_amount: "100.0000000",
            path: [],
          },
        ],
      },
    },
    // destination account intentionally missing → 404
  };

  it("reads accounts, paths, issuers and offers; a missing destination is NO_DESTINATION", async () => {
    const { fetch, calls } = fakeHorizon(routes);
    const c = new HorizonClient({ baseUrl: "https://horizon.test", fetch, requestsPerHour: 0 });
    const r = await preflight(c, req);
    expect(r.verdict).toBe("WILL_FAIL");
    expect(status(r, "DEST_EXISTS")).toBe("FAIL");
    expect(status(r, "PATH_EXISTS")).toBe("PASS");
    expect(r.ledger).toBe(42);
    const pathCall = calls.find((x) => x.startsWith("/paths/strict-receive"))!;
    expect(pathCall).toContain("source_assets=native");
    expect(pathCall).toContain("destination_amount=100");
    // no order books fetched: the source has no offers
    expect(calls.some((x) => x.startsWith("/order_book"))).toBe(false);
  });

  it("fetches hop order books only when the source has a crossing offer", async () => {
    const withOffer = {
      ...routes,
      [`/accounts/${DST}`]: account({ id: DST, lines: [{ asset: USDC, balance: "0" }] }),
      [`/accounts/${SRC}/offers`]: {
        _embedded: {
          records: [
            {
              id: "5",
              seller: SRC,
              selling: { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER },
              buying: { asset_type: "native" },
              amount: "10",
              price: "8.5",
            },
          ],
        },
      },
      "/order_book": { asks: [{ price: "8.5", amount: "10" }, { price: "9", amount: "500" }], bids: [] },
    };
    const { fetch, calls } = fakeHorizon(withOffer);
    const c = new HorizonClient({ baseUrl: "https://horizon.test", fetch, requestsPerHour: 0 });
    const snap = await gatherSnapshot(c, req);
    expect(snap.hopBooks).toHaveLength(1);
    expect(calls.find((x) => x.startsWith("/order_book"))).toContain("selling_asset_code=USDC");
    const r = evaluate(req, snap);
    expect(status(r, "NO_SELF_CROSS")).toBe("FAIL");
  });
});
