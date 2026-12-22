/**
 * Aggregate Phase 0 round files into a markdown summary.
 *
 * Usage: tsx src/corridors/report.ts > /tmp/report.md
 * Reads every data/corridors/round-*.json.
 */
import { readdir, readFile } from "node:fs/promises";

interface M {
  pair: string;
  levelUsd: number;
  destAmount: string;
  pathFound: boolean;
  hops: number;
  path: string[];
  sourceAmount: string | null;
  walkedSourceEstimate: number | null;
  headroomRatio: number | null;
  verdict: string | null;
  thinnestHop: number;
  hopDetail: Array<{ from: string; to: string; bookDepth: number; poolDepth: number; poolCount: number }>;
  error?: string;
}

const RANK: Record<string, number> = { DEEP: 2, ADEQUATE: 1, THIN: 0 };

export interface CorridorRow {
  pair: string;
  levelUsd: number;
  rounds: number;
  found: number;
  paths: string[];
  hops: number[];
  minHeadroom: number | null;
  medianHeadroom: number | null;
  worstVerdict: string;
  sourceDriftBps: number | null; // (max − min) / min of effective price (source per dest unit) across rounds
  walkErrorBps: number | null; // max |walked − horizon| / horizon
  poolShare: number | null; // pool depth / total depth on thinnest hop, last round
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function aggregate(rounds: Array<{ measurements: M[] }>): CorridorRow[] {
  const groups = new Map<string, M[]>();
  for (const r of rounds)
    for (const m of r.measurements) {
      const k = `${m.pair}|${m.levelUsd}`;
      groups.set(k, [...(groups.get(k) ?? []), m]);
    }

  const rows: CorridorRow[] = [];
  for (const ms of groups.values()) {
    const ok = ms.filter((m) => m.pathFound);
    const heads = ok.map((m) => m.headroomRatio!).filter((x) => x != null);
    const src = ok.map((m) => Number(m.sourceAmount) / Number(m.destAmount));
    const walk = ok
      .filter((m) => m.walkedSourceEstimate != null)
      .map((m) => (Math.abs(m.walkedSourceEstimate! - Number(m.sourceAmount)) / Number(m.sourceAmount)) * 10_000);
    const worst =
      ok.length < ms.length
        ? "NO_PATH"
        : ok.reduce((w, m) => (RANK[m.verdict!]! < RANK[w]! ? m.verdict! : w), "DEEP");
    const last = ok.at(-1);
    const th = last?.hopDetail[last.thinnestHop];
    rows.push({
      pair: ms[0]!.pair,
      levelUsd: ms[0]!.levelUsd,
      rounds: ms.length,
      found: ok.length,
      paths: [...new Set(ok.map((m) => m.path.join(" → ")))],
      hops: [...new Set(ok.map((m) => m.hops))],
      minHeadroom: heads.length ? Math.min(...heads) : null,
      medianHeadroom: heads.length ? median(heads) : null,
      worstVerdict: worst,
      sourceDriftBps: src.length > 1 ? ((Math.max(...src) - Math.min(...src)) / Math.min(...src)) * 10_000 : null,
      walkErrorBps: walk.length ? Math.max(...walk) : null,
      poolShare: th && th.bookDepth + th.poolDepth > 0 ? th.poolDepth / (th.bookDepth + th.poolDepth) : null,
    });
  }
  return rows;
}

const n = (x: number | null, d = 2) => (x == null ? "—" : x >= 1000 ? x.toExponential(1) : x.toFixed(d));

export function toMarkdown(rows: CorridorRow[]): string {
  const lines = [
    "| Corridor | Size (USD) | Path found | Hops | Path | Min headroom | Median headroom | Worst verdict | Price drift (bps) | Pool share, thinnest hop |",
    "| --- | ---: | :---: | :---: | --- | ---: | ---: | --- | ---: | ---: |",
  ];
  for (const r of rows)
    lines.push(
      `| ${r.pair} | ${r.levelUsd.toLocaleString("en-US")} | ${r.found}/${r.rounds} | ${r.hops.join(",") || "—"} | ${r.paths.join("<br>") || "—"} | ${n(r.minHeadroom)} | ${n(r.medianHeadroom)} | ${r.worstVerdict} | ${n(r.sourceDriftBps, 1)} | ${r.poolShare == null ? "—" : (r.poolShare * 100).toFixed(0) + "%"} |`,
    );
  return lines.join("\n");
}

async function main() {
  const dir = process.argv[2] ?? "data/corridors";
  const files = (await readdir(dir)).filter((f) => f.startsWith("round-") && f.endsWith(".json")).sort();
  const rounds = await Promise.all(files.map(async (f) => JSON.parse(await readFile(`${dir}/${f}`, "utf8"))));
  const rows = aggregate(rounds);
  console.log(`Rounds: ${files.join(", ")}\n`);
  console.log(toMarkdown(rows));
  const walk = rows.map((r) => r.walkErrorBps).filter((x): x is number => x != null);
  console.log(`\nwalk estimate error bps: max ${Math.max(...walk).toFixed(1)}, median ${median(walk).toFixed(1)}`);
  for (const v of ["DEEP", "ADEQUATE", "THIN"]) {
    const d = rows.filter((r) => r.worstVerdict === v && r.sourceDriftBps != null).map((r) => r.sourceDriftBps!);
    if (d.length) console.log(`${v}: n=${d.length} drift bps max ${Math.max(...d).toFixed(1)} median ${median(d).toFixed(1)}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
