import { assetName, issuerOf, type AssetRef } from "../../assets.js";
import type { PathRecord } from "../../horizon/paths.js";
import { MAX_PATH_ASSETS, type Mode, type PreflightCheck } from "../types.js";
import { short } from "./destination.js";

/**
 * Pick the path to use. Phase 1: cheapest record (min source_amount for strict
 * receive, max destination_amount for strict send) within the XDR path limit.
 * Phase 2 replaces this with depth-scored selection (docs/CORRIDORS.md, Finding 1).
 */
export function selectPath(mode: Mode, records: PathRecord[]): PathRecord | null {
  const ok = records.filter((r) => r.path.length <= MAX_PATH_ASSETS);
  if (!ok.length) return null;
  return ok.reduce((best, r) =>
    mode === "strict_receive"
      ? Number(r.sourceAmount) < Number(best.sourceAmount) ? r : best
      : Number(r.destAmount) > Number(best.destAmount) ? r : best,
  );
}

export function describePath(src: AssetRef, p: PathRecord): string {
  return [src, ...p.path, p.destAsset].map(assetName).join(" → ");
}

/** TOO_FEW_OFFERS — Horizon must find a path, within 5 intermediate assets. */
export function checkPathExists(
  mode: Mode,
  src: AssetRef,
  dst: AssetRef,
  amount: string,
  records: PathRecord[],
  selected: PathRecord | null,
): PreflightCheck {
  const id = "PATH_EXISTS";
  if (selected) {
    const hops = selected.path.length + 1;
    return {
      id,
      maps_to: "TOO_FEW_OFFERS",
      status: "PASS",
      evidence: `${records.length} path(s) returned; using ${describePath(src, selected)} (${hops} hop${hops > 1 ? "s" : ""}), source ${selected.sourceAmount} → destination ${selected.destAmount}`,
    };
  }
  const tooLong = records.length > 0;
  return {
    id,
    maps_to: "TOO_FEW_OFFERS",
    status: "FAIL",
    evidence: tooLong
      ? `${records.length} path(s) returned, all longer than ${MAX_PATH_ASSETS} intermediate assets`
      : `GET /paths/${mode === "strict_receive" ? "strict-receive" : "strict-send"} returned 0 records for ${assetName(src)} → ${amount} ${assetName(dst)}`,
    remedy:
      mode === "strict_receive"
        ? `No order books or pools connect ${assetName(src)} to ${assetName(dst)} for this amount. Try a smaller amount, a different source asset, or wait for liquidity.`
        : `No order books or pools connect ${assetName(src)} to ${assetName(dst)} for this amount. Try a smaller amount or a different destination asset.`,
  };
}

/** NO_ISSUER — every non-native asset on the path (ends included) must have an existing issuer. */
export function checkIssuers(assets: AssetRef[], issuers: Record<string, boolean>): PreflightCheck {
  const id = "ISSUERS_EXIST";
  const ids = [...new Set(assets.map(issuerOf).filter((x): x is string => x !== null))];
  if (!ids.length) return { id, maps_to: "NO_ISSUER", status: "PASS", evidence: "all assets are XLM" };
  const unknown = ids.filter((i) => issuers[i] === undefined);
  const missing = ids.filter((i) => issuers[i] === false);
  if (missing.length) {
    const which = assets.filter((a) => a.type !== "native" && missing.includes(a.issuer)).map(assetName);
    return {
      id,
      maps_to: "NO_ISSUER",
      status: "FAIL",
      evidence: `issuer account(s) not found: ${missing.map(short).join(", ")} (assets ${[...new Set(which)].join(", ")})`,
      remedy: "An asset on this path has no issuer account. Choose a different path or asset.",
    };
  }
  if (unknown.length)
    return { id, maps_to: "NO_ISSUER", status: "SKIPPED", evidence: `issuer(s) not checked: ${unknown.map(short).join(", ")}` };
  return { id, maps_to: "NO_ISSUER", status: "PASS", evidence: `${ids.length} issuer account(s) exist` };
}
