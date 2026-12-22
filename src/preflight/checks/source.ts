import { fromStroops, max0, toStroops } from "../../amount.js";
import { assetName, type AssetRef } from "../../assets.js";
import { findBalance, minimumBalance, type HorizonAccount } from "../../horizon/accounts.js";
import { FEE_CAP_STROOPS, type PreflightCheck } from "../types.js";
import { short } from "./destination.js";

function isIssuer(source: string, asset: AssetRef) {
  return asset.type !== "native" && asset.issuer === source;
}

/** SRC_NO_TRUST — source must hold the send asset. */
export function checkSrcTrustline(source: string, acc: HorizonAccount | null, asset: AssetRef): PreflightCheck {
  const id = "SRC_TRUSTLINE";
  if (!acc)
    return {
      id,
      maps_to: "SRC_NO_TRUST",
      status: "FAIL",
      evidence: `source account ${short(source)} does not exist (404)`,
      remedy: "The source account must be created and funded before it can pay.",
    };
  if (asset.type === "native") return { id, maps_to: "SRC_NO_TRUST", status: "PASS", evidence: "XLM needs no trustline" };
  if (isIssuer(source, asset)) return { id, maps_to: "SRC_NO_TRUST", status: "PASS", evidence: `source is the ${asset.code} issuer` };
  if (findBalance(acc, asset)) return { id, maps_to: "SRC_NO_TRUST", status: "PASS", evidence: `trustline ${asset.code} present` };
  return {
    id,
    maps_to: "SRC_NO_TRUST",
    status: "FAIL",
    evidence: `source has no ${asset.code}:${short(asset.issuer)} trustline`,
    remedy: `The payer does not hold ${asset.code}. Pay with an asset the account holds, or open a trustline and fund it first.`,
  };
}

/** SRC_NOT_AUTHORIZED — source trustline must be authorized to send. */
export function checkSrcAuthorized(
  source: string,
  acc: HorizonAccount | null,
  asset: AssetRef,
  issuerAuthRequired: boolean | null,
): PreflightCheck {
  const id = "SRC_AUTHORIZED";
  if (!acc) return { id, maps_to: "SRC_NOT_AUTHORIZED", status: "SKIPPED", evidence: "source account does not exist" };
  if (asset.type === "native") return { id, maps_to: "SRC_NOT_AUTHORIZED", status: "PASS", evidence: "XLM needs no authorization" };
  if (isIssuer(source, asset)) return { id, maps_to: "SRC_NOT_AUTHORIZED", status: "PASS", evidence: "source is the issuer" };
  const line = findBalance(acc, asset);
  if (!line) return { id, maps_to: "SRC_NOT_AUTHORIZED", status: "SKIPPED", evidence: "no trustline" };
  const flag = issuerAuthRequired === null ? "" : `, issuer AUTH_REQUIRED=${issuerAuthRequired}`;
  if (line.is_authorized) return { id, maps_to: "SRC_NOT_AUTHORIZED", status: "PASS", evidence: `trustline is_authorized=true${flag}` };
  return {
    id,
    maps_to: "SRC_NOT_AUTHORIZED",
    status: "FAIL",
    evidence: `trustline is_authorized=false${flag}`,
    remedy: `The ${asset.code} issuer has frozen or not yet authorized the payer's trustline. The payer must be (re)authorized by the issuer.`,
  };
}

/**
 * UNDERFUNDED — the source must be able to spend `spend` of the send asset
 * while keeping its minimum balance and selling liabilities:
 *   native: balance − minBalance − selling_liabilities − fee ≥ spend
 *   credit: balance − selling_liabilities ≥ spend
 * For credit assets the XLM fee must also be covered.
 *
 * `spend` is sendMax (strict receive) or sendAmount (strict send).
 */
export function checkSrcBalance(
  source: string,
  acc: HorizonAccount | null,
  asset: AssetRef,
  spend: string | null,
  baseReserveStroops: bigint,
): PreflightCheck {
  const id = "SRC_BALANCE";
  if (!acc) return { id, maps_to: "UNDERFUNDED", status: "SKIPPED", evidence: "source account does not exist" };
  if (spend === null) return { id, maps_to: "UNDERFUNDED", status: "SKIPPED", evidence: "spend amount unknown (no path)" };
  const need = toStroops(spend);

  const xlm = findBalance(acc, { type: "native" })!;
  const minBal = minimumBalance(acc, baseReserveStroops);
  const xlmFreeRaw = toStroops(xlm.balance) - minBal - toStroops(xlm.selling_liabilities) - FEE_CAP_STROOPS;
  const xlmFree = max0(xlmFreeRaw);
  const reserveEv = `XLM ${xlm.balance} − min balance ${fromStroops(minBal)} ((2 + ${acc.subentry_count} subentries${sponsorEv(acc)}) × ${fromStroops(baseReserveStroops)}) − selling_liabilities ${xlm.selling_liabilities} − fee cap ${fromStroops(FEE_CAP_STROOPS)}`;

  if (asset.type === "native") {
    const ev = `available = ${reserveEv} = ${fromStroops(xlmFree)}; needs ${spend}`;
    if (xlmFree >= need) return { id, maps_to: "UNDERFUNDED", status: "PASS", evidence: ev };
    return {
      id,
      maps_to: "UNDERFUNDED",
      status: "FAIL",
      evidence: ev,
      remedy: `The payer is short ${fromStroops(need - xlmFree)} XLM. Top up the account, release reserve (remove subentries), or cancel sell offers.`,
    };
  }

  if (xlmFreeRaw < 0n) {
    return {
      id,
      maps_to: "UNDERFUNDED",
      status: "FAIL",
      evidence: `cannot cover the fee: ${reserveEv} < 0`,
      remedy: "The payer needs more XLM above its minimum balance to pay the transaction fee.",
    };
  }
  if (isIssuer(source, asset)) return { id, maps_to: "UNDERFUNDED", status: "PASS", evidence: "source is the issuer (unlimited supply)" };
  const line = findBalance(acc, asset);
  if (!line) return { id, maps_to: "UNDERFUNDED", status: "SKIPPED", evidence: "no trustline" };
  const free = max0(toStroops(line.balance) - toStroops(line.selling_liabilities));
  const ev = `available = ${assetName(asset)} ${line.balance} − selling_liabilities ${line.selling_liabilities} = ${fromStroops(free)}; needs ${spend}`;
  if (free >= need) return { id, maps_to: "UNDERFUNDED", status: "PASS", evidence: ev };
  return {
    id,
    maps_to: "UNDERFUNDED",
    status: "FAIL",
    evidence: ev,
    remedy: `The payer is short ${fromStroops(need - free)} ${assetName(asset)}. Fund the account or cancel sell offers that lock this balance.`,
  };
}

function sponsorEv(acc: HorizonAccount): string {
  const s = acc.num_sponsoring ?? 0;
  const d = acc.num_sponsored ?? 0;
  return s || d ? ` + ${s} sponsoring − ${d} sponsored` : "";
}
