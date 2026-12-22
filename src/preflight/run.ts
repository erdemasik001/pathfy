/**
 * Pre-flight orchestration.
 *
 *   gatherSnapshot  — reads the ledger (network), in the spec's order:
 *                     destination → source → paths → issuers → source offers → hop books
 *   evaluate        — pure: snapshot + request → checks + verdict
 *
 * Nothing the caller says about trustlines, balances, paths or bounds is
 * trusted; all of it comes from the snapshot.
 */
import type { HorizonOffer } from "../horizon/accounts.js";
import { issuerOf, type AssetRef } from "../assets.js";
import { getAccount, getLatestLedger, getOffers, type HorizonAccount } from "../horizon/accounts.js";
import type { HorizonClient } from "../horizon/client.js";
import { hopAsks } from "../horizon/orderbook.js";
import { strictReceivePaths, strictSendPaths, type PathRecord } from "../horizon/paths.js";
import { checkBound, computeBounds, type Bounds } from "./checks/bounds.js";
import {
  checkDestAuthorized,
  checkDestExists,
  checkDestLineCapacity,
  checkDestMemo,
  checkDestTrustline,
} from "./checks/destination.js";
import { checkMalformed } from "./checks/malformed.js";
import { checkIssuers, checkPathExists, selectPath } from "./checks/path.js";
import { checkSelfCross, crossingOffers } from "./checks/selfcross.js";
import { checkSrcAuthorized, checkSrcBalance, checkSrcTrustline } from "./checks/source.js";
import {
  DEFAULT_SLIPPAGE_BPS,
  type HopBook,
  type LedgerSnapshot,
  type PreflightCheck,
  type PreflightRequest,
  type Verdict,
} from "./types.js";
import { verdictOf } from "./verdict.js";

export interface PreflightResult {
  request: PreflightRequest;
  verdict: Verdict;
  checks: PreflightCheck[];
  path: PathRecord | null;
  /** [source asset, ...intermediates, destination asset] */
  chain: AssetRef[] | null;
  bounds: Bounds | null;
  slippageBps: number;
  ledger: number | null;
}

export function chainOf(req: PreflightRequest, p: PathRecord | null): AssetRef[] | null {
  return p ? [req.sourceAsset, ...p.path, req.destAsset] : null;
}

export type PathChooser = (req: PreflightRequest, paths: PathRecord[], sourceOffers: HorizonOffer[]) => Promise<PathRecord | null>;

const cheapest: PathChooser = async (req, paths) => selectPath(req.mode, paths);

export async function gatherSnapshot(c: HorizonClient, req: PreflightRequest, choose: PathChooser = cheapest): Promise<LedgerSnapshot> {
  const [ledger, destAccount, sourceAccount] = await Promise.all([
    getLatestLedger(c),
    getAccount(c, req.destination),
    getAccount(c, req.source),
  ]);

  const paths =
    req.mode === "strict_receive"
      ? await strictReceivePaths(c, req.sourceAsset, req.destAsset, req.destAmount!)
      : await strictSendPaths(c, req.sourceAsset, req.sendAmount!, req.destAsset);
  // Read before choosing: the chooser avoids paths that would cross the source's own offers.
  const sourceOffers = sourceAccount ? await getOffers(c, req.source) : [];
  const selected = await choose(req, paths, sourceOffers);
  const chain = chainOf(req, selected) ?? [req.sourceAsset, req.destAsset];

  const known: Record<string, HorizonAccount | null> = { [req.source]: sourceAccount, [req.destination]: destAccount };
  const issuerIds = [...new Set(chain.map(issuerOf).filter((x): x is string => x !== null))];
  const issuers: Record<string, boolean> = {};
  const issuerAuthRequired: Record<string, boolean> = {};
  await Promise.all(
    issuerIds.map(async (id) => {
      const acc = id in known ? known[id]! : await getAccount(c, id);
      issuers[id] = acc !== null;
      if (acc) issuerAuthRequired[id] = acc.flags.auth_required;
    }),
  );

  let hopBooks: HopBook[] = [];
  if (selected && chain.slice(0, -1).some((a, i) => crossingOffers(sourceOffers, a, chain[i + 1]!).length)) {
    hopBooks = await Promise.all(
      chain.slice(0, -1).map(async (a, i) => ({ from: a, to: chain[i + 1]!, asks: await hopAsks(c, a, chain[i + 1]!) })),
    );
  }

  return { ledger, sourceAccount, destAccount, issuers, issuerAuthRequired, paths, selected, sourceOffers, hopBooks };
}

export interface EvaluateOptions {
  /** Overrides the request's slippage (quotes derive it from depth). */
  slippageBps?: number;
  /** Checks appended after the bound (e.g. path depth). */
  extraChecks?: PreflightCheck[];
}

export function evaluate(req: PreflightRequest, snap: LedgerSnapshot | null, opts: EvaluateOptions = {}): PreflightResult {
  const slippageBps = opts.slippageBps ?? req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const input = checkMalformed(req);
  if (input.status === "FAIL" || !snap) {
    const rest = CHECK_ORDER.slice(1).map(([id, maps_to]) => ({
      id: id === "SEND_MAX_BOUND" && req.mode === "strict_send" ? "DEST_MIN_BOUND" : id,
      maps_to: maps_to(req),
      status: "SKIPPED" as const,
      evidence: "input is malformed",
    }));
    return { request: req, verdict: "WILL_FAIL", checks: [input, ...rest], path: null, chain: null, bounds: null, slippageBps, ledger: null };
  }

  const path = snap.selected !== undefined ? snap.selected : selectPath(req.mode, snap.paths);
  const chain = chainOf(req, path);
  const bounds = path ? computeBounds(req.mode, path, slippageBps) : null;
  const amount = req.mode === "strict_receive" ? req.destAmount! : req.sendAmount!;

  // What the destination will receive and what the source will spend at most.
  const receive = req.mode === "strict_receive" ? req.destAmount! : (path?.destAmount ?? null);
  const spend = req.mode === "strict_receive" ? (bounds?.sendMax ?? null) : req.sendAmount!;
  const srcIssuer = issuerOf(req.sourceAsset);

  const checks: PreflightCheck[] = [
    input,
    checkDestExists(req.destination, snap.destAccount, req.destAsset),
    checkDestTrustline(req.destination, snap.destAccount, req.destAsset),
    checkDestAuthorized(req.destination, snap.destAccount, req.destAsset),
    checkDestLineCapacity(req.destination, snap.destAccount, req.destAsset, receive),
    checkSrcTrustline(req.source, snap.sourceAccount, req.sourceAsset),
    checkSrcAuthorized(req.source, snap.sourceAccount, req.sourceAsset, srcIssuer ? (snap.issuerAuthRequired[srcIssuer] ?? null) : null),
    checkSrcBalance(req.source, snap.sourceAccount, req.sourceAsset, spend, snap.ledger.baseReserveStroops),
    checkPathExists(req.mode, req.sourceAsset, req.destAsset, amount, snap.paths, path),
    checkIssuers(chain ?? [req.sourceAsset, req.destAsset], snap.issuers),
    checkSelfCross(req.mode, chain, snap.sourceOffers, snap.hopBooks, amount),
    checkBound(req.mode, path, bounds, slippageBps),
    ...(opts.extraChecks ?? []),
    checkDestMemo(snap.destAccount, req.destMemo),
  ];

  return { request: req, verdict: verdictOf(checks), checks, path, chain, bounds, slippageBps, ledger: snap.ledger.sequence };
}

/** Check ids in output order, with the result code each one prevents. */
export const CHECK_ORDER: Array<[string, (r: PreflightRequest) => string]> = [
  ["INPUT_VALID", () => "MALFORMED"],
  ["DEST_EXISTS", () => "NO_DESTINATION"],
  ["DEST_TRUSTLINE", () => "NO_TRUST"],
  ["DEST_AUTHORIZED", () => "NOT_AUTHORIZED"],
  ["DEST_LINE_CAPACITY", () => "LINE_FULL"],
  ["SRC_TRUSTLINE", () => "SRC_NO_TRUST"],
  ["SRC_AUTHORIZED", () => "SRC_NOT_AUTHORIZED"],
  ["SRC_BALANCE", () => "UNDERFUNDED"],
  ["PATH_EXISTS", () => "TOO_FEW_OFFERS"],
  ["ISSUERS_EXIST", () => "NO_ISSUER"],
  ["NO_SELF_CROSS", () => "OFFER_CROSS_SELF"],
  [
    "SEND_MAX_BOUND",
    (r) => (r.mode === "strict_receive" ? "OVER_SENDMAX" : "UNDER_DESTMIN"),
  ],
  ["DEST_MEMO_POLICY", () => "SEP-29"],
];

export async function preflight(c: HorizonClient, req: PreflightRequest): Promise<PreflightResult> {
  if (checkMalformed(req).status === "FAIL") return evaluate(req, null);
  return evaluate(req, await gatherSnapshot(c, req));
}

export function resultCodePrefix(req: PreflightRequest): string {
  return req.mode === "strict_receive" ? "PATH_PAYMENT_STRICT_RECEIVE_" : "PATH_PAYMENT_STRICT_SEND_";
}

