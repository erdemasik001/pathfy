/**
 * Decode a transaction result (result_xdr) into what actually happened:
 * the result code and every fill, including whether it came from an order
 * book offer or a liquidity pool — the one thing Horizon's path endpoint
 * cannot tell us in advance.
 *
 * @stellar/stellar-sdk 17 decodes XDR to plain objects; we read their JSON
 * form (snake_case keys, int64 as strings).
 */
import { xdr } from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "../amount.js";
import { credit, type AssetRef } from "../assets.js";

export interface Fill {
  venue: "order_book" | "liquidity_pool";
  /** Offer id or liquidity pool id. */
  id: string;
  seller?: string;
  /** What the payment gave on this fill. */
  paid: { asset: AssetRef; amount: string };
  /** What the payment received on this fill. */
  received: { asset: AssetRef; amount: string };
}

export interface OpResult {
  opCode: string;
  fills: Fill[];
  delivered?: string;
}

export interface DecodedResult {
  /** e.g. tx_success, tx_failed, tx_too_late */
  txCode: string;
  /** e.g. PATH_PAYMENT_STRICT_RECEIVE_SUCCESS, PATH_PAYMENT_STRICT_SEND_NO_TRUST; undefined when no operation ran. */
  opCode?: string;
  fills: Fill[];
  /** Amount delivered to the destination, summed over operations (success only). */
  delivered?: string;
  feeCharged: string;
  /** Per operation, in order (a split quote has one per leg). */
  ops: OpResult[];
}

type J = any;

export function toJsonTree(v: unknown): J {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}

export function assetFromXdrJson(a: J): AssetRef {
  if (a === "native") return { type: "native" };
  const inner = a.credit_alphanum4 ?? a.credit_alphanum12;
  return credit(String(inner.asset_code).replace(/\0+$/, ""), inner.issuer);
}

function fillFrom(atom: J): Fill {
  const [kind, v] = Object.entries(atom)[0] as [string, J];
  const venue = kind === "liquidity_pool" ? "liquidity_pool" : "order_book";
  return {
    venue,
    id: venue === "liquidity_pool" ? String(v.liquidity_pool_id) : String(v.offer_id),
    seller: v.seller_id ?? undefined,
    // The counterparty sold `asset_sold` to the payment and bought `asset_bought` from it.
    paid: { asset: assetFromXdrJson(v.asset_bought), amount: fromStroops(BigInt(v.amount_bought)) },
    received: { asset: assetFromXdrJson(v.asset_sold), amount: fromStroops(BigInt(v.amount_sold)) },
  };
}

const OP_PREFIX: Record<string, string> = {
  path_payment_strict_receive: "PATH_PAYMENT_STRICT_RECEIVE_",
  path_payment_strict_send: "PATH_PAYMENT_STRICT_SEND_",
};

export function decodeResult(resultXdr: string): DecodedResult {
  const tree = toJsonTree(xdr.TransactionResult.fromXDR(resultXdr, "base64"));
  let res: J = tree.result;
  // Fee bump: unwrap to the inner transaction's result.
  if (typeof res === "object" && res !== null) {
    const k = Object.keys(res)[0]!;
    if (k.startsWith("tx_fee_bump_inner")) res = res[k].result.result;
  }
  const out: DecodedResult = { txCode: "", fills: [], ops: [], feeCharged: fromStroops(BigInt(tree.fee_charged)) };
  if (typeof res === "string") {
    out.txCode = res;
    return out;
  }
  const [txCode, ops] = Object.entries(res)[0] as [string, J[]];
  out.txCode = txCode;
  out.ops = (ops ?? []).map(decodeOp);
  if (!out.ops.length) return out;
  // The operation that decided the outcome: the first that did not succeed, else the last.
  const decisive = out.ops.find((o) => !o.opCode.endsWith("_SUCCESS")) ?? out.ops[out.ops.length - 1]!;
  out.opCode = decisive.opCode;
  out.fills = out.ops.flatMap((o) => o.fills);
  const delivered = out.ops.filter((o) => o.delivered !== undefined);
  if (delivered.length === out.ops.length)
    out.delivered = fromStroops(delivered.reduce((a, o) => a + toStroops(o.delivered!), 0n));
  return out;
}

function decodeOp(op: J): OpResult {
  if (typeof op === "string") return { opCode: op.toUpperCase(), fills: [] }; // e.g. op_bad_auth
  const [type, r] = Object.entries(op.op_inner)[0] as [string, J];
  const prefix = OP_PREFIX[type] ?? `${type.toUpperCase()}_`;
  if (typeof r === "string") return { opCode: prefix + r.toUpperCase(), fills: [] };
  return {
    opCode: `${prefix}SUCCESS`,
    fills: (r.success.offers as J[]).map(fillFrom),
    delivered: fromStroops(BigInt(r.success.last.amount)),
  };
}

/**
 * Reconstruct the asset chain actually traversed from the fills:
 * start at the source asset and follow paid → received.
 */
export function chainFromFills(source: AssetRef, dest: AssetRef, fills: Fill[]): AssetRef[] | null {
  const key = (a: AssetRef) => (a.type === "native" ? "native" : `${a.code}:${a.issuer}`);
  if (!fills.length) return key(source) === key(dest) ? [source] : null;
  const chain = [source];
  const seen = new Set([key(source)]);
  let cur = source;
  while (key(cur) !== key(dest)) {
    const next = fills.find((f) => key(f.paid.asset) === key(cur) && !seen.has(key(f.received.asset)));
    if (!next) return null;
    cur = next.received.asset;
    seen.add(key(cur));
    chain.push(cur);
  }
  return chain;
}
