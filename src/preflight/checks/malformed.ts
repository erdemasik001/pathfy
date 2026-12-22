import { AmountError, toStroops } from "../../amount.js";
import { assetEquals } from "../../assets.js";
import { StrKey } from "@stellar/stellar-sdk";
import type { PreflightCheck, PreflightRequest } from "../types.js";

/**
 * MALFORMED: invalid input. No network access.
 * Assets are already parsed (AssetRef); this checks accounts, amounts, slippage.
 */
export function checkMalformed(req: PreflightRequest): PreflightCheck {
  const problems: string[] = [];

  if (!StrKey.isValidEd25519PublicKey(req.source)) problems.push(`source "${req.source}" is not a valid G... account`);
  if (!StrKey.isValidEd25519PublicKey(req.destination))
    problems.push(`destination "${req.destination}" is not a valid G... account (muxed M... and contract C.../W... addresses are not supported)`);

  const amountField = req.mode === "strict_receive" ? "destAmount" : "sendAmount";
  const amount = req.mode === "strict_receive" ? req.destAmount : req.sendAmount;
  const other = req.mode === "strict_receive" ? req.sendAmount : req.destAmount;
  if (amount === undefined) problems.push(`${amountField} is required for ${req.mode}`);
  else {
    try {
      if (toStroops(amount) <= 0n) problems.push(`${amountField} must be positive`);
    } catch (e) {
      problems.push(`${amountField}: ${(e as AmountError).message}`);
    }
  }
  if (other !== undefined) problems.push(`${req.mode} takes only ${amountField}`);

  if (req.destMemo) {
    const { type, value } = req.destMemo;
    if (type === "id") {
      if (!/^\d{1,20}$/.test(value) || BigInt(value) > 18446744073709551615n) problems.push("destMemo id must be an unsigned 64-bit integer");
    } else if (type === "text") {
      if (Buffer.byteLength(value, "utf8") > 28) problems.push("destMemo text must be at most 28 bytes");
    } else problems.push('destMemo type must be "id" or "text"');
  }

  const bps = req.slippageBps;
  if (bps !== undefined && (!Number.isInteger(bps) || bps < 0 || bps >= 10_000))
    problems.push(`slippageBps must be an integer in [0, 10000)`);

  if (problems.length)
    return {
      id: "INPUT_VALID",
      maps_to: "MALFORMED",
      status: "FAIL",
      evidence: problems.join("; "),
      remedy: "Fix the request fields listed above.",
    };

  const same = assetEquals(req.sourceAsset, req.destAsset);
  return {
    id: "INPUT_VALID",
    maps_to: "MALFORMED",
    status: "PASS",
    evidence: same
      ? "valid; source and destination asset are the same (a plain payment would be cheaper)"
      : "accounts, assets and amount are well-formed (≤ 7 decimals, > 0)",
  };
}
