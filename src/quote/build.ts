/**
 * Quote = pre-flight + depth-scored path + bound + validity window + hash.
 *
 * The caller supplies accounts, assets and one amount. Everything else —
 * the path, sendMax/destMin, the slippage — is derived from the ledger.
 */
import { createRequire } from "node:module";
import type { HorizonClient } from "../horizon/client.js";
import { checkMalformed } from "../preflight/checks/malformed.js";
import { evaluate, gatherSnapshot } from "../preflight/run.js";
import type { PreflightCheck, PreflightRequest } from "../preflight/types.js";
import { canonicalHash } from "./canonical.js";
import { SLIPPAGE_BPS, type DepthVerdict } from "./depth.js";
import { fromStroops, toStroops } from "../amount.js";
import { issuerOf } from "../assets.js";
import { getAccount } from "../horizon/accounts.js";
import { checkIssuers } from "../preflight/checks/path.js";
import { checkSrcBalance } from "../preflight/checks/source.js";
import { verdictOf } from "../preflight/verdict.js";
import { FEE_CAP_STROOPS } from "../preflight/types.js";
import { planSplit, type SplitPlan } from "./split.js";
import { horizonHopFetcher, pick, selectByDepth, type Candidate, type HopFetcher, type Selection } from "./select.js";
import type { Alternative, Quote, QuoteLeg } from "./types.js";

export const QUOTE_TTL_SECONDS = 60;

export const PATHFY_VERSION: string = (createRequire(import.meta.url)("../../package.json") as { version: string }).version;

export class MalformedRequestError extends Error {
  constructor(readonly check: PreflightCheck) {
    super(check.evidence);
  }
}

export interface BuildOptions {
  now?: () => Date;
  fetchHop?: HopFetcher;
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function depthCheck(mode: PreflightRequest["mode"], sel: Candidate | null): PreflightCheck {
  const id = "PATH_DEPTH";
  const maps_to = mode === "strict_receive" ? "OVER_SENDMAX" : "UNDER_DESTMIN";
  if (!sel) return { id, maps_to, status: "SKIPPED", evidence: "no path" };
  const d = sel.depth;
  const h = d.hops[d.thinnestHop]!;
  const evidence = `thinnest hop ${d.thinnestHop + 1}/${d.hops.length}: depth within 2% = ${fmt(h.bookDepth + h.poolDepth)} (book ${fmt(h.bookDepth)}, pools ${fmt(h.poolDepth)}) vs need ${fmt(h.need)} → headroom ${round4(d.headroomRatio)} (${d.verdict}); slippage ${SLIPPAGE_BPS[d.verdict]} bps`;
  if (d.verdict !== "THIN") return { id, maps_to, status: "PASS", evidence };
  return {
    id,
    maps_to,
    status: "WARN",
    evidence,
    remedy: `Liquidity on hop ${d.thinnestHop + 1} is thin for this size: the price can move past the bound before the payment lands. Reduce the amount, split the payment, or accept the ${SLIPPAGE_BPS.THIN} bps bound.`,
  };
}

function fmt(x: number): string {
  return x >= 1000 ? x.toFixed(0) : x.toPrecision(4);
}

export async function buildQuote(c: HorizonClient, req: PreflightRequest, opts: BuildOptions = {}): Promise<Quote> {
  const input = checkMalformed(req);
  if (input.status === "FAIL") throw new MalformedRequestError(input);

  const fetchHop = opts.fetchHop ?? horizonHopFetcher(c);
  const amount = req.mode === "strict_receive" ? req.destAmount! : req.sendAmount!;

  let selection: Selection = { selected: null, candidates: [] };
  const snap = await gatherSnapshot(c, req, async (r, paths, offers) => {
    selection = await selectByDepth(r.mode, r.sourceAsset, amount, paths, fetchHop, undefined, offers);
    return selection.selected?.path ?? null;
  });

  // The validity window starts once the ledger has been read, not when the request arrived.
  const now = (opts.now ?? (() => new Date()))();
  let sel = selection.selected;
  const evalFor = (s: Candidate | null) =>
    evaluate(req, { ...snap, selected: s?.path ?? null }, { slippageBps: SLIPPAGE_BPS[s?.depth.verdict ?? "THIN"], extraChecks: [depthCheck(req.mode, s)] });
  let pf = evalFor(sel);

  // OFFER_CROSS_SELF that path choice could not avoid: split, or else fall back to a THIN path that does not cross.
  let plan: SplitPlan | null = null;
  if (sel && pf.checks.find((ch) => ch.id === "NO_SELF_CROSS")?.status === "FAIL") {
    plan = await planSplit(c, req, sel, snap.sourceOffers, fetchHop);
    if (plan) await applySplit(c, req, snap, pf, plan);
    else {
      const safe = pick(req.mode, selection.candidates.filter((x) => x.selfCross !== "FAIL"));
      if (safe) {
        sel = safe;
        pf = evalFor(sel);
      }
    }
  }
  const depthVerdict: DepthVerdict = sel?.depth.verdict ?? "THIN";
  const slippageBps = SLIPPAGE_BPS[depthVerdict];
  const legs: QuoteLeg[] | undefined = plan?.legs.map((l) => ({
    path: l.path.path.map((asset) => ({ asset })),
    destAmount: l.path.destAmount,
    quotedSourceAmount: l.path.sourceAmount,
    sendMax: l.sendMax,
    slippageBps: l.slippageBps,
    depth: { headroomRatio: round4(l.depth.headroomRatio), verdict: l.depth.verdict },
  }));
  const sum = (xs: string[]) => fromStroops(xs.reduce((a, x) => a + toStroops(x), 0n));
  const worstLeg = plan ? plan.legs.reduce((w, l) => (l.depth.headroomRatio < w.depth.headroomRatio ? l : w)) : null;

  const nowSec = Math.floor(now.getTime() / 1000);
  const alternatives: Alternative[] = selection.candidates.map((cand) => ({
    path: cand.path.path.map((asset) => ({ asset })),
    sourceAmount: cand.path.sourceAmount,
    destAmount: cand.path.destAmount,
    depthVerdict: cand.depth.verdict,
    headroomRatio: round4(cand.depth.headroomRatio),
    chosen: cand === sel,
  }));

  const body: Omit<Quote, "id" | "canonicalHash"> = {
    network: c.network ?? "testnet",
    mode: req.mode,
    source: { account: req.source, asset: req.sourceAsset },
    destination: { account: req.destination, asset: req.destAsset },
    destAmount: req.destAmount,
    sendAmount: req.sendAmount,
    quotedSourceAmount: legs ? sum(legs.map((l) => l.quotedSourceAmount)) : sel?.path.sourceAmount,
    quotedDestAmount: sel?.path.destAmount,
    sendMax: legs ? sum(legs.map((l) => l.sendMax)) : pf.bounds?.sendMax,
    destMin: pf.bounds?.destMin,
    path: (legs ? legs[0]!.path : (sel?.path.path ?? []).map((asset) => ({ asset }))),
    ...(legs ? { legs } : {}),
    ...(req.destMemo ? { memo: { type: req.destMemo.type, value: req.destMemo.value } } : {}),
    slippageBps: legs ? Math.max(...legs.map((l) => l.slippageBps)) : slippageBps,
    depth: {
      thinnestHop: (worstLeg ?? sel)?.depth.thinnestHop ?? -1,
      headroomRatio: round4((worstLeg ?? sel)?.depth.headroomRatio ?? 0),
      verdict: worstLeg?.depth.verdict ?? depthVerdict,
      measuredAt: new Date(nowSec * 1000).toISOString(),
      ledger: snap.ledger.sequence,
    },
    alternatives,
    checks: pf.checks,
    verdict: pf.verdict,
    quotedAtLedger: snap.ledger.sequence,
    validUntil: new Date((nowSec + QUOTE_TTL_SECONDS) * 1000).toISOString(),
    pathfyVersion: PATHFY_VERSION,
  };
  const hash = canonicalHash(body as unknown as Record<string, unknown>);
  return { id: `q_${hash.slice(0, 16)}`, ...body, canonicalHash: hash };
}

/**
 * Rewrite the checks a split changes, from the same ledger snapshot:
 * self-cross (now avoided), the bound (per leg), the balance (total sendMax,
 * one fee cap per operation), issuers (leg 2 may add assets) and depth (worst leg).
 */
async function applySplit(
  c: HorizonClient,
  req: PreflightRequest,
  snap: Awaited<ReturnType<typeof gatherSnapshot>>,
  pf: ReturnType<typeof evaluate>,
  plan: SplitPlan,
): Promise<void> {
  const set = (check: PreflightCheck) => {
    const i = pf.checks.findIndex((x) => x.id === check.id);
    pf.checks[i] = check;
  };
  set({ id: "NO_SELF_CROSS", maps_to: "OFFER_CROSS_SELF", status: "PASS", evidence: plan.evidence });

  const total = plan.legs.reduce((a, l) => a + toStroops(l.sendMax), 0n);
  set({
    id: "SEND_MAX_BOUND",
    maps_to: "OVER_SENDMAX",
    status: "PASS",
    evidence:
      plan.legs.map((l, i) => `leg ${i + 1}: sendMax = ${l.path.sourceAmount} × (1 + ${l.slippageBps} bps) = ${l.sendMax}`).join("; ") +
      `; total ${fromStroops(total)} (computed by Pathfy)`,
  });

  // One fee cap per operation: the first is already reserved inside SRC_BALANCE.
  const extraFee = req.sourceAsset.type === "native" ? FEE_CAP_STROOPS * BigInt(plan.legs.length - 1) : 0n;
  set(checkSrcBalance(req.source, snap.sourceAccount, req.sourceAsset, fromStroops(total + extraFee), snap.ledger.baseReserveStroops));

  const assets = plan.legs.flatMap((l) => [req.sourceAsset, ...l.path.path, req.destAsset]);
  const issuers = { ...snap.issuers };
  for (const id of new Set(assets.map(issuerOf).filter((x): x is string => x !== null)))
    if (!(id in issuers)) issuers[id] = (await getAccount(c, id)) !== null;
  set(checkIssuers(assets, issuers));

  const worst = plan.legs.reduce((w, l) => (l.depth.headroomRatio < w.depth.headroomRatio ? l : w));
  const dc = depthCheck(req.mode, { path: worst.path, depth: worst.depth, selfCross: "PASS" });
  set({ ...dc, evidence: `worst leg (${plan.legs.indexOf(worst) + 1}): ${dc.evidence}` });

  pf.verdict = verdictOf(pf.checks);
}

/** Recompute the hash of a quote as received (e.g. from JSON) and compare. */
export function verifyQuoteHash(q: Quote): boolean {
  return canonicalHash(q as unknown as Record<string, unknown>) === q.canonicalHash && q.id === `q_${q.canonicalHash.slice(0, 16)}`;
}

/** Unix seconds of validUntil — the transaction's timebounds.maxTime. */
export function maxTimeOf(q: Quote): number {
  return Math.floor(Date.parse(q.validUntil) / 1000);
}
