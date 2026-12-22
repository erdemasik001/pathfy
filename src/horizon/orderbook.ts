import { assetParam, assetQuery, type AssetRef } from "../assets.js";
import type { HorizonClient } from "./client.js";

/**
 * A hop converts A (paid in) into B (paid out). The offers it consumes are the
 * ones selling B for A: `order_book?selling_asset=B&buying_asset=A`, `asks`
 * side, `price` in A per B, `amount` in B.
 */
export interface Ask {
  price: number; // A per B
  amount: number; // B
}

export interface PoolReserves {
  id: string;
  reserveA: number;
  reserveB: number;
  feeBp: number;
}

export async function hopAsks(c: HorizonClient, a: AssetRef, b: AssetRef, limit = 200): Promise<Ask[]> {
  const r = await c.get<{ asks: Array<{ price: string; amount: string }> }>("/order_book", {
    ...assetQuery("selling", b),
    ...assetQuery("buying", a),
    limit: String(limit),
  });
  return r.asks.map((x) => ({ price: Number(x.price), amount: Number(x.amount) }));
}

export async function hopPools(c: HorizonClient, a: AssetRef, b: AssetRef): Promise<PoolReserves[]> {
  const r = await c.get<{
    _embedded: { records: Array<{ id: string; fee_bp: number; reserves: Array<{ asset: string; amount: string }> }> };
  }>("/liquidity_pools", { reserves: `${assetParam(a)},${assetParam(b)}`, limit: "10" });
  return r._embedded.records.map((p) => ({
    id: p.id,
    reserveA: Number(p.reserves.find((x) => x.asset === assetParam(a))?.amount ?? 0),
    reserveB: Number(p.reserves.find((x) => x.asset === assetParam(b))?.amount ?? 0),
    feeBp: p.fee_bp,
  }));
}

export interface Fill {
  /** True when the book alone covers the request. */
  filled: boolean;
  /** Worst (highest) price level touched, A per B. */
  marginalPrice: number;
  /** Total A spent. */
  costA: number;
  /** Total B received. */
  outB: number;
}

/** Walk asks (sorted ascending by price) to receive `outB` of B. */
export function fillByOutput(asks: Ask[], outB: number): Fill {
  const sorted = [...asks].sort((x, y) => x.price - y.price);
  let remaining = outB;
  let costA = 0;
  let marginalPrice = 0;
  for (const l of sorted) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, l.amount);
    costA += take * l.price;
    remaining -= take;
    marginalPrice = l.price;
  }
  return { filled: remaining <= 1e-9, marginalPrice, costA, outB: outB - Math.max(0, remaining) };
}

/** Walk asks to spend `inA` of A. */
export function fillByInput(asks: Ask[], inA: number): Fill {
  const sorted = [...asks].sort((x, y) => x.price - y.price);
  let remaining = inA;
  let outB = 0;
  let marginalPrice = 0;
  for (const l of sorted) {
    if (remaining <= 0) break;
    const levelCost = l.amount * l.price;
    const spend = Math.min(remaining, levelCost);
    outB += spend / l.price;
    remaining -= spend;
    marginalPrice = l.price;
  }
  return { filled: remaining <= 1e-9, marginalPrice, costA: inA - Math.max(0, remaining), outB };
}
