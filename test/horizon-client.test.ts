import { describe, expect, it } from "vitest";
import { addBpsCeil, fromStroops, subBpsFloor, toStroops } from "../src/amount.js";
import { parseAsset } from "../src/assets.js";
import { HorizonClient, HorizonError, type FetchLike } from "../src/horizon/client.js";
import { fillByInput, fillByOutput } from "../src/horizon/orderbook.js";

function scripted(statuses: number[]): { fetch: FetchLike; count: () => number } {
  let i = 0;
  const fetch: FetchLike = async () => {
    const s = statuses[Math.min(i++, statuses.length - 1)]!;
    return { ok: s === 200, status: s, json: async () => ({ ok: true }), text: async () => `status ${s}` };
  };
  return { fetch, count: () => i };
}

const noSleep = async () => {};

describe("HorizonClient", () => {
  it("retries 429 and 5xx, then succeeds", async () => {
    const s = scripted([429, 503, 200]);
    const c = new HorizonClient({ baseUrl: "https://h", fetch: s.fetch, sleep: noSleep, requestsPerHour: 0 });
    await expect(c.get("/x")).resolves.toEqual({ ok: true });
    expect(s.count()).toBe(3);
  });
  it("gives up after maxAttempts", async () => {
    const s = scripted([500]);
    const c = new HorizonClient({ baseUrl: "https://h", fetch: s.fetch, sleep: noSleep, requestsPerHour: 0, maxAttempts: 3 });
    await expect(c.get("/x")).rejects.toBeInstanceOf(HorizonError);
    expect(s.count()).toBe(3);
  });
  it("does not retry 400 and maps 404 to null", async () => {
    const bad = scripted([400]);
    const c1 = new HorizonClient({ baseUrl: "https://h", fetch: bad.fetch, sleep: noSleep, requestsPerHour: 0 });
    await expect(c1.get("/x")).rejects.toThrow("400");
    expect(bad.count()).toBe(1);
    const missing = scripted([404]);
    const c2 = new HorizonClient({ baseUrl: "https://h", fetch: missing.fetch, sleep: noSleep, requestsPerHour: 0 });
    await expect(c2.getOrNull("/x")).resolves.toBeNull();
  });
  it("throttles once the burst is spent", async () => {
    const s = scripted([200]);
    const waits: number[] = [];
    const c = new HorizonClient({
      baseUrl: "https://h",
      fetch: s.fetch,
      requestsPerHour: 3600,
      burst: 2,
      sleep: async (ms) => void waits.push(ms),
    });
    await c.get("/a");
    await c.get("/b");
    expect(waits).toHaveLength(0);
    await c.get("/c");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(900); // ~1 s per request at 3600/h
  });
});

describe("amount", () => {
  it("round-trips 7-decimal strings exactly", () => {
    expect(fromStroops(toStroops("899.6764673"))).toBe("899.6764673");
    expect(fromStroops(toStroops("1"))).toBe("1.0000000");
  });
  it("rounds bounds conservatively", () => {
    expect(addBpsCeil(1n, 1)).toBe(2n); // 1.0001 → ceil 2
    expect(subBpsFloor(9_999n, 1)).toBe(9_998n);
  });
});

describe("parseAsset", () => {
  it("parses native and CODE:ISSUER", () => {
    expect(parseAsset("XLM")).toEqual({ type: "native" });
    expect(parseAsset("USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN").type).toBe("credit_alphanum4");
    expect(parseAsset("yUSDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN").type).toBe("credit_alphanum12");
  });
  it("rejects bad codes and issuers", () => {
    expect(() => parseAsset("USDC")).toThrow();
    expect(() => parseAsset("TOOLONGCODE123:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")).toThrow();
    expect(() => parseAsset("USDC:GABC")).toThrow();
  });
});

describe("order book fills", () => {
  const asks = [{ price: 2, amount: 10 }, { price: 1, amount: 5 }];
  it("fills by output from the cheapest level", () => {
    expect(fillByOutput(asks, 8)).toEqual({ filled: true, marginalPrice: 2, costA: 5 + 6, outB: 8 });
    expect(fillByOutput(asks, 100).filled).toBe(false);
  });
  it("fills by input", () => {
    const f = fillByInput(asks, 9); // 5 B for 5 A, then 2 B for 4 A
    expect(f.outB).toBeCloseTo(7, 10);
    expect(f.marginalPrice).toBe(2);
  });
});
