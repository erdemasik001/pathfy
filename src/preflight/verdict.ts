import type { PreflightCheck, Verdict } from "./types.js";

/** Any FAIL → WILL_FAIL; otherwise any WARN → AT_RISK; otherwise WILL_SETTLE. */
export function verdictOf(checks: PreflightCheck[]): Verdict {
  if (checks.some((c) => c.status === "FAIL")) return "WILL_FAIL";
  if (checks.some((c) => c.status === "WARN")) return "AT_RISK";
  return "WILL_SETTLE";
}
