import { assetEquals, fromHorizon, type AssetRef, type HorizonAsset } from "../assets.js";
import type { HorizonClient } from "./client.js";

/** The subset of Horizon's account record Pathfy reads. */
export interface HorizonBalance extends HorizonAsset {
  balance: string;
  limit?: string; // absent for native
  buying_liabilities: string;
  selling_liabilities: string;
  is_authorized?: boolean;
  is_authorized_to_maintain_liabilities?: boolean;
  liquidity_pool_id?: string; // pool share trustlines (asset_type liquidity_pool_shares)
}

export interface HorizonAccount {
  id: string;
  account_id: string;
  sequence: string;
  subentry_count: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  balances: HorizonBalance[];
  flags: { auth_required: boolean; auth_revocable: boolean; auth_immutable: boolean; auth_clawback_enabled: boolean };
  data: Record<string, string>; // base64 values
}

export interface HorizonOffer {
  id: string;
  seller: string;
  selling: HorizonAsset;
  buying: HorizonAsset;
  amount: string; // of selling
  price: string; // buying per selling
}

export interface LedgerInfo {
  sequence: number;
  baseReserveStroops: bigint;
  baseFeeStroops: bigint;
  closedAt: string;
}

export async function getAccount(c: HorizonClient, id: string): Promise<HorizonAccount | null> {
  return c.getOrNull<HorizonAccount>(`/accounts/${id}`);
}

export async function getOffers(c: HorizonClient, id: string): Promise<HorizonOffer[]> {
  const r = await c.get<{ _embedded: { records: HorizonOffer[] } }>(`/accounts/${id}/offers`, { limit: "200" });
  return r._embedded.records;
}

export async function getLatestLedger(c: HorizonClient): Promise<LedgerInfo> {
  const r = await c.get<{
    _embedded: { records: Array<{ sequence: number; base_reserve_in_stroops: number; base_fee_in_stroops: number; closed_at: string }> };
  }>("/ledgers", { order: "desc", limit: "1" });
  const l = r._embedded.records[0]!;
  return {
    sequence: l.sequence,
    baseReserveStroops: BigInt(l.base_reserve_in_stroops),
    baseFeeStroops: BigInt(l.base_fee_in_stroops),
    closedAt: l.closed_at,
  };
}

/** The balance line for `asset`, ignoring pool-share lines. */
export function findBalance(acc: HorizonAccount, asset: AssetRef): HorizonBalance | undefined {
  return acc.balances.find(
    (b) => b.asset_type !== "liquidity_pool_shares" && assetEquals(fromHorizon(b), asset),
  );
}

/**
 * Minimum balance in stroops:
 * (2 + numSubEntries + numSponsoring − numSponsored) × baseReserve.
 * Source: developers.stellar.org sponsored-reserves guide.
 */
export function minimumBalance(acc: HorizonAccount, baseReserveStroops: bigint): bigint {
  const n = 2 + acc.subentry_count + (acc.num_sponsoring ?? 0) - (acc.num_sponsored ?? 0);
  return BigInt(n) * baseReserveStroops;
}

/** SEP-29: `config.memo_required` data entry set to "1" (base64 "MQ=="). */
export function memoRequired(acc: HorizonAccount): boolean {
  const v = acc.data?.["config.memo_required"];
  return v !== undefined && Buffer.from(v, "base64").toString() === "1";
}
