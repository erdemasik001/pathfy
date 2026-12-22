/**
 * Phase 0 — mainnet corridor depth measurement. READ-ONLY.
 *
 * For every corridor in PAIRS and every payment size in LEVELS_USD:
 *   1. GET /paths/strict-receive for the destination amount
 *   2. pick the cheapest returned path
 *   3. walk the path from destination back to source, measuring each hop's
 *      order book + pool depth within a 2% price band
 *   4. record headroomRatio of the thinnest hop
 *
 * Usage: tsx src/corridors/measure.ts [--rounds 3] [--interval-min 30]
 * Output: $OUT_DIR/round-<n>-<iso>.json (default data/corridors)
 */
import { mkdir, writeFile } from "node:fs/promises";
import { HorizonClient } from "../horizon/client.js";
import {
  ASSETS,
  LEVELS_USD,
  PAIRS,
  assetName,
  assetParam,
  assetQuery,
  fromHorizon,
  type AssetRef,
} from "./assets.js";
import { classify, hopDepth, type BookLevel, type Pool } from "./depth.js";

const HORIZON = process.env.HORIZON_URL ?? "https://horizon.stellar.org";
const BAND = 0.02;
const OUT_DIR = process.env.OUT_DIR ?? "data/corridors";

let horizon = new HorizonClient({ baseUrl: HORIZON, network: "mainnet", requestsPerHour: 3600, burst: 20 });
let log: (line: string) => void = (l) => console.log(l);

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function get(path: string, params: Record<string, string> = {}): Promise<any> {
  return horizon.get(path, params);
}

const fmt = (n: number) => n.toFixed(7);

/** Units of `asset` per 1 USDC, via strict-send of 100 USDC. */
async function unitsPerUsd(asset: AssetRef): Promise<number | null> {
  if (assetParam(asset) === assetParam(ASSETS.USDC)) return 1;
  const r = await get("/paths/strict-send", {
    ...assetQuery("source", ASSETS.USDC),
    source_amount: "100",
    destination_assets: assetParam(asset),
  });
  const recs: any[] = r._embedded.records;
  if (!recs.length) return null;
  const best = Math.max(...recs.map((x) => Number(x.destination_amount)));
  return best / 100;
}

async function fetchHop(a: AssetRef, b: AssetRef) {
  // Offers selling B for A: base = B, counter = A, asks priced in A per B.
  const ob = await get("/order_book", {
    ...assetQuery("selling", b),
    ...assetQuery("buying", a),
    limit: "200",
  });
  const asks: BookLevel[] = ob.asks.map((x: any) => ({ price: Number(x.price), amount: Number(x.amount) }));

  const lp = await get("/liquidity_pools", {
    reserves: `${assetParam(a)},${assetParam(b)}`,
    limit: "10",
  });
  const pools: Pool[] = lp._embedded.records.map((p: any) => {
    const ra = p.reserves.find((x: any) => x.asset === assetParam(a));
    const rb = p.reserves.find((x: any) => x.asset === assetParam(b));
    return { reserveA: Number(ra?.amount ?? 0), reserveB: Number(rb?.amount ?? 0), feeBp: Number(p.fee_bp) };
  });
  return { asks, pools };
}

interface HopResult {
  from: string;
  to: string;
  need: number; // amount of `to` needed on this hop
  bestPrice: number | null;
  bookDepth: number;
  poolDepth: number;
  poolCount: number;
  headroomRatio: number;
}

interface Measurement {
  pair: string;
  levelUsd: number;
  destAmount: string;
  pathFound: boolean;
  recordsReturned: number;
  hops: number; // conversion edges = intermediates + 1
  path: string[];
  sourceAmount: string | null;
  walkedSourceEstimate: number | null; // sanity check vs sourceAmount
  thinnestHop: number; // -1 when no path
  headroomRatio: number | null;
  verdict: string | null;
  hopDetail: HopResult[];
  error?: string;
}

async function measureOne(src: AssetRef, dst: AssetRef, levelUsd: number, upu: number): Promise<Measurement> {
  const pair = `${assetName(src)}->${assetName(dst)}`;
  const destAmount = fmt(levelUsd * upu);
  const base: Measurement = {
    pair,
    levelUsd,
    destAmount,
    pathFound: false,
    recordsReturned: 0,
    hops: 0,
    path: [],
    sourceAmount: null,
    walkedSourceEstimate: null,
    thinnestHop: -1,
    headroomRatio: null,
    verdict: null,
    hopDetail: [],
  };

  let recs: any[];
  try {
    const r = await get("/paths/strict-receive", {
      source_assets: assetParam(src),
      ...assetQuery("destination", dst),
      destination_amount: destAmount,
    });
    recs = r._embedded.records;
  } catch (e) {
    return { ...base, error: String(e) };
  }
  base.recordsReturned = recs.length;
  if (!recs.length) return base;

  const best = recs.reduce((m, x) => (Number(x.source_amount) < Number(m.source_amount) ? x : m));
  const inter: AssetRef[] = best.path.map(fromHorizon);
  const chain: AssetRef[] = [src, ...inter, dst];

  // Walk backwards: the last hop must deliver destAmount of dst.
  let need = Number(destAmount);
  const hopDetail: HopResult[] = [];
  for (let i = chain.length - 2; i >= 0; i--) {
    const a = chain[i]!;
    const b = chain[i + 1]!;
    const { asks, pools } = await fetchHop(a, b);
    const d = hopDepth(asks, pools, BAND);
    hopDetail.unshift({
      from: assetName(a),
      to: assetName(b),
      need,
      bestPrice: d?.bestPrice ?? null,
      bookDepth: d?.bookDepth ?? 0,
      poolDepth: d?.poolDepth ?? 0,
      poolCount: pools.length,
      headroomRatio: d ? d.depth / need : 0,
    });
    need = d ? need * d.bestPrice : NaN;
  }

  let thinnestHop = 0;
  hopDetail.forEach((h, i) => {
    if (h.headroomRatio < hopDetail[thinnestHop]!.headroomRatio) thinnestHop = i;
  });
  const headroomRatio = hopDetail[thinnestHop]!.headroomRatio;

  return {
    ...base,
    pathFound: true,
    hops: chain.length - 1,
    path: chain.map(assetName),
    sourceAmount: best.source_amount,
    walkedSourceEstimate: Number.isFinite(need) ? need : null,
    thinnestHop,
    headroomRatio,
    verdict: classify(headroomRatio),
    hopDetail,
  };
}

export type CorridorRound = Awaited<ReturnType<typeof measureRound>>;

/** One measurement round over every corridor and size. Read-only. */
export async function measureRound(n: number, opts: { client?: HorizonClient; quiet?: boolean } = {}) {
  if (opts.client) horizon = opts.client;
  if (opts.quiet) log = () => {};
  const startedAt = new Date().toISOString();
  const root = await get("/");
  const ledger: number = root.history_latest_ledger;
  log(`round ${n} @ ${startedAt}, ledger ${ledger}`);

  const destAssets = [...new Set(PAIRS.map(([, d]) => d))];
  const upu: Record<string, number | null> = {};
  for (const d of destAssets) upu[d] = await unitsPerUsd(ASSETS[d]);

  const measurements: Measurement[] = [];
  for (const [s, d] of PAIRS) {
    const rate = upu[d];
    for (const lvl of LEVELS_USD) {
      if (rate == null) {
        measurements.push({
          pair: `${s}->${d}`, levelUsd: lvl, destAmount: "", pathFound: false, recordsReturned: 0, hops: 0,
          path: [], sourceAmount: null, walkedSourceEstimate: null, thinnestHop: -1, headroomRatio: null,
          verdict: null, hopDetail: [], error: "no USD price for destination asset",
        });
        continue;
      }
      const m = await measureOne(ASSETS[s], ASSETS[d], lvl, rate);
      measurements.push(m);
      log(
        `  ${m.pair.padEnd(12)} $${String(lvl).padEnd(6)} ` +
          (m.pathFound
            ? `hops=${m.hops} src=${m.sourceAmount} headroom=${m.headroomRatio!.toFixed(2)} ${m.verdict}`
            : `NO PATH${m.error ? ` (${m.error.slice(0, 80)})` : ""}`),
      );
    }
  }

  return { round: n, startedAt, finishedAt: new Date().toISOString(), ledger, horizon: horizon.baseUrl, bandRatio: BAND, unitsPerUsd: upu, measurements };
}

async function round(n: number) {
  const out = await measureRound(n);
  const startedAt = out.startedAt;
  await mkdir(OUT_DIR, { recursive: true });
  const file = `${OUT_DIR}/round-${n}-${startedAt.replace(/[:.]/g, "-")}.json`;
  await writeFile(file, JSON.stringify(out, null, 2));
  console.log(`  wrote ${file} (${horizon.requestCount} requests so far)`);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k: string, d: number) => {
    const i = args.indexOf(k);
    return i >= 0 ? Number(args[i + 1]) : d;
  };
  const rounds = opt("--rounds", 3);
  const intervalMin = opt("--interval-min", 30);
  const first = opt("--first-round", 1);

  for (let i = 0; i < rounds; i++) {
    const t0 = Date.now();
    await round(first + i);
    if (i < rounds - 1) {
      const wait = Math.max(0, intervalMin * 60_000 - (Date.now() - t0));
      console.log(`sleeping ${(wait / 60_000).toFixed(1)} min`);
      await sleep(wait);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
