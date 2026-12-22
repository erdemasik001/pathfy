import { StrKey } from "@stellar/stellar-sdk";

export type AssetRef =
  | { type: "native" }
  | { type: "credit_alphanum4" | "credit_alphanum12"; code: string; issuer: string };

export function credit(code: string, issuer: string): AssetRef {
  return { type: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12", code, issuer };
}

export const NATIVE: AssetRef = { type: "native" };

export class AssetParseError extends Error {}

/**
 * Parse `native`, `XLM` or `CODE:ISSUER`.
 * Codes are 1–12 alphanumeric characters (alphanum4 for ≤4, alphanum12 for 5–12).
 */
export function parseAsset(s: string): AssetRef {
  const t = s.trim();
  if (t === "native" || t.toUpperCase() === "XLM") return NATIVE;
  const parts = t.split(":");
  if (parts.length !== 2) throw new AssetParseError(`asset must be "native" or CODE:ISSUER, got "${s}"`);
  const [code, issuer] = parts as [string, string];
  if (!/^[A-Za-z0-9]{1,12}$/.test(code)) throw new AssetParseError(`invalid asset code "${code}" (1–12 alphanumeric)`);
  if (!StrKey.isValidEd25519PublicKey(issuer)) throw new AssetParseError(`invalid issuer "${issuer}"`);
  return credit(code, issuer);
}

export function assetName(a: AssetRef): string {
  return a.type === "native" ? "XLM" : a.code;
}

/** `native` or `CODE:ISSUER`: the form Horizon list parameters and pool reserves use. */
export function assetParam(a: AssetRef): string {
  return a.type === "native" ? "native" : `${a.code}:${a.issuer}`;
}

export function assetEquals(a: AssetRef, b: AssetRef): boolean {
  return assetParam(a) === assetParam(b);
}

/** Horizon `<prefix>_asset_type/_code/_issuer` query parameters. */
export function assetQuery(prefix: string, a: AssetRef): Record<string, string> {
  if (a.type === "native") return { [`${prefix}_asset_type`]: "native" };
  return {
    [`${prefix}_asset_type`]: a.type,
    [`${prefix}_asset_code`]: a.code,
    [`${prefix}_asset_issuer`]: a.issuer,
  };
}

export interface HorizonAsset {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
}

export function fromHorizon(h: HorizonAsset): AssetRef {
  if (h.asset_type === "native") return NATIVE;
  return { type: h.asset_type as "credit_alphanum4" | "credit_alphanum12", code: h.asset_code!, issuer: h.asset_issuer! };
}

export function issuerOf(a: AssetRef): string | null {
  return a.type === "native" ? null : a.issuer;
}
