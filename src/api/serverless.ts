/**
 * Serverless entry (Vercel). Same app as main.ts with an in-memory store: an instance keeps what it is given only
 * while it lives, and another instance does not see it. So the form answers with the quote page itself instead of
 * redirecting to a link that may not resolve, and the reference receipts come from data/e2e to keep cold starts short.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { clientFor } from "../horizon/client.js";
import { Store } from "../store/db.js";
import { seed } from "./main.js";
import { buildApp } from "./server.js";

async function start() {
  const store = new Store(":memory:");
  await seed(store, {});
  const { app } = buildApp({ store, clients: { testnet: clientFor("testnet"), mainnet: clientFor("mainnet") }, ephemeral: true });
  await app.ready();
  return app;
}

let app: ReturnType<typeof start> | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  (await (app ??= start())).routing(req, res);
}
