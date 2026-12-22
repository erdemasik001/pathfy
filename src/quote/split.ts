/**
 * OFFER_CROSS_SELF: automatic split (strict receive).
 *
 * The protocol forbids a path payment from taking the payer's own offers, and
 * the Stellar path payments guide suggests splitting the payment into two
 * smaller path payments. The guide does not say how; Pathfy does it so that
 * neither part can reach an own offer:
 *
 *   leg 1  the chosen path P, but only as much as P's books can fill strictly
 *          below the price of the payer's own offer (with a 10% margin);
 *   leg 2  the rest, through a different path Q that has no own offer within
 *          reach and shares no hop (A→B) with P, so leg 1 cannot change Q's books.
 *
 * Both are operations of one transaction, so the payment is still atomic:
 * either the whole amount arrives or nothing moves.
 * Only used when path selection could not simply avoid the crossing path.
 */
import { assetEquals, assetName, assetParam, credit, type AssetRef } from "../assets.js";
import { addBpsCeil, fromStroops, toStroops } from "../amount.js";
import type { HorizonOffer } from "../horizon/accounts.js";
import type { HorizonClient } from "../horizon/client.js";
import { fillByOutput } from "../horizon/orderbook.js";
import { strictReceivePaths, type PathRecord } from "../horizon/paths.js";
import { checkSelfCross, crossingOffers, withoutOwnOffers } from "../preflight/checks/selfcross.js";
import { MAX_PATH_ASSETS, type PreflightRequest } from "../preflight/types.js";
import { SLIPPAGE_BPS, assessPath, type PathDepth } from "./depth.js";
import { MAX_CANDIDATES, chainOf, pick, type Candidate, type HopFetcher } from "./select.js";

/** Leg 1 may use at most this share of the book depth that sits below the own offer. */
export const SPLIT_MARGIN = 1.1;

export interface SplitLeg {
  path: PathRecord;
  depth: PathDepth;
  slippageBps: number;
  sendMax: string;
}

export interface SplitPlan {
  legs: [SplitLeg, SplitLeg];
  /** Human-readable reasoning for NO_SELF_CROSS. */
  evidence: string;
}

const hopKey = (a: AssetRef, b: AssetRef) => `${assetParam(a)}>${assetParam(b)}`;
const samePath = (x: AssetRef[], y: AssetRef[]) => x.length === y.length && x.every((a, i) => assetEquals(a, y[i]!));
const floor7 = (x: number) => Math.floor(x * 1e7) / 1e7;

/**
 * Pure: the largest destination amount path `chain` can deliver while every hop
 * that carries an own offer is filled strictly below that offer's price, with
 * SPLIT_MARGIN to spare. Books exclude the payer's own offers. Pools are ignored,
 * which can only overstate how far the books are walked (the safe direction).
 */
export function maxBelowOwnOffers(
  chain: AssetRef[],
  asks: Array<Array<{ price: number; amount: number }>>,
  offers: HorizonOffer[],
  upTo: number,
): number {
  const hops = chain.length - 1;
  const limits = Array.from({ length: hops }, (_, i) => {
    const own = crossingOffers(offers, chain[i]!, chain[i + 1]!);
    const usable = withoutOwnOffers(asks[i]!, own);
    if (!own.length) return { usable, cap: Infinity };
    const ownPrice = Math.min(...own.map((o) => Number(o.price)));
    const cap = usable.filter((l) => l.price < ownPrice).reduce((s, l) => s + l.amount, 0) / SPLIT_MARGIN;
    return { usable, cap };
  });
  const fits = (dest: number) => {
    let need = dest;
    for (let i = hops - 1; i >= 0; i--) {
      if (need > limits[i]!.cap) return false;
      const f = fillByOutput(limits[i]!.usable, need);
      if (!f.filled) return false;
      need = f.costA;
    }
    return true;
  };
  if (fits(upTo)) return upTo;
  let lo = 0;
  let hi = upTo;
  for (let k = 0; k < 50; k++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return floor7(lo);
}

/**
 * Second-path discovery. Horizon returns few paths per source asset (on testnet
 * only the cheapest one was returned when a direct book existed), so a route
 * that is worse for the full amount may never be listed. Find the destination
 * asset's other markets — what its offers are bought with, and its pool pairs —
 * and compose `source → … → X` (Horizon) with the direct hop `X → destination`.
 */
export async function viaDestinationMarkets(c: HorizonClient, src: AssetRef, dest: AssetRef, amount: string, maxMarkets = 5): Promise<PathRecord[]> {
  if (dest.type === "native") return [];
  type Offers = { _embedded: { records: Array<{ buying: { asset_type: string; asset_code?: string; asset_issuer?: string }; amount: string }> } };
  type Pools = { _embedded: { records: Array<{ reserves: Array<{ asset: string; amount: string }> }> } };
  // Best effort: discovery failing only means no extra candidates.
  const [offers, pools] = await Promise.all([
    c.getOrNull<Offers>("/offers", { selling: assetParam(dest), limit: "200" }).catch(() => null),
    c.getOrNull<Pools>("/liquidity_pools", { reserves: assetParam(dest), limit: "50" }).catch(() => null),
  ]);
  const size = new Map<string, number>();
  for (const o of offers?._embedded.records ?? []) {
    const k = o.buying.asset_type === "native" ? "native" : `${o.buying.asset_code}:${o.buying.asset_issuer}`;
    size.set(k, (size.get(k) ?? 0) + Number(o.amount));
  }
  for (const p of pools?._embedded.records ?? [])
    for (const r of p.reserves) if (r.asset !== assetParam(dest)) size.set(r.asset, (size.get(r.asset) ?? 0) + Number(r.amount));
  const markets = [...size.entries()]
    .filter(([k]) => k !== assetParam(src) && k !== assetParam(dest))
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxMarkets)
    .map(([k]) => parseAssetParam(k));

  const out: PathRecord[] = [];
  for (const x of markets) {
    const last = (await strictReceivePaths(c, x, dest, amount)).filter((r) => r.path.length === 0)[0];
    if (!last) continue;
    const first = (await strictReceivePaths(c, src, x, last.sourceAmount))
      .filter((r) => r.path.length + 1 <= MAX_PATH_ASSETS && !r.path.some((a) => assetEquals(a, dest) || assetEquals(a, x)))
      .sort((a, b) => Number(a.sourceAmount) - Number(b.sourceAmount))[0];
    if (!first) continue;
    out.push({ sourceAsset: src, sourceAmount: first.sourceAmount, destAsset: dest, destAmount: amount, path: [...first.path, x] });
  }
  return out;
}

function parseAssetParam(k: string): AssetRef {
  if (k === "native") return { type: "native" };
  const [code, issuer] = k.split(":") as [string, string];
  return credit(code, issuer);
}

function legOf(path: PathRecord, depth: PathDepth): SplitLeg {
  const slippageBps = SLIPPAGE_BPS[depth.verdict];
  return { path, depth, slippageBps, sendMax: fromStroops(addBpsCeil(toStroops(path.sourceAmount), slippageBps)) };
}

export async function planSplit(
  c: HorizonClient,
  req: PreflightRequest,
  selected: Candidate,
  offers: HorizonOffer[],
  fetchHop: HopFetcher,
): Promise<SplitPlan | null> {
  if (req.mode !== "strict_receive" || selected.selfCross !== "FAIL") return null;
  const total = Number(req.destAmount);
  const src = req.sourceAsset;
  const chainP = chainOf(src, selected.path);
  const hopsP = await Promise.all(chainP.slice(0, -1).map((a, i) => fetchHop(a, chainP[i + 1]!)));

  const d1 = maxBelowOwnOffers(
    chainP,
    hopsP.map((h) => h.asks),
    offers,
    total,
  );
  // Too small a first leg is not worth a second operation.
  if (d1 < total * 0.01 || d1 >= total) return null;
  const d1s = d1.toFixed(7);
  const d2s = fromStroops(toStroops(req.destAmount!) - toStroops(d1s));

  // Leg 1: the same path, smaller amount. Price it with Horizon if it still offers this path.
  const recs1 = await strictReceivePaths(c, src, req.destAsset, d1s);
  const r1 = recs1.find((r) => samePath(chainOf(src, r), chainP));
  if (!r1) return null;
  const leg1 = legOf(r1, assessPath("strict_receive", hopsP, d1));

  // Leg 2: the rest through a path with no own offer in reach and no hop in common with P.
  const pHops = new Set(chainP.slice(0, -1).map((a, i) => hopKey(a, chainP[i + 1]!)));
  const listed = await strictReceivePaths(c, src, req.destAsset, d2s);
  const discovered = await viaDestinationMarkets(c, src, req.destAsset, d2s);
  const recs2 = [...listed, ...discovered.filter((d) => !listed.some((l) => samePath(chainOf(src, l), chainOf(src, d))))]
    .filter((r) => r.path.length <= MAX_PATH_ASSETS)
    .filter((r) => {
      const ch = chainOf(src, r);
      return ch.slice(0, -1).every((a, i) => !pHops.has(hopKey(a, ch[i + 1]!)));
    })
    .sort((a, b) => Number(a.sourceAmount) - Number(b.sourceAmount))
    .slice(0, MAX_CANDIDATES);
  const cands: Candidate[] = [];
  for (const r of recs2) {
    const ch = chainOf(src, r);
    const hops = await Promise.all(ch.slice(0, -1).map((a, i) => fetchHop(a, ch[i + 1]!)));
    const books = hops.map((h, i) => ({ from: ch[i]!, to: ch[i + 1]!, asks: h.asks }));
    const selfCross = checkSelfCross("strict_receive", ch, offers, books, d2s).status;
    if (selfCross === "FAIL") continue;
    cands.push({ path: r, depth: assessPath("strict_receive", hops, Number(d2s)), selfCross });
  }
  const q = pick("strict_receive", cands);
  if (!q) return null;
  const leg2 = legOf(q.path, q.depth);

  const name = (r: PathRecord) => chainOf(src, r).map(assetName).join(" → ");
  const own = offers
    .filter((o) => chainP.slice(0, -1).some((a, i) => crossingOffers([o], a, chainP[i + 1]!).length))
    .map((o) => `offer ${o.id} at ${o.price}`)
    .join(", ");
  const evidence =
    `split into 2 path payments in one transaction: the full amount through ${name(selected.path)} would reach the source's own ${own}. ` +
    `Leg 1 delivers ${d1s} through ${name(r1)}, which its books fill below that price with a ${Math.round((SPLIT_MARGIN - 1) * 100)}% margin; ` +
    `leg 2 delivers ${d2s} through ${name(q.path)}, which shares no hop with leg 1 and has no own offer in reach`;
  return { legs: [leg1, leg2], evidence };
}
