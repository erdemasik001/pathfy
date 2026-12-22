/**
 * Stellar amounts as bigint stroops (1 unit = 10^7 stroops).
 * Every amount Pathfy reasons about goes through here; no floats in bounds.
 */

export const STROOPS_PER_UNIT = 10_000_000n;
export const INT64_MAX = 9_223_372_036_854_775_807n;

export class AmountError extends Error {}

/** Parse a decimal string with at most 7 fractional digits. */
export function toStroops(s: string): bigint {
  const t = s.trim();
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(t);
  if (!m) {
    if (/^\d+\.\d{8,}$/.test(t)) throw new AmountError(`"${s}" has more than 7 decimal places`);
    throw new AmountError(`"${s}" is not a non-negative decimal amount`);
  }
  const whole = BigInt(m[1]!);
  const frac = BigInt((m[2] ?? "").padEnd(7, "0"));
  const v = whole * STROOPS_PER_UNIT + frac;
  if (v > INT64_MAX) throw new AmountError(`"${s}" exceeds the int64 amount range`);
  return v;
}

export function fromStroops(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / STROOPS_PER_UNIT;
  const frac = (a % STROOPS_PER_UNIT).toString().padStart(7, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** v × (1 + bps/10000), rounded up: used for sendMax. */
export function addBpsCeil(v: bigint, bps: number): bigint {
  const num = v * BigInt(10_000 + bps);
  return (num + 9_999n) / 10_000n;
}

/** v × (1 − bps/10000), rounded down: used for destMin. */
export function subBpsFloor(v: bigint, bps: number): bigint {
  return (v * BigInt(10_000 - bps)) / 10_000n;
}

export function max0(v: bigint): bigint {
  return v < 0n ? 0n : v;
}
