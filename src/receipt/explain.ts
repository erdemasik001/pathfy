/**
 * Result code → what happened, why, what to do, and which pre-flight check
 * would have caught it. Codes are the XDR names Horizon/Core return
 * (e.g. PATH_PAYMENT_STRICT_RECEIVE_NO_TRUST) or Horizon's tx_* / op_* forms.
 */

export interface Explanation {
  code: string;
  title: string;
  cause: string;
  remedy: string;
  /** Pre-flight check id that prevents this outcome, if any. */
  preventedBy?: string;
}

const OP: Record<string, Omit<Explanation, "code">> = {
  SUCCESS: { title: "Settled", cause: "The payment was delivered.", remedy: "Nothing to do." },
  MALFORMED: {
    title: "Malformed payment",
    cause: "The operation's input was invalid (amounts, assets or path).",
    remedy: "Rebuild the payment from a fresh Pathfy quote; do not edit the transaction by hand.",
    preventedBy: "INPUT_VALID",
  },
  UNDERFUNDED: {
    title: "Payer cannot cover the payment",
    cause: "The payer's available balance (after minimum reserve and selling liabilities) was below what the path needed.",
    remedy: "Top up the payer, cancel sell offers that lock the balance, or pay a smaller amount.",
    preventedBy: "SRC_BALANCE",
  },
  SRC_NO_TRUST: {
    title: "Payer does not hold the send asset",
    cause: "The paying account has no trustline for the asset it tried to send.",
    remedy: "Pay with an asset the account holds.",
    preventedBy: "SRC_TRUSTLINE",
  },
  SRC_NOT_AUTHORIZED: {
    title: "Payer not authorized to send this asset",
    cause: "The issuer has not authorized (or has frozen) the payer's trustline.",
    remedy: "The payer must be authorized by the asset issuer.",
    preventedBy: "SRC_AUTHORIZED",
  },
  NO_DESTINATION: {
    title: "Recipient account does not exist",
    cause: "There is no account at the destination address. A path payment cannot create accounts.",
    remedy: "Create and fund the recipient (CreateAccount) first, then open the needed trustline.",
    preventedBy: "DEST_EXISTS",
  },
  NO_TRUST: {
    title: "Recipient has no trustline for the asset",
    cause: "The recipient never opened a trustline for the asset being delivered, so it cannot hold it.",
    remedy: "The recipient must add a trustline (ChangeTrust) for the destination asset, then the payment can be retried.",
    preventedBy: "DEST_TRUSTLINE",
  },
  NOT_AUTHORIZED: {
    title: "Recipient not authorized to hold the asset",
    cause: "The issuer has not authorized the recipient's trustline.",
    remedy: "The recipient must complete the issuer's authorization process.",
    preventedBy: "DEST_AUTHORIZED",
  },
  LINE_FULL: {
    title: "Recipient's trustline limit is too low",
    cause: "Receiving the amount would exceed the trustline limit (including open buy offers).",
    remedy: "The recipient must raise the trustline limit or cancel buy offers, or the amount must be reduced.",
    preventedBy: "DEST_LINE_CAPACITY",
  },
  NO_ISSUER: {
    title: "An asset on the path has no issuer",
    cause: "The issuer account of one asset on the path does not exist.",
    remedy: "Use a different path or asset.",
    preventedBy: "ISSUERS_EXIST",
  },
  TOO_FEW_OFFERS: {
    title: "No liquidity connects the two assets",
    cause: "No order books or pools (within 5 intermediate assets) could fill the payment at submission time.",
    remedy: "Re-quote: liquidity may have moved. Try a smaller amount or another source asset.",
    preventedBy: "PATH_EXISTS",
  },
  OFFER_CROSS_SELF: {
    title: "Payment would trade against the payer's own offer",
    cause: "The path crossed an offer owned by the paying account.",
    remedy: "Split the payment in two, or move/cancel your own offers away from the top of the book, then re-quote.",
    preventedBy: "NO_SELF_CROSS",
  },
  OVER_SENDMAX: {
    title: "Price moved past the bound",
    cause: "Delivering the exact amount would have cost more than sendMax: the market moved between quote and settlement.",
    remedy: "Re-quote. If this repeats, the corridor is thin for this size: reduce or split the payment.",
    preventedBy: "PATH_DEPTH",
  },
  UNDER_DESTMIN: {
    title: "Price moved past the bound",
    cause: "The amount sent would have delivered less than destMin: the market moved between quote and settlement.",
    remedy: "Re-quote. If this repeats, the corridor is thin for this size: reduce or split the payment.",
    preventedBy: "PATH_DEPTH",
  },
};

const TX: Record<string, Omit<Explanation, "code">> = {
  tx_too_late: {
    title: "Quote expired",
    cause: "The transaction reached the network after its maxTime (the quote's validUntil).",
    remedy: "Request a new quote and sign promptly.",
  },
  tx_bad_seq: {
    title: "Sequence number out of date",
    cause: "The payer submitted another transaction after this one was built.",
    remedy: "Rebuild the transaction with the current sequence number (the quote is still usable if valid).",
  },
  tx_insufficient_fee: {
    title: "Fee too low for current surge pricing",
    cause: "The network was in surge pricing above Pathfy's fee cap.",
    remedy: "Retry later, or wrap the transaction in a fee bump.",
  },
  tx_insufficient_balance: {
    title: "Payer cannot pay the fee",
    cause: "The payer's XLM above minimum reserve did not cover the transaction fee.",
    remedy: "Add XLM to the payer.",
    preventedBy: "SRC_BALANCE",
  },
  tx_bad_auth: { title: "Bad signature", cause: "The transaction was not signed by the payer's key(s).", remedy: "Sign with the payer's key." },
  tx_no_source_account: {
    title: "Payer account does not exist",
    cause: "The source account was not found.",
    remedy: "Create and fund the payer.",
    preventedBy: "SRC_TRUSTLINE",
  },
};

/** Horizon op_* short names → XDR suffix. */
const HORIZON_OP: Record<string, string> = {
  op_success: "SUCCESS",
  op_malformed: "MALFORMED",
  op_underfunded: "UNDERFUNDED",
  op_src_no_trust: "SRC_NO_TRUST",
  op_src_not_authorized: "SRC_NOT_AUTHORIZED",
  op_no_destination: "NO_DESTINATION",
  op_no_trust: "NO_TRUST",
  op_not_authorized: "NOT_AUTHORIZED",
  op_line_full: "LINE_FULL",
  op_no_issuer: "NO_ISSUER",
  op_too_few_offers: "TOO_FEW_OFFERS",
  op_cross_self: "OFFER_CROSS_SELF",
  op_over_source_max: "OVER_SENDMAX",
  op_under_dest_min: "UNDER_DESTMIN",
};

/** Normalize any accepted form to the result code suffix (e.g. NO_TRUST) or a tx_* code. */
export function normalizeCode(code: string): string {
  if (code in HORIZON_OP) return HORIZON_OP[code]!;
  if (code.startsWith("tx_")) return code;
  return code.replace(/^PATH_PAYMENT_STRICT_(RECEIVE|SEND)_/, "");
}

export function explain(code: string): Explanation {
  const n = normalizeCode(code);
  const e = OP[n] ?? TX[n];
  if (e) return { code, ...e };
  return { code, title: "Unrecognized result", cause: `The network returned ${code}.`, remedy: "Inspect the transaction result XDR." };
}

export const EXPLAINED_CODES = { operation: Object.keys(OP), transaction: Object.keys(TX) };
