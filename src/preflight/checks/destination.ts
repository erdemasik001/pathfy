import { INT64_MAX, fromStroops, max0, toStroops } from "../../amount.js";
import { assetName, type AssetRef } from "../../assets.js";
import { findBalance, memoRequired, type HorizonAccount } from "../../horizon/accounts.js";
import type { PreflightCheck, DestMemo } from "../types.js";

const skipped = (id: string, maps_to: string, why: string): PreflightCheck => ({
  id,
  maps_to,
  status: "SKIPPED",
  evidence: why,
});

/** NO_DESTINATION — destination account must exist (Horizon 404 → missing). */
export function checkDestExists(destination: string, acc: HorizonAccount | null, destAsset: AssetRef): PreflightCheck {
  if (acc) return { id: "DEST_EXISTS", maps_to: "NO_DESTINATION", status: "PASS", evidence: `account ${short(destination)} exists` };
  return {
    id: "DEST_EXISTS",
    maps_to: "NO_DESTINATION",
    status: "FAIL",
    evidence: `GET /accounts/${short(destination)} returned 404`,
    remedy:
      destAsset.type === "native"
        ? "The destination does not exist. A path payment cannot create it: fund it first with a CreateAccount operation."
        : `The destination does not exist. It must be created (CreateAccount) and open a ${assetName(destAsset)} trustline before it can be paid.`,
  };
}

/** Destination is the asset's issuer: it can receive without a trustline (the asset is burned). */
function isIssuer(destination: string, asset: AssetRef): boolean {
  return asset.type !== "native" && asset.issuer === destination;
}

/** NO_TRUST — destination must hold a trustline for the destination asset. */
export function checkDestTrustline(destination: string, acc: HorizonAccount | null, asset: AssetRef): PreflightCheck {
  const id = "DEST_TRUSTLINE";
  if (!acc) return skipped(id, "NO_TRUST", "destination account does not exist");
  if (asset.type === "native") return { id, maps_to: "NO_TRUST", status: "PASS", evidence: "XLM needs no trustline" };
  if (isIssuer(destination, asset))
    return { id, maps_to: "NO_TRUST", status: "PASS", evidence: `destination is the ${asset.code} issuer (received amount is burned)` };
  const line = findBalance(acc, asset);
  if (line) return { id, maps_to: "NO_TRUST", status: "PASS", evidence: `trustline ${asset.code} present, limit ${line.limit}` };
  return {
    id,
    maps_to: "NO_TRUST",
    status: "FAIL",
    evidence: `destination has no ${asset.code}:${short(asset.issuer)} trustline (${acc.balances.length} balance lines read)`,
    remedy: `The recipient must open a ${asset.code} trustline (ChangeTrust to ${asset.code}:${asset.issuer}) before it can be paid.`,
  };
}

/** NOT_AUTHORIZED — destination trustline must be fully authorized. */
export function checkDestAuthorized(destination: string, acc: HorizonAccount | null, asset: AssetRef): PreflightCheck {
  const id = "DEST_AUTHORIZED";
  if (!acc) return skipped(id, "NOT_AUTHORIZED", "destination account does not exist");
  if (asset.type === "native") return { id, maps_to: "NOT_AUTHORIZED", status: "PASS", evidence: "XLM needs no authorization" };
  if (isIssuer(destination, asset)) return { id, maps_to: "NOT_AUTHORIZED", status: "PASS", evidence: "destination is the issuer" };
  const line = findBalance(acc, asset);
  if (!line) return skipped(id, "NOT_AUTHORIZED", "no trustline to authorize");
  if (line.is_authorized) return { id, maps_to: "NOT_AUTHORIZED", status: "PASS", evidence: "trustline is_authorized=true" };
  return {
    id,
    maps_to: "NOT_AUTHORIZED",
    status: "FAIL",
    evidence: `trustline is_authorized=false, is_authorized_to_maintain_liabilities=${line.is_authorized_to_maintain_liabilities ?? false}`,
    remedy: `The ${asset.code} issuer has not authorized this recipient. The recipient must complete the issuer's authorization (KYC / SEP-8 or similar).`,
  };
}

/**
 * LINE_FULL — the trustline must have room for the received amount while
 * still covering its buying liabilities: limit − balance − buying_liabilities ≥ amount.
 */
export function checkDestLineCapacity(
  destination: string,
  acc: HorizonAccount | null,
  asset: AssetRef,
  receiveAmount: string | null,
): PreflightCheck {
  const id = "DEST_LINE_CAPACITY";
  if (!acc) return skipped(id, "LINE_FULL", "destination account does not exist");
  if (receiveAmount === null) return skipped(id, "LINE_FULL", "received amount unknown (no path)");
  if (isIssuer(destination, asset)) return { id, maps_to: "LINE_FULL", status: "PASS", evidence: "destination is the issuer (no limit)" };
  const line = findBalance(acc, asset);
  if (!line) return skipped(id, "LINE_FULL", "no trustline");

  const balance = toStroops(line.balance);
  const buying = toStroops(line.buying_liabilities);
  const limit = asset.type === "native" ? INT64_MAX : toStroops(line.limit!);
  const room = max0(limit - balance - buying);
  const need = toStroops(receiveAmount);
  const ev = `room = limit ${fmt(limit)} − balance ${line.balance} − buying_liabilities ${line.buying_liabilities} = ${fmt(room)}; receiving ${receiveAmount}`;
  if (room >= need) return { id, maps_to: "LINE_FULL", status: "PASS", evidence: ev };
  return {
    id,
    maps_to: "LINE_FULL",
    status: "FAIL",
    evidence: ev,
    remedy: `The recipient's ${assetName(asset)} trustline can take only ${fromStroops(room)}. They must raise the limit (ChangeTrust with limit ≥ ${fromStroops(balance + buying + need)}) or cancel buy offers, or the payment must be ≤ ${fromStroops(room)}.`,
  };
}

/** SEP-29 — not a result code, but a memo-required destination needs attention (Pathfy writes MEMO_HASH). */
export function checkDestMemo(acc: HorizonAccount | null, destMemo?: DestMemo): PreflightCheck {
  const id = "DEST_MEMO_POLICY";
  if (!acc) return skipped(id, "SEP-29", "destination account does not exist");
  const required = memoRequired(acc);
  const binding = "The transaction carries this memo instead of MEMO_HASH, so the quote is bound to it by Pathfy's record (every other field must match), not by the memo.";
  if (destMemo)
    return {
      id,
      maps_to: "SEP-29",
      status: "PASS",
      evidence: `${required ? "config.memo_required = 1; " : ""}the caller supplied MEMO_${destMemo.type.toUpperCase()} ${destMemo.value} for the recipient. ${binding}`,
    };
  if (!required) return { id, maps_to: "SEP-29", status: "PASS", evidence: "config.memo_required not set" };
  return {
    id,
    maps_to: "SEP-29",
    status: "WARN",
    evidence: "config.memo_required = 1",
    remedy:
      "The destination requires a memo. Pathfy's MEMO_HASH satisfies SEP-29, but an exchange that credits deposits by MEMO_ID / MEMO_TEXT will not attribute it. Ask the recipient for their deposit memo and quote again with destMemo.",
  };
}

function fmt(v: bigint): string {
  return v === INT64_MAX ? "∞" : fromStroops(v);
}

export function short(g: string): string {
  return `${g.slice(0, 4)}…${g.slice(-4)}`;
}
