/**
 * Mainnet assets used in the Phase 0 corridor measurement.
 *
 * Issuers were verified on 2026-12-21 against Horizon `/assets` (largest
 * authorized-account count for the code) and the stellar.expert 7-day volume
 * ranking. See docs/CORRIDORS.md for the selection rationale.
 */

import { credit, type AssetRef } from "../assets.js";

export { assetName, assetParam, assetQuery, fromHorizon, type AssetRef } from "../assets.js";

export const ASSETS = {
  XLM: { type: "native" } as AssetRef,
  USDC: credit("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"),
  EURC: credit("EURC", "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2"),
  AQUA: credit("AQUA", "GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA"),
  yXLM: credit("yXLM", "GARDNV3Q7YGT4AKSDF25LT32YSCCW4EV22Y2TV3I2PU2MMXJTEDL5T55"),
  VELO: credit("VELO", "GDM4RQUQQUVSKQA7S6EM7XBZP3FCGH4Q7CL6TABQ7B2BEJ5ERARM2M5M"),
  SHX: credit("SHX", "GDSTRSHXHGJ7ZIVRBXEYE5Q74XUVCUSEKEBR7UCHEUUEK72N7I7KJ6JH"),
  XRP: credit("XRP", "GBXRPL45NPHCVMFFAYZVUVFFVKSIZ362ZXFP7I2ETNQ3QKZMFLPRDTD5"),
  BTC: credit("BTC", "GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM"),
  PYUSD: credit("PYUSD", "GDQE7IXJ4HUHV6RQHIUPRJSEZE4DRS5WY577O2FY6YQ5LVWZ7JZTU2V5"),
  CETES: credit("CETES", "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC"),
} as const;

export type AssetName = keyof typeof ASSETS;

/** Corridors as [source, destination]: the payer holds source, the payee is invoiced in destination. */
export const PAIRS: Array<[AssetName, AssetName]> = [
  // Mandatory (spec Phase 0)
  ["XLM", "USDC"],
  ["USDC", "XLM"],
  ["USDC", "EURC"],
  ["EURC", "USDC"],
  ["XLM", "EURC"],
  ["EURC", "XLM"],
  // Highest 7-day volume assets on mainnet, paid into USDC
  ["AQUA", "USDC"],
  ["yXLM", "USDC"],
  ["VELO", "USDC"],
  ["SHX", "USDC"],
  ["XRP", "USDC"],
  ["BTC", "USDC"],
  // Stablecoin / FX corridors
  ["USDC", "PYUSD"],
  ["USDC", "CETES"],
];

/** Payment sizes in USD equivalent of the destination asset. */
export const LEVELS_USD = [10, 1_000, 10_000] as const;
