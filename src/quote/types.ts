import type { AssetRef } from "../assets.js";
import type { Network } from "../horizon/client.js";
import type { PreflightCheck, Verdict, Mode } from "../preflight/types.js";
import type { DepthVerdict } from "./depth.js";

export interface PathHop {
  asset: AssetRef;
}

export interface DepthAssessment {
  /** 0-indexed hop with the least headroom; -1 when there is no path. */
  thinnestHop: number;
  /** Depth within the 2% band ÷ amount needed, on the thinnest hop (4 decimals). */
  headroomRatio: number;
  verdict: DepthVerdict;
  measuredAt: string;
  ledger: number;
}

/** A path Pathfy measured and did not necessarily choose. */
export interface Alternative {
  path: PathHop[];
  sourceAmount: string;
  destAmount: string;
  depthVerdict: DepthVerdict;
  headroomRatio: number;
  chosen: boolean;
}

/**
 * One path payment of a split quote (OFFER_CROSS_SELF avoidance, src/quote/split.ts).
 * Each leg becomes one operation of the same transaction.
 */
export interface QuoteLeg {
  path: PathHop[];
  destAmount: string;
  quotedSourceAmount: string;
  sendMax: string;
  slippageBps: number;
  depth: { headroomRatio: number; verdict: DepthVerdict };
}

export interface Quote {
  id: string;
  /** Bound into the hash so a quote cannot be replayed on the other network. */
  network: Network;
  mode: Mode;
  source: { account: string; asset: AssetRef };
  destination: { account: string; asset: AssetRef };
  destAmount?: string; // strict_receive (exact)
  sendAmount?: string; // strict_send (exact)
  /** What the chosen path cost / delivered when quoted (Horizon), before slippage. */
  quotedSourceAmount?: string;
  quotedDestAmount?: string;
  sendMax?: string; // strict_receive — computed by Pathfy
  destMin?: string; // strict_send — computed by Pathfy
  /** Intermediate assets only (at most 5). For a split quote, leg 1's path. */
  path: PathHop[];
  /** Present only when the payment is split into several path payments; totals are in the fields above. */
  legs?: QuoteLeg[];
  /**
   * Present only when the recipient needs its own memo (SEP-29 / exchange deposit).
   * The transaction then carries this memo instead of MEMO_HASH = canonicalHash.
   */
  memo?: { type: "id" | "text"; value: string };
  slippageBps: number;
  depth: DepthAssessment;
  alternatives: Alternative[];
  checks: PreflightCheck[];
  verdict: Verdict;
  quotedAtLedger: number;
  /** ISO, whole seconds; equals the transaction's timebounds.maxTime. */
  validUntil: string;
  canonicalHash: string;
  pathfyVersion: string;
}
