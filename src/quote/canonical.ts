/**
 * Canonical JSON → SHA-256. The hash goes into the transaction's MEMO_HASH,
 * so anyone holding the quote JSON can recompute it and compare with the chain.
 *
 * Rules:
 *   - object keys sorted by Unicode code point, at every depth
 *   - no whitespace
 *   - every number serialized as a string (ECMAScript Number→String, the same
 *     shortest round-trip form JSON uses); bigint as its decimal string
 *   - `undefined` members omitted; `null` kept
 *   - strings and booleans as in JSON
 *   - the quote's own `id` and `canonicalHash` are excluded from the hashed body
 */
import { createHash } from "node:crypto";

export type Json = null | boolean | number | bigint | string | Json[] | { [k: string]: Json | undefined };

export function canonicalize(v: Json | undefined): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new TypeError(`cannot canonicalize non-finite number ${v}`);
      return JSON.stringify(String(v));
    case "bigint":
      return JSON.stringify(v.toString());
    case "string":
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return `[${v.map((x) => canonicalize(x === undefined ? null : x)).join(",")}]`;
      const keys = Object.keys(v)
        .filter((k) => v[k] !== undefined)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`cannot canonicalize ${typeof v}`);
  }
}

export const HASH_EXCLUDED = ["id", "canonicalHash"] as const;

/** The exact bytes that are hashed. */
export function hashBody(quote: Record<string, unknown>): string {
  const body: Record<string, unknown> = { ...quote };
  for (const k of HASH_EXCLUDED) delete body[k];
  return canonicalize(body as Json);
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function canonicalHash(quote: Record<string, unknown>): string {
  return sha256Hex(hashBody(quote));
}
