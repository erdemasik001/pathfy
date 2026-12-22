/**
 * Horizon-shaped fixtures. Account ids are real-format (valid StrKey) but
 * arbitrary; nothing here touches the network.
 */
import { credit, type AssetRef } from "../../src/assets.js";
import type { HorizonAccount, HorizonBalance, HorizonOffer, LedgerInfo } from "../../src/horizon/accounts.js";
import type { PathRecord } from "../../src/horizon/paths.js";
import type { LedgerSnapshot } from "../../src/preflight/types.js";

export const SRC = "GCDNJUBQSX7AJWLJACMJ7I4BC3Z47BQUTMHEICZLE6MU4KQBRYG5JY6B";
export const DST = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
export const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
export const ISSUER2 = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
export const GHOST = "GAGGWBSH2H3GI5ZOWCUXSXISOIKVGA33WYMHH22S7S2EGNCSRTMTST6T";

export const XLM: AssetRef = { type: "native" };
export const USDC = credit("USDC", ISSUER);
export const EURC = credit("EURC", ISSUER2);

export interface LineSpec {
  asset: AssetRef;
  balance: string;
  limit?: string;
  buying?: string;
  selling?: string;
  authorized?: boolean;
  maintain?: boolean;
}

export function line(l: LineSpec): HorizonBalance {
  if (l.asset.type === "native")
    return {
      asset_type: "native",
      balance: l.balance,
      buying_liabilities: l.buying ?? "0.0000000",
      selling_liabilities: l.selling ?? "0.0000000",
    };
  return {
    asset_type: l.asset.type,
    asset_code: l.asset.code,
    asset_issuer: l.asset.issuer,
    balance: l.balance,
    limit: l.limit ?? "922337203685.4775807",
    buying_liabilities: l.buying ?? "0.0000000",
    selling_liabilities: l.selling ?? "0.0000000",
    is_authorized: l.authorized ?? true,
    is_authorized_to_maintain_liabilities: l.maintain ?? l.authorized ?? true,
  };
}

export function account(o: {
  id: string;
  xlm?: string;
  xlmSelling?: string;
  subentries?: number;
  sponsoring?: number;
  sponsored?: number;
  lines?: LineSpec[];
  data?: Record<string, string>;
  authRequired?: boolean;
}): HorizonAccount {
  return {
    id: o.id,
    account_id: o.id,
    sequence: "1",
    subentry_count: o.subentries ?? (o.lines?.length ?? 0),
    num_sponsoring: o.sponsoring ?? 0,
    num_sponsored: o.sponsored ?? 0,
    balances: [...(o.lines ?? []).map(line), line({ asset: XLM, balance: o.xlm ?? "10000.0000000", selling: o.xlmSelling })],
    flags: { auth_required: o.authRequired ?? false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false },
    data: o.data ?? {},
  };
}

export function offer(id: string, selling: AssetRef, buying: AssetRef, amount: string, price: string): HorizonOffer {
  const h = (a: AssetRef) =>
    a.type === "native" ? { asset_type: "native" } : { asset_type: a.type, asset_code: a.code, asset_issuer: a.issuer };
  return { id, seller: SRC, selling: h(selling), buying: h(buying), amount, price };
}

export function path(src: AssetRef, srcAmount: string, dst: AssetRef, dstAmount: string, via: AssetRef[] = []): PathRecord {
  return { sourceAsset: src, sourceAmount: srcAmount, destAsset: dst, destAmount: dstAmount, path: via };
}

export const LEDGER: LedgerInfo = {
  sequence: 1_000_000,
  baseReserveStroops: 5_000_000n,
  baseFeeStroops: 100n,
  closedAt: "2026-12-21T00:00:00Z",
};

/** A snapshot in which an XLM → 100 USDC strict-receive payment settles. */
export function happySnapshot(over: Partial<LedgerSnapshot> = {}): LedgerSnapshot {
  return {
    ledger: LEDGER,
    sourceAccount: account({ id: SRC, xlm: "10000.0000000" }),
    destAccount: account({ id: DST, lines: [{ asset: USDC, balance: "0.0000000", limit: "1000000.0000000" }] }),
    issuers: { [ISSUER]: true },
    issuerAuthRequired: { [ISSUER]: false },
    paths: [path(XLM, "900.0000000", USDC, "100.0000000")],
    sourceOffers: [],
    hopBooks: [],
    ...over,
  };
}
