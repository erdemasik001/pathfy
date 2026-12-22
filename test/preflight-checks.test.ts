/**
 * One block per result code. Every check is a pure function of fixture data.
 */
import { describe, expect, it } from "vitest";
import { checkBound, computeBounds } from "../src/preflight/checks/bounds.js";
import {
  checkDestAuthorized,
  checkDestExists,
  checkDestLineCapacity,
  checkDestMemo,
  checkDestTrustline,
} from "../src/preflight/checks/destination.js";
import { checkMalformed } from "../src/preflight/checks/malformed.js";
import { checkIssuers, checkPathExists, selectPath } from "../src/preflight/checks/path.js";
import { checkSelfCross } from "../src/preflight/checks/selfcross.js";
import { checkSrcAuthorized, checkSrcBalance, checkSrcTrustline } from "../src/preflight/checks/source.js";
import type { PreflightRequest } from "../src/preflight/types.js";
import { verdictOf } from "../src/preflight/verdict.js";
import { DST, EURC, GHOST, ISSUER, ISSUER2, SRC, USDC, XLM, account, offer, path } from "./fixtures/factory.js";

const BASE_RESERVE = 5_000_000n; // 0.5 XLM

const req = (o: Partial<PreflightRequest> = {}): PreflightRequest => ({
  mode: "strict_receive",
  source: SRC,
  sourceAsset: XLM,
  destination: DST,
  destAsset: USDC,
  destAmount: "100",
  ...o,
});

describe("MALFORMED → INPUT_VALID", () => {
  it("passes a well-formed request", () => {
    expect(checkMalformed(req()).status).toBe("PASS");
  });
  it.each([
    ["more than 7 decimals", { destAmount: "1.00000001" }, "more than 7 decimal"],
    ["zero amount", { destAmount: "0" }, "must be positive"],
    ["negative amount", { destAmount: "-5" }, "non-negative"],
    ["missing amount", { destAmount: undefined }, "required"],
    ["both amounts", { sendAmount: "5" }, "takes only"],
    ["bad source key", { source: "GABC" }, "source"],
    ["muxed destination", { destination: "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ" }, "muxed"],
    ["slippage out of range", { slippageBps: 10_000 }, "slippageBps"],
    ["amount over int64", { destAmount: "922337203685.4775808" }, "int64"],
  ])("fails on %s", (_, over, msg) => {
    const c = checkMalformed(req(over as Partial<PreflightRequest>));
    expect(c.status).toBe("FAIL");
    expect(c.maps_to).toBe("MALFORMED");
    expect(c.evidence).toContain(msg);
  });
  it("notes same-asset payments without failing", () => {
    const c = checkMalformed(req({ sourceAsset: USDC }));
    expect(c.status).toBe("PASS");
    expect(c.evidence).toContain("same");
  });
});

describe("NO_DESTINATION → DEST_EXISTS", () => {
  it("passes when the account exists", () => {
    expect(checkDestExists(DST, account({ id: DST }), USDC).status).toBe("PASS");
  });
  it("fails on 404 and suggests CreateAccount for XLM", () => {
    const c = checkDestExists(DST, null, XLM);
    expect(c.status).toBe("FAIL");
    expect(c.remedy).toContain("CreateAccount");
  });
});

describe("NO_TRUST → DEST_TRUSTLINE", () => {
  it("fails when the destination has no trustline", () => {
    const c = checkDestTrustline(DST, account({ id: DST, lines: [{ asset: EURC, balance: "1" }] }), USDC);
    expect(c.status).toBe("FAIL");
    expect(c.maps_to).toBe("NO_TRUST");
    expect(c.remedy).toContain("ChangeTrust");
  });
  it("passes with a trustline", () => {
    expect(checkDestTrustline(DST, account({ id: DST, lines: [{ asset: USDC, balance: "0" }] }), USDC).status).toBe("PASS");
  });
  it("passes for XLM and for the issuer itself", () => {
    expect(checkDestTrustline(DST, account({ id: DST }), XLM).status).toBe("PASS");
    expect(checkDestTrustline(ISSUER, account({ id: ISSUER }), USDC).status).toBe("PASS");
  });
  it("is skipped when the destination does not exist", () => {
    expect(checkDestTrustline(DST, null, USDC).status).toBe("SKIPPED");
  });
});

describe("NOT_AUTHORIZED → DEST_AUTHORIZED", () => {
  it("fails on an unauthorized trustline", () => {
    const c = checkDestAuthorized(DST, account({ id: DST, lines: [{ asset: USDC, balance: "0", authorized: false, maintain: true }] }), USDC);
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("is_authorized_to_maintain_liabilities=true");
  });
  it("passes on an authorized trustline", () => {
    expect(checkDestAuthorized(DST, account({ id: DST, lines: [{ asset: USDC, balance: "0" }] }), USDC).status).toBe("PASS");
  });
});

describe("LINE_FULL → DEST_LINE_CAPACITY", () => {
  const dst = (limit: string, balance: string, buying = "0") =>
    account({ id: DST, lines: [{ asset: USDC, balance, limit, buying }] });

  it("fails when limit − balance is below the amount", () => {
    const c = checkDestLineCapacity(DST, dst("50", "0"), USDC, "100");
    expect(c.status).toBe("FAIL");
    expect(c.remedy).toContain("50.0000000");
  });
  it("counts buying liabilities against the room", () => {
    // limit 200, balance 50, buying 60 → room 90 < 100
    expect(checkDestLineCapacity(DST, dst("200", "50", "60"), USDC, "100").status).toBe("FAIL");
    // room exactly 100 → pass
    expect(checkDestLineCapacity(DST, dst("210", "50", "60"), USDC, "100").status).toBe("PASS");
  });
  it("has no limit for XLM", () => {
    expect(checkDestLineCapacity(DST, account({ id: DST }), XLM, "1000000").status).toBe("PASS");
  });
  it("is skipped when the received amount is unknown (strict send without path)", () => {
    expect(checkDestLineCapacity(DST, dst("50", "0"), USDC, null).status).toBe("SKIPPED");
  });
});

describe("SRC_NO_TRUST → SRC_TRUSTLINE", () => {
  it("fails when the source does not hold the asset", () => {
    expect(checkSrcTrustline(SRC, account({ id: SRC }), USDC).status).toBe("FAIL");
  });
  it("fails when the source account does not exist", () => {
    const c = checkSrcTrustline(SRC, null, XLM);
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("does not exist");
  });
  it("passes for XLM, a held asset, or the issuer", () => {
    expect(checkSrcTrustline(SRC, account({ id: SRC }), XLM).status).toBe("PASS");
    expect(checkSrcTrustline(SRC, account({ id: SRC, lines: [{ asset: USDC, balance: "1" }] }), USDC).status).toBe("PASS");
    expect(checkSrcTrustline(ISSUER, account({ id: ISSUER }), USDC).status).toBe("PASS");
  });
});

describe("SRC_NOT_AUTHORIZED → SRC_AUTHORIZED", () => {
  it("fails on a frozen trustline and reports the issuer flag", () => {
    const c = checkSrcAuthorized(SRC, account({ id: SRC, lines: [{ asset: USDC, balance: "5", authorized: false }] }), USDC, true);
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("AUTH_REQUIRED=true");
  });
  it("passes on an authorized trustline", () => {
    expect(checkSrcAuthorized(SRC, account({ id: SRC, lines: [{ asset: USDC, balance: "5" }] }), USDC, false).status).toBe("PASS");
  });
});

describe("UNDERFUNDED → SRC_BALANCE", () => {
  it("subtracts minimum balance, selling liabilities and the fee cap for XLM", () => {
    // 2 subentries → min balance (2+2)×0.5 = 2 XLM; selling 3; fee 0.01 → free = 100 − 2 − 3 − 0.01 = 94.99
    const acc = account({ id: SRC, xlm: "100", xlmSelling: "3", subentries: 2 });
    expect(checkSrcBalance(SRC, acc, XLM, "94.99", BASE_RESERVE).status).toBe("PASS");
    const c = checkSrcBalance(SRC, acc, XLM, "94.9900001", BASE_RESERVE);
    expect(c.status).toBe("FAIL");
    expect(c.remedy).toContain("0.0000001 XLM");
  });
  it("applies sponsorship to the minimum balance", () => {
    // (2 + 2 + 3 − 2) × 0.5 = 2.5 → free = 10 − 2.5 − 0.01 = 7.49
    const acc = account({ id: SRC, xlm: "10", subentries: 2, sponsoring: 3, sponsored: 2 });
    expect(checkSrcBalance(SRC, acc, XLM, "7.49", BASE_RESERVE).status).toBe("PASS");
    expect(checkSrcBalance(SRC, acc, XLM, "7.5", BASE_RESERVE).status).toBe("FAIL");
  });
  it("subtracts selling liabilities on credit assets", () => {
    const acc = account({ id: SRC, lines: [{ asset: USDC, balance: "100", selling: "40" }] });
    expect(checkSrcBalance(SRC, acc, USDC, "60", BASE_RESERVE).status).toBe("PASS");
    expect(checkSrcBalance(SRC, acc, USDC, "60.0000001", BASE_RESERVE).status).toBe("FAIL");
  });
  it("fails a credit payment when XLM cannot cover the fee", () => {
    const acc = account({ id: SRC, xlm: "1.005", subentries: 0, lines: [{ asset: USDC, balance: "100" }] });
    // min balance with 1 trustline: (2+0)×0.5 = 1 (subentries forced to 0) → 1.005 − 1 − 0.01 < 0
    const c = checkSrcBalance(SRC, acc, USDC, "1", BASE_RESERVE);
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("fee");
  });
  it("is skipped without a spend amount", () => {
    expect(checkSrcBalance(SRC, account({ id: SRC }), XLM, null, BASE_RESERVE).status).toBe("SKIPPED");
  });
});

describe("TOO_FEW_OFFERS → PATH_EXISTS", () => {
  it("fails when Horizon returns no path", () => {
    const c = checkPathExists("strict_receive", XLM, USDC, "100", [], null);
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("0 records");
  });
  it("fails when every path exceeds 5 intermediate assets", () => {
    const long = path(XLM, "1", USDC, "1", [EURC, EURC, EURC, EURC, EURC, EURC]);
    expect(selectPath("strict_receive", [long])).toBeNull();
    expect(checkPathExists("strict_receive", XLM, USDC, "1", [long], null).evidence).toContain("longer than 5");
  });
  it("selects the cheapest path in strict receive and the richest in strict send", () => {
    const a = path(XLM, "10", USDC, "1");
    const b = path(XLM, "9", USDC, "1", [EURC]);
    expect(selectPath("strict_receive", [a, b])).toBe(b);
    const c = path(XLM, "10", USDC, "1.1");
    const d = path(XLM, "10", USDC, "1.2", [EURC]);
    expect(selectPath("strict_send", [c, d])).toBe(d);
  });
  it("passes and describes the chosen path", () => {
    const p = path(XLM, "9", USDC, "1", [EURC]);
    const c = checkPathExists("strict_receive", XLM, USDC, "1", [p], p);
    expect(c.status).toBe("PASS");
    expect(c.evidence).toContain("XLM → EURC → USDC (2 hops)");
  });
});

describe("NO_ISSUER → ISSUERS_EXIST", () => {
  it("checks intermediate assets too", () => {
    const ghost = { type: "credit_alphanum4" as const, code: "GHST", issuer: GHOST };
    const c = checkIssuers([XLM, ghost, USDC], { [ISSUER]: true, [GHOST]: false });
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("GHST");
  });
  it("passes when all issuers exist", () => {
    expect(checkIssuers([XLM, EURC, USDC], { [ISSUER]: true, [ISSUER2]: true }).status).toBe("PASS");
  });
  it("passes trivially for XLM only", () => {
    expect(checkIssuers([XLM], {}).status).toBe("PASS");
  });
});

describe("OFFER_CROSS_SELF → NO_SELF_CROSS", () => {
  const chain = [XLM, USDC];
  // Hop XLM → USDC consumes offers selling USDC for XLM, priced in XLM per USDC.
  const book = [{ from: XLM, to: USDC, asks: [{ price: 9, amount: 50 }, { price: 9.1, amount: 50 }, { price: 9.5, amount: 1000 }] }];

  it("passes when the source has no offer on the crossing side", () => {
    const own = [offer("1", XLM, USDC, "100", "0.1")]; // sells XLM for USDC: same direction as the payment
    expect(checkSelfCross("strict_receive", chain, own, [], "100").status).toBe("PASS");
  });
  it("fails when the payment walks up to the source's own offer", () => {
    // need 100 USDC → walks 9 and 9.1 → marginal 9.1; own offer at 9.05 is crossed
    const own = [offer("7", USDC, XLM, "10", "9.05")];
    const c = checkSelfCross("strict_receive", chain, own, book, "100");
    expect(c.status).toBe("FAIL");
    expect(c.evidence).toContain("offer 7");
    expect(c.remedy).toContain("split");
  });
  it("warns when the own offer is on the hop but beyond the expected reach", () => {
    const own = [offer("8", USDC, XLM, "10", "9.4")];
    expect(checkSelfCross("strict_receive", chain, own, book, "100").status).toBe("WARN");
  });
  it("walks forward in strict send", () => {
    // spend 450 XLM → 50 USDC at 9 → marginal 9; own offer at 9 is crossed
    const own = [offer("9", USDC, XLM, "10", "9")];
    expect(checkSelfCross("strict_send", chain, own, book, "450").status).toBe("FAIL");
  });
  it("is skipped without a path", () => {
    expect(checkSelfCross("strict_receive", null, [], [], "1").status).toBe("SKIPPED");
  });
});

describe("OVER_SENDMAX / UNDER_DESTMIN → bounds", () => {
  it("rounds sendMax up and destMin down", () => {
    expect(computeBounds("strict_receive", path(XLM, "899.6764673", USDC, "100"), 50)).toEqual({ sendMax: "904.1748497" });
    expect(computeBounds("strict_send", path(XLM, "100", USDC, "11.1111111"), 50)).toEqual({ destMin: "11.0555555" });
  });
  it("reports the bound with the right result code per mode", () => {
    const p = path(XLM, "10", USDC, "1");
    expect(checkBound("strict_receive", p, computeBounds("strict_receive", p, 25), 25).maps_to).toBe("OVER_SENDMAX");
    expect(checkBound("strict_send", p, computeBounds("strict_send", p, 25), 25).maps_to).toBe("UNDER_DESTMIN");
  });
  it("is skipped without a path", () => {
    expect(checkBound("strict_receive", null, null, 50).status).toBe("SKIPPED");
  });
});

describe("SEP-29 → DEST_MEMO_POLICY", () => {
  it("warns when the destination requires a memo", () => {
    const acc = account({ id: DST, data: { "config.memo_required": Buffer.from("1").toString("base64") } });
    expect(checkDestMemo(acc).status).toBe("WARN");
  });
  it("passes otherwise", () => {
    expect(checkDestMemo(account({ id: DST })).status).toBe("PASS");
  });
});

describe("verdict", () => {
  const c = (status: "PASS" | "FAIL" | "WARN" | "SKIPPED") => ({ id: "x", maps_to: "x", status, evidence: "" });
  it("FAIL dominates, then WARN", () => {
    expect(verdictOf([c("PASS"), c("WARN"), c("FAIL")])).toBe("WILL_FAIL");
    expect(verdictOf([c("PASS"), c("WARN"), c("SKIPPED")])).toBe("AT_RISK");
    expect(verdictOf([c("PASS"), c("SKIPPED")])).toBe("WILL_SETTLE");
  });
});
