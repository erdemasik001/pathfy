/**
 * Hop and path depth assessment. Pure functions, no network.
 *
 * A hop converts asset A (given by the payer side) into asset B (needed by the
 * payee side). Liquidity for that hop is:
 *   - SDEX offers selling B for A: `order_book?selling_asset=B&buying_asset=A`,
 *     the `asks` side, with `price` in A per B and `amount` in B.
 *   - Constant-product liquidity pools holding A and B.
 *
 * "Depth" is the amount of B obtainable at a price no worse than
 * `bandRatio` × the best available price on that hop (default 2%).
 */

export interface BookLevel {
  price: number; // A per B
  amount: number; // B
}

export interface Pool {
  reserveA: number;
  reserveB: number;
  feeBp: number; // 30 for classic pools
}

export interface HopDepth {
  /** Best marginal price on the hop, A per B (book or pool, whichever is better). */
  bestPrice: number;
  /** B obtainable within the band from the order book. */
  bookDepth: number;
  /** B obtainable within the band from pools. */
  poolDepth: number;
  /** bookDepth + poolDepth. */
  depth: number;
}

/** Marginal price (A per B) of buying B from a pool, fee included. */
export function poolSpotPrice(p: Pool): number {
  return p.reserveA / p.reserveB / (1 - p.feeBp / 10_000);
}

/**
 * Amount of B that can be taken from a pool before its marginal price
 * exceeds `cap` (A per B).
 *
 * x·y = k. After taking dB, marginal price = rA·rB / (rB − dB)² / (1 − fee).
 * Solve for marginal ≤ cap: rB − dB ≥ sqrt(rA·rB / ((1 − fee)·cap)).
 */
export function poolDepthUnderCap(p: Pool, cap: number): number {
  if (p.reserveA <= 0 || p.reserveB <= 0) return 0;
  const floor = Math.sqrt((p.reserveA * p.reserveB) / ((1 - p.feeBp / 10_000) * cap));
  return Math.max(0, p.reserveB - floor);
}

export function bookDepthUnderCap(asks: BookLevel[], cap: number): number {
  let sum = 0;
  for (const l of asks) if (l.price <= cap) sum += l.amount;
  return sum;
}

export function hopDepth(asks: BookLevel[], pools: Pool[], bandRatio = 0.02): HopDepth | null {
  const candidates: number[] = [];
  const bestAsk = asks.length ? Math.min(...asks.map((a) => a.price)) : Infinity;
  if (Number.isFinite(bestAsk)) candidates.push(bestAsk);
  for (const p of pools) if (p.reserveA > 0 && p.reserveB > 0) candidates.push(poolSpotPrice(p));
  if (!candidates.length) return null;

  const bestPrice = Math.min(...candidates);
  const cap = bestPrice * (1 + bandRatio);
  const bookDepth = bookDepthUnderCap(asks, cap);
  const poolDepth = pools.reduce((s, p) => s + poolDepthUnderCap(p, cap), 0);
  return { bestPrice, bookDepth, poolDepth, depth: bookDepth + poolDepth };
}

export type DepthVerdict = "DEEP" | "ADEQUATE" | "THIN";

/** Headroom thresholds (spec §8, kept after Phase 0 calibration; docs/CORRIDORS.md). */
export const DEEP_AT = 5;
export const ADEQUATE_AT = 1.5;

export function classify(headroomRatio: number): DepthVerdict {
  if (headroomRatio >= DEEP_AT) return "DEEP";
  if (headroomRatio >= ADEQUATE_AT) return "ADEQUATE";
  return "THIN";
}

/**
 * Slippage applied to the bound per depth verdict, in bps.
 * DEEP raised from the spec's 10 to 25: Phase 0 saw up to 13.6 bps of drift
 * within ~1.5 minutes on XLM-legged corridors (docs/CORRIDORS.md, Calibration).
 */
export const SLIPPAGE_BPS: Record<DepthVerdict, number> = { DEEP: 25, ADEQUATE: 50, THIN: 200 };

/** Price band used to define depth; matches the THIN slippage. */
export const DEPTH_BAND = 0.02;

export interface HopData {
  asks: BookLevel[];
  pools: Pool[];
}

export interface HopAssessment {
  /** Amount of the hop's output asset the payment needs. */
  need: number;
  bestPrice: number | null;
  bookDepth: number;
  poolDepth: number;
  headroomRatio: number;
}

export interface PathDepth {
  hops: HopAssessment[];
  /** 0-indexed thinnest hop; -1 when there is no hop (not expected for a found path). */
  thinnestHop: number;
  headroomRatio: number;
  verdict: DepthVerdict;
}

/**
 * Assess every hop of a path. `hops[i]` is the liquidity converting chain[i] → chain[i+1].
 *
 * strict_receive walks backwards from the destination amount: the last hop must
 * deliver `amount`; each earlier hop must deliver what the next one consumes at
 * its best price. strict_send walks forwards from the amount spent.
 */
export function assessPath(mode: "strict_receive" | "strict_send", hops: HopData[], amount: number, band = DEPTH_BAND): PathDepth {
  const n = hops.length;
  const out: HopAssessment[] = new Array(n);
  const assess = (i: number, need: number) => {
    const d = hopDepth(hops[i]!.asks, hops[i]!.pools, band);
    out[i] = {
      need,
      bestPrice: d?.bestPrice ?? null,
      bookDepth: d?.bookDepth ?? 0,
      poolDepth: d?.poolDepth ?? 0,
      headroomRatio: d && need > 0 ? d.depth / need : 0,
    };
    return d;
  };

  if (mode === "strict_receive") {
    let need = amount;
    for (let i = n - 1; i >= 0; i--) {
      const d = assess(i, need);
      need = d ? need * d.bestPrice : Infinity;
    }
  } else {
    let have = amount;
    for (let i = 0; i < n; i++) {
      // Output of this hop at its best price is what it must supply.
      const probe = hopDepth(hops[i]!.asks, hops[i]!.pools, band);
      const need = probe ? have / probe.bestPrice : Infinity;
      assess(i, need);
      have = need;
    }
  }

  let thinnestHop = n ? 0 : -1;
  out.forEach((h, i) => {
    if (h.headroomRatio < out[thinnestHop]!.headroomRatio) thinnestHop = i;
  });
  const headroomRatio = n ? out[thinnestHop]!.headroomRatio : 0;
  return { hops: out, thinnestHop, headroomRatio, verdict: classify(headroomRatio) };
}
