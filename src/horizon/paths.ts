import { assetParam, assetQuery, fromHorizon, type AssetRef, type HorizonAsset } from "../assets.js";
import type { HorizonClient } from "./client.js";

interface RawPathRecord {
  source_asset_type: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount: string;
  destination_asset_type: string;
  destination_asset_code?: string;
  destination_asset_issuer?: string;
  destination_amount: string;
  path: HorizonAsset[];
}

export interface PathRecord {
  sourceAsset: AssetRef;
  sourceAmount: string;
  destAsset: AssetRef;
  destAmount: string;
  /** Intermediate assets only (XDR `Asset path<5>`). */
  path: AssetRef[];
}

function normalize(r: RawPathRecord): PathRecord {
  return {
    sourceAsset: fromHorizon({ asset_type: r.source_asset_type, asset_code: r.source_asset_code, asset_issuer: r.source_asset_issuer }),
    sourceAmount: r.source_amount,
    destAsset: fromHorizon({
      asset_type: r.destination_asset_type,
      asset_code: r.destination_asset_code,
      asset_issuer: r.destination_asset_issuer,
    }),
    destAmount: r.destination_amount,
    path: r.path.map(fromHorizon),
  };
}

/**
 * GET /paths/strict-receive with `source_assets` (exactly one of
 * source_account / source_assets is allowed).
 */
export async function strictReceivePaths(
  c: HorizonClient,
  sourceAsset: AssetRef,
  destAsset: AssetRef,
  destAmount: string,
): Promise<PathRecord[]> {
  const r = await c.get<{ _embedded: { records: RawPathRecord[] } }>("/paths/strict-receive", {
    source_assets: assetParam(sourceAsset),
    ...assetQuery("destination", destAsset),
    destination_amount: destAmount,
  });
  return r._embedded.records.map(normalize);
}

/**
 * GET /paths/strict-send with `destination_assets` (exactly one of
 * destination_account / destination_assets is allowed).
 */
export async function strictSendPaths(
  c: HorizonClient,
  sourceAsset: AssetRef,
  sendAmount: string,
  destAsset: AssetRef,
): Promise<PathRecord[]> {
  const r = await c.get<{ _embedded: { records: RawPathRecord[] } }>("/paths/strict-send", {
    ...assetQuery("source", sourceAsset),
    source_amount: sendAmount,
    destination_assets: assetParam(destAsset),
  });
  return r._embedded.records.map(normalize);
}
