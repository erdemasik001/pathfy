/**
 * Depth-scored path selection (docs/CORRIDORS.md, Finding 1).
 *
 * Horizon's cheapest path is often a thin multi-hop route resting on a single
 * offer. Pathfy measures the cheapest few candidates, drops THIN ones, and picks
 * the one with the best committed bound (sendMax / destMin) after the slippage
 * its depth earns. If all are THIN it picks the one with the most headroom.
 */
import { assetParam, type AssetRef } from "../assets.js";
import type { HorizonClient } from "../horizon/client.js";
import { hopAsks, hopPools } from "../horizon/orderbook.js";
import type { PathRecord } from "../horizon/paths.js";
import type { HorizonOffer } from "../horizon/accounts.js";
import { checkSelfCross } from "../preflight/checks/selfcross.js";
import { MAX_PATH_ASSETS, type CheckStatus, type Mode } from "../preflight/types.js";
import { SLIPPAGE_BPS, assessPath, type HopData, type PathDepth } from "./depth.js";

export const MAX_CANDIDATES = 3;

export interface Candidate {
  path: PathRecord;
  depth: PathDepth;
  /** NO_SELF_CROSS result for this path at the full amount (PASS when the source has no offers). */
  selfCross: CheckStatus;
}

export interface Selection {
  selected: Candidate | null;
  candidates: Candidate[];
}

export function chainOf(src: AssetRef, p: PathRecord): AssetRef[] {
  return [src, ...p.path, p.destAsset];
}

function byCost(mode: Mode) {
  return (a: PathRecord, b: PathRecord) =>
    mode === "strict_receive" ? Number(a.sourceAmount) - Number(b.sourceAmount) : Number(b.destAmount) - Number(a.destAmount);
}

/**
 * The worst case the payer commits to: sendMax (strict receive, lower is
 * better) or destMin (strict send, higher is better), at the slippage the
 * candidate's own depth earns.
 */
export function committedAmount(mode: Mode, c: Candidate): number {
  const bps = SLIPPAGE_BPS[c.depth.verdict];
  return mode === "strict_receive" ? Number(c.path.sourceAmount) * (1 + bps / 10_000) : Number(c.path.destAmount) * (1 - bps / 10_000);
}

/**
 * Pure: among non-THIN candidates pick the best committed amount (so a cheaper
 * but shallower path only wins if it is still better after its larger
 * slippage). If every candidate is THIN, pick the one with the most headroom.
 */
export function pick(mode: Mode, candidates: Candidate[]): Candidate | null {
  if (!candidates.length) return null;
  // A path that would cross the payer's own offer fails on-chain (OFFER_CROSS_SELF). Avoid it when a
  // non-THIN path without that problem exists; otherwise keep it, so buildQuote can try a split first
  // and fall back to a THIN safe path only if splitting is impossible.
  const safe = candidates.filter((c) => c.selfCross !== "FAIL");
  if (safe.length < candidates.length && safe.some((c) => c.depth.verdict !== "THIN")) return pick(mode, safe);
  const ok = candidates.filter((c) => c.depth.verdict !== "THIN");
  if (ok.length) {
    const better = (a: Candidate, b: Candidate) =>
      mode === "strict_receive" ? committedAmount(mode, a) < committedAmount(mode, b) : committedAmount(mode, a) > committedAmount(mode, b);
    return ok.reduce((best, c) => (better(c, best) ? c : best));
  }
  return candidates.reduce((best, c) => (c.depth.headroomRatio > best.depth.headroomRatio ? c : best));
}

export type HopFetcher = (a: AssetRef, b: AssetRef) => Promise<HopData>;

export function horizonHopFetcher(c: HorizonClient): HopFetcher {
  const cache = new Map<string, Promise<HopData>>();
  return (a, b) => {
    const k = `${assetParam(a)}>${assetParam(b)}`;
    let v = cache.get(k);
    if (!v) {
      v = Promise.all([hopAsks(c, a, b), hopPools(c, a, b)]).then(([asks, pools]) => ({ asks, pools }));
      cache.set(k, v);
    }
    return v;
  };
}

export async function selectByDepth(
  mode: Mode,
  sourceAsset: AssetRef,
  amount: string,
  records: PathRecord[],
  fetchHop: HopFetcher,
  maxCandidates = MAX_CANDIDATES,
  ownOffers: HorizonOffer[] = [],
): Promise<Selection> {
  const ranked = records.filter((r) => r.path.length <= MAX_PATH_ASSETS).sort(byCost(mode)).slice(0, maxCandidates);
  const candidates: Candidate[] = [];
  for (const path of ranked) {
    const chain = chainOf(sourceAsset, path);
    const hops = await Promise.all(chain.slice(0, -1).map((a, i) => fetchHop(a, chain[i + 1]!)));
    const books = hops.map((h, i) => ({ from: chain[i]!, to: chain[i + 1]!, asks: h.asks }));
    const selfCross = ownOffers.length ? checkSelfCross(mode, chain, ownOffers, books, amount).status : "PASS";
    candidates.push({ path, depth: assessPath(mode, hops, Number(amount)), selfCross });
  }
  return { selected: pick(mode, candidates), candidates };
}
