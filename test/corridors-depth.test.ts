import { describe, expect, it } from "vitest";
import {
  bookDepthUnderCap,
  classify,
  hopDepth,
  poolDepthUnderCap,
  poolSpotPrice,
} from "../src/corridors/depth.js";

describe("pool math", () => {
  const pool = { reserveA: 1_000_000, reserveB: 100_000, feeBp: 30 };

  it("spot price includes the fee", () => {
    expect(poolSpotPrice(pool)).toBeCloseTo(10 / 0.997, 10);
  });

  it("depth under cap moves marginal price exactly to the cap", () => {
    const cap = poolSpotPrice(pool) * 1.02;
    const dB = poolDepthUnderCap(pool, cap);
    const rB = pool.reserveB - dB;
    const marginal = (pool.reserveA * pool.reserveB) / rB ** 2 / 0.997;
    expect(marginal).toBeCloseTo(cap, 8);
    // ~0.99% of reserveB for a 2% band
    expect(dB / pool.reserveB).toBeCloseTo(1 - 1 / Math.sqrt(1.02), 8);
  });

  it("returns 0 when cap is below spot", () => {
    expect(poolDepthUnderCap(pool, 1)).toBe(0);
  });

  it("returns 0 for an empty pool", () => {
    expect(poolDepthUnderCap({ reserveA: 0, reserveB: 0, feeBp: 30 }, 10)).toBe(0);
  });
});

describe("order book", () => {
  const asks = [
    { price: 1.0, amount: 100 },
    { price: 1.01, amount: 200 },
    { price: 1.05, amount: 10_000 },
  ];

  it("sums only levels within the cap", () => {
    expect(bookDepthUnderCap(asks, 1.02)).toBe(300);
  });

  it("hopDepth uses the best of book and pool as reference", () => {
    const d = hopDepth(asks, [], 0.02)!;
    expect(d.bestPrice).toBe(1.0);
    expect(d.bookDepth).toBe(300);
    expect(d.poolDepth).toBe(0);
  });

  it("hopDepth returns null with no liquidity", () => {
    expect(hopDepth([], [])).toBeNull();
  });

  it("combines book and pool depth", () => {
    const pool = { reserveA: 1_000_000, reserveB: 1_000_000, feeBp: 30 };
    const d = hopDepth(asks, [pool], 0.02)!;
    expect(d.bestPrice).toBe(1.0); // book best beats pool spot (1/0.997)
    expect(d.poolDepth).toBeGreaterThan(0);
    expect(d.depth).toBeCloseTo(d.bookDepth + d.poolDepth, 10);
  });
});

describe("classify", () => {
  it.each([
    [10, "DEEP"],
    [5, "DEEP"],
    [4.99, "ADEQUATE"],
    [1.5, "ADEQUATE"],
    [1.49, "THIN"],
    [0, "THIN"],
  ])("%d → %s", (ratio, verdict) => {
    expect(classify(ratio)).toBe(verdict);
  });
});
