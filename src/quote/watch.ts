/**
 * Depth watch: does a quote's bound still hold right now?
 *
 * A quote is a snapshot. Between quoting and signing (up to 60 s), offers can be
 * taken or pulled. `watchQuote` re-prices the quote's own path(s) against the
 * current ledger and says whether the payment would still settle inside the
 * quoted bound — before the payer signs, not after it fails.
 *
 *   HOLDS      current price within the bound, depth not THIN
 *   AT_RISK    within the bound, but more than half the slippage allowance is
 *              used up, or the path has become THIN
 *   BREACHED   the payment would now fail with OVER_SENDMAX / UNDER_DESTMIN
 *   PATH_GONE  the quoted path can no longer carry the amount
 *   EXPIRED    past validUntil: the transaction can no longer be applied
 */
import { assetEquals, type AssetRef } from "../assets.js";
import type { HorizonClient } from "../horizon/client.js";
import { fillByInput, fillByOutput } from "../horizon/orderbook.js";
import { strictReceivePaths, strictSendPaths, type PathRecord } from "../horizon/paths.js";
import { getLatestLedger } from "../horizon/accounts.js";
import { assessPath, type DepthVerdict } from "./depth.js";
import { horizonHopFetcher, type HopFetcher } from "./select.js";
import type { PathHop, Quote } from "./types.js";
import { maxTimeOf } from "./build.js";

export type WatchStatus = "HOLDS" | "AT_RISK" | "BREACHED" | "PATH_GONE" | "EXPIRED";
const RANK: Record<WatchStatus, number> = { HOLDS: 0, AT_RISK: 1, BREACHED: 2, PATH_GONE: 3, EXPIRED: 4 };

export interface WatchLeg {
  path: PathHop[];
  /** strict receive: source cost; strict send: amount delivered. */
  quoted: string;
  current: string | null;
  /** Where `current` came from: Horizon's pathfinder, or Pathfy's walk of the books when Horizon no longer lists this path. */
  priceSource: "horizon" | "book-walk" | null;
  bound: string;
  /** Share of the slippage allowance (quoted → bound) the price has used up; > 1 means breached. */
  allowanceUsed: number | null;
  headroomRatio: number;
  depthVerdict: DepthVerdict;
  status: WatchStatus;
}

export interface WatchResult {
  quoteId: string;
  checkedAt: string;
  ledger: number;
  quotedAtLedger: number;
  secondsLeft: number;
  status: WatchStatus;
  message: string;
  legs: WatchLeg[];
}

const samePath = (a: AssetRef[], b: AssetRef[]) => a.length === b.length && a.every((x, i) => assetEquals(x, b[i]!));
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

interface LegSpec {
  path: PathHop[];
  amount: string; // destAmount (receive) or sendAmount (send)
  quoted: string;
  bound: string;
}

function legsOf(q: Quote): LegSpec[] {
  if (q.legs?.length) return q.legs.map((l) => ({ path: l.path, amount: l.destAmount, quoted: l.quotedSourceAmount, bound: l.sendMax }));
  if (q.mode === "strict_receive") return [{ path: q.path, amount: q.destAmount!, quoted: q.quotedSourceAmount ?? "0", bound: q.sendMax ?? "0" }];
  return [{ path: q.path, amount: q.sendAmount!, quoted: q.quotedDestAmount ?? "0", bound: q.destMin ?? "0" }];
}

export async function watchQuote(c: HorizonClient, q: Quote, opts: { now?: () => Date; fetchHop?: HopFetcher } = {}): Promise<WatchResult> {
  const now = (opts.now ?? (() => new Date()))();
  const fetchHop = opts.fetchHop ?? horizonHopFetcher(c);
  const ledger = await getLatestLedger(c);
  const receive = q.mode === "strict_receive";
  const src = q.source.asset;
  const dst = q.destination.asset;
  const secondsLeft = maxTimeOf(q) - Math.floor(now.getTime() / 1000);

  const legs: WatchLeg[] = [];
  for (const spec of legsOf(q)) {
    const chain = [src, ...spec.path.map((h) => h.asset), dst];
    const hops = await Promise.all(chain.slice(0, -1).map((a, i) => fetchHop(a, chain[i + 1]!)));
    const depth = assessPath(q.mode, hops, Number(spec.amount));

    const recs: PathRecord[] = receive ? await strictReceivePaths(c, src, dst, spec.amount) : await strictSendPaths(c, src, spec.amount, dst);
    const listed = recs.find((r) => samePath([src, ...r.path, dst], chain));
    let current: number | null = listed ? Number(receive ? listed.sourceAmount : listed.destAmount) : null;
    let priceSource: WatchLeg["priceSource"] = listed ? "horizon" : null;
    if (current === null) {
      // Horizon lists few paths per source asset; walk the quoted path's books ourselves (pools ignored: conservative).
      current = walkBooks(receive, hops.map((h) => h.asks), Number(spec.amount));
      if (current !== null) priceSource = "book-walk";
    }

    const quoted = Number(spec.quoted);
    const bound = Number(spec.bound);
    const allowance = Math.abs(bound - quoted);
    const used = current === null ? null : allowance > 0 ? (receive ? current - quoted : quoted - current) / allowance : 0;
    const breached = current !== null && (receive ? current > bound + 1e-7 : current < bound - 1e-7);
    const status: WatchStatus =
      current === null ? "PATH_GONE" : breached ? "BREACHED" : (used ?? 0) > 0.5 || depth.verdict === "THIN" ? "AT_RISK" : "HOLDS";
    legs.push({
      path: spec.path,
      quoted: spec.quoted,
      current: current === null ? null : current.toFixed(7),
      priceSource,
      bound: spec.bound,
      allowanceUsed: used === null ? null : r4(used),
      headroomRatio: r4(depth.headroomRatio),
      depthVerdict: depth.verdict,
      status,
    });
  }

  let status = legs.reduce<WatchStatus>((w, l) => (RANK[l.status] > RANK[w] ? l.status : w), "HOLDS");
  if (secondsLeft <= 0) status = "EXPIRED";
  const message = {
    HOLDS: "The quoted bound still holds against the current ledger.",
    AT_RISK: "Still inside the bound, but the margin is mostly used or the path has thinned. Sign now or re-quote.",
    BREACHED: `The price has moved past the bound: the payment would fail with ${receive ? "OVER_SENDMAX" : "UNDER_DESTMIN"}. Re-quote before signing.`,
    PATH_GONE: "The quoted path can no longer carry the amount. Re-quote.",
    EXPIRED: "The quote's validity window has ended; its transaction can no longer be applied. Re-quote.",
  }[status];

  return { quoteId: q.id, checkedAt: now.toISOString(), ledger: ledger.sequence, quotedAtLedger: q.quotedAtLedger, secondsLeft: Math.max(0, secondsLeft), status, message, legs };
}

/** Cost (receive) or output (send) of the path from its order books alone; null if they cannot fill it. */
export function walkBooks(receive: boolean, asks: Array<Array<{ price: number; amount: number }>>, amount: number): number | null {
  if (receive) {
    let need = amount;
    for (let i = asks.length - 1; i >= 0; i--) {
      const f = fillByOutput(asks[i]!, need);
      if (!f.filled) return null;
      need = f.costA;
    }
    return need;
  }
  let have = amount;
  for (const a of asks) {
    const f = fillByInput(a, have);
    if (!f.filled) return null;
    have = f.outB;
  }
  return have;
}
