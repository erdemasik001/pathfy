import { addBpsCeil, fromStroops, subBpsFloor, toStroops } from "../../amount.js";
import type { PathRecord } from "../../horizon/paths.js";
import type { Mode, PreflightCheck } from "../types.js";

export interface Bounds {
  sendMax?: string;
  destMin?: string;
}

/**
 * OVER_SENDMAX / UNDER_DESTMIN are closed by a bound, not a check:
 *   strict_receive: sendMax = quoted source_amount × (1 + bps/10000), rounded up
 *   strict_send:    destMin = quoted destination_amount × (1 − bps/10000), rounded down
 * The caller never supplies these.
 */
export function computeBounds(mode: Mode, path: PathRecord, slippageBps: number): Bounds {
  if (mode === "strict_receive") return { sendMax: fromStroops(addBpsCeil(toStroops(path.sourceAmount), slippageBps)) };
  return { destMin: fromStroops(subBpsFloor(toStroops(path.destAmount), slippageBps)) };
}

export function checkBound(mode: Mode, path: PathRecord | null, bounds: Bounds | null, slippageBps: number): PreflightCheck {
  const receive = mode === "strict_receive";
  const id = receive ? "SEND_MAX_BOUND" : "DEST_MIN_BOUND";
  const maps_to = receive ? "OVER_SENDMAX" : "UNDER_DESTMIN";
  if (!path || !bounds) return { id, maps_to, status: "SKIPPED", evidence: "no path to bound" };
  return {
    id,
    maps_to,
    status: "PASS",
    evidence: receive
      ? `sendMax = ${path.sourceAmount} × (1 + ${slippageBps} bps) = ${bounds.sendMax} (computed by Pathfy)`
      : `destMin = ${path.destAmount} × (1 − ${slippageBps} bps) = ${bounds.destMin} (computed by Pathfy)`,
  };
}
