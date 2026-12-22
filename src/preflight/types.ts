import type { AssetRef } from "../assets.js";
import type { HorizonAccount, HorizonOffer, LedgerInfo } from "../horizon/accounts.js";
import type { PathRecord } from "../horizon/paths.js";

export type Mode = "strict_receive" | "strict_send";
export type CheckStatus = "PASS" | "FAIL" | "WARN" | "SKIPPED";
export type Verdict = "WILL_SETTLE" | "AT_RISK" | "WILL_FAIL";

export interface PreflightCheck {
  id: string;
  /** The result code this check prevents (suffix of PATH_PAYMENT_STRICT_{RECEIVE,SEND}_*). */
  maps_to: string;
  status: CheckStatus;
  /** Concrete value read from the ledger, or the input that decided the status. */
  evidence: string;
  remedy?: string;
}

/** What the caller asks for. No sendMax / destMin: Pathfy computes them. */
export interface PreflightRequest {
  mode: Mode;
  source: string;
  sourceAsset: AssetRef;
  destination: string;
  destAsset: AssetRef;
  /** strict_receive: exact amount the destination must receive. */
  destAmount?: string;
  /** strict_send: exact amount the source spends. */
  sendAmount?: string;
  /** Slippage bound applied to the chosen path. Phase 2 derives it from depth. */
  slippageBps?: number;
  /**
   * The memo the recipient needs (an exchange deposit id, SEP-29). The transaction then carries it
   * instead of MEMO_HASH, and the quote is bound to the transaction by its record, not by the memo.
   */
  destMemo?: DestMemo;
}

export interface DestMemo {
  type: "id" | "text";
  value: string;
}

/** Hop-level order book data needed by the self-cross check. */
export interface HopBook {
  from: AssetRef;
  to: AssetRef;
  asks: Array<{ price: number; amount: number }>;
}

/** Everything read from the ledger. Checks are pure functions of this. */
export interface LedgerSnapshot {
  ledger: LedgerInfo;
  sourceAccount: HorizonAccount | null;
  destAccount: HorizonAccount | null;
  /** Issuer account id → exists. */
  issuers: Record<string, boolean>;
  /** Issuer account id → AUTH_REQUIRED flag (existing issuers only). */
  issuerAuthRequired: Record<string, boolean>;
  paths: PathRecord[];
  /** Path chosen during gathering (depth-scored in quotes). Absent → cheapest record. */
  selected?: PathRecord | null;
  sourceOffers: HorizonOffer[];
  /** Books for hops where the source has offers on the crossing side. */
  hopBooks: HopBook[];
}

/** Max per-operation fee Pathfy sets (stroops). Surge-pricing guidance: 100,000. */
export const FEE_CAP_STROOPS = 100_000n;
/** XDR: `Asset path<5>`. */
export const MAX_PATH_ASSETS = 5;
export const DEFAULT_SLIPPAGE_BPS = 50;
