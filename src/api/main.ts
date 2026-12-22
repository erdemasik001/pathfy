/**
 * Server entry: store + Horizon clients + optional corridor refresher.
 *
 * Env:
 *   PORT (3000) · HOST (0.0.0.0) · PATHFY_DB (data/pathfy.sqlite)
 *   PATHFY_NETWORKS ("testnet,mainnet")
 *   CORRIDOR_REFRESH_MIN (0 = off). Mainnet, read-only; each round is about 185 requests.
 *   CORRIDOR_SEED_DIRS ("data/corridors-short,data/corridors"): rounds loaded at start-up
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { measureRound } from "../corridors/measure.js";
import { clientFor, type HorizonClient, type Network } from "../horizon/client.js";
import { fetchReceipt } from "../receipt/verify.js";
import { Store } from "../store/db.js";
import { buildApp } from "./server.js";

async function seedCorridors(store: Store, dirs: string[]): Promise<number> {
  let n = 0;
  for (const dir of dirs) {
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => /^round-\d+-.*\.json$/.test(f));
    } catch {
      continue;
    }
    for (const f of files) {
      store.saveCorridorRound(JSON.parse(await readFile(join(dir, f), "utf8")));
      n++;
    }
  }
  return n;
}

async function seedFixtures(store: Store, dirs: string[]): Promise<number> {
  let n = 0;
  for (const dir of dirs) {
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".quote.json") || (dir.endsWith("quotes") && f.endsWith(".json")));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        store.saveQuote(JSON.parse(await readFile(join(dir, f), "utf8")));
        n++;
      } catch {
        /* quotes from before the network field, or modified: skip */
      }
    }
  }
  return n;
}

/**
 * Receipts of the reference transactions in data/e2e. Each one is rebuilt from
 * the chain at start-up, so the explorer shows what Horizon says now; the file
 * copy is used only if the transaction cannot be read (offline, testnet reset).
 */
async function seedReceipts(store: Store, clients: Partial<Record<Network, HorizonClient>>, dir: string): Promise<{ live: number; cached: number }> {
  const n = { live: 0, cached: 0 };
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".receipt.json"));
  } catch {
    return n;
  }
  for (const f of files) {
    const saved = JSON.parse(await readFile(join(dir, f), "utf8"));
    const q = store.getQuote(saved.quoteId);
    if (!q) continue;
    const c = clients[q.network];
    const live = c ? await fetchReceipt(c, q, saved.txHash).catch(() => null) : null;
    // A receipt already read from the chain on an earlier start is better than the file copy.
    if (live || !store.getReceipt(saved.txHash)) store.saveReceipt(live ?? saved, q.network);
    n[live ? "live" : "cached"]++;
  }
  return n;
}

/** Reference data shipped with the repository. With no clients, receipts come from their files. */
export async function seed(store: Store, clients: Partial<Record<Network, HorizonClient>>) {
  const rounds = await seedCorridors(store, (process.env.CORRIDOR_SEED_DIRS ?? "data/corridors-short,data/corridors").split(","));
  const quotes = await seedFixtures(store, ["data/e2e", "data/quotes"]);
  const receipts = await seedReceipts(store, clients, "data/e2e");
  return { rounds, quotes, receipts };
}

export async function main(): Promise<void> {
  const store = new Store(process.env.PATHFY_DB ?? "data/pathfy.sqlite");
  const networks = (process.env.PATHFY_NETWORKS ?? "testnet,mainnet").split(",").map((s) => s.trim()) as Network[];
  const clients: Partial<Record<Network, HorizonClient>> = {};
  for (const n of networks) clients[n] = clientFor(n);

  const { rounds, quotes, receipts } = await seed(store, clients);

  const { app } = buildApp({ store, clients, logger: true });
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: process.env.HOST ?? "0.0.0.0" });
  app.log.info(`seeded ${rounds} corridor rounds, ${quotes} quotes, ${receipts.live} receipts read from the chain (${receipts.cached} from cache); networks ${networks.join(", ")}`);

  const every = Number(process.env.CORRIDOR_REFRESH_MIN ?? 0);
  if (every > 0 && clients.mainnet) {
    let next = store.corridorRounds(1).at(-1)?.round + 1 || 1;
    const tick = async () => {
      try {
        const r = await measureRound(next++, { client: clients.mainnet, quiet: true });
        store.saveCorridorRound(r);
        app.log.info(`corridor round ${r.round} stored (ledger ${r.ledger})`);
      } catch (e) {
        app.log.error(e, "corridor refresh failed");
      }
    };
    setInterval(tick, every * 60_000).unref();
  }

  const stop = async () => {
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
