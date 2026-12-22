/**
 * REST API + explorer.
 *
 *   POST /quote              from, to, destAsset, destAmount | sendAmount  (no sendMax: Pathfy computes it)
 *   GET  /quote/:id
 *   GET  /quote/:id/watch    does the bound still hold against the current ledger?
 *   POST /settle             quoteId + signed XDR
 *   GET  /receipt/:txHash    also resolves unknown hashes from the chain via their MEMO_HASH
 *   GET  /corridors          latest corridor measurement rounds, aggregated
 *   GET  /explain/:code
 *   GET  /health · /metrics
 *
 * Explorer (HTML): /  ·  POST /check (the form)  ·  /quotes/:id  ·  /receipts/:txHash  ·  /search?q=
 */
import Fastify, { type FastifyInstance } from "fastify";
import { AssetParseError, parseAsset } from "../assets.js";
import { aggregate } from "../corridors/report.js";
import type { HorizonClient, Network } from "../horizon/client.js";
import { MalformedRequestError, buildQuote } from "../quote/build.js";
import type { Quote } from "../quote/types.js";
import { explain } from "../receipt/explain.js";
import { watchQuote, type WatchResult } from "../quote/watch.js";
import { fetchReceipt, receiptFrom, type Receipt } from "../receipt/verify.js";
import { submitQuotedTx } from "../settle/submit.js";
import { SettleRefused } from "../settle/transaction.js";
import type { Store } from "../store/db.js";
import * as pages from "../explorer/pages.js";
import { loadAssets } from "../explorer/theme.js";
import { Metrics, gauge } from "./metrics.js";
import type { PreflightRequest } from "../preflight/types.js";

export interface AppDeps {
  store: Store;
  clients: Partial<Record<Network, HorizonClient>>;
  logger?: boolean;
  /** The store may not outlive the request (serverless): answer the form with the page, not a redirect. */
  ephemeral?: boolean;
}

const G = "^G[A-Z2-7]{55}$";
const AMOUNT = "^[0-9]+(\\.[0-9]{1,7})?$";
const FORBIDDEN = ["sendMax", "destMin", "path", "slippageBps"] as const;

const quoteBody = {
  type: "object",
  required: ["from", "to", "destAsset"],
  additionalProperties: true, // forbidden fields are rejected explicitly below with a clear message
  properties: {
    network: { type: "string", enum: ["testnet", "mainnet"] },
    from: { type: "string", pattern: G },
    to: { type: "string", pattern: G },
    sourceAsset: { type: "string" },
    destAsset: { type: "string" },
    destAmount: { type: "string", pattern: AMOUNT },
    sendAmount: { type: "string", pattern: AMOUNT },
    destMemo: {
      type: "object",
      required: ["type", "value"],
      additionalProperties: false,
      properties: { type: { type: "string", enum: ["id", "text"] }, value: { type: "string" } },
    },
  },
} as const;

/** What to tell someone using the form, by the field that failed validation. */
const FIELD_HELP: Record<string, string> = {
  network: "Choose mainnet or testnet.",
  from: "The sender must be a Stellar account: G followed by 55 letters and digits.",
  to: "The recipient must be a Stellar account: G followed by 55 letters and digits.",
  destAmount: "The amount must be a number with at most 7 decimals, such as 1000 or 12.5.",
  sendAmount: "The amount must be a number with at most 7 decimals, such as 1000 or 12.5.",
};

const settleBody = {
  type: "object",
  required: ["quoteId", "xdr"],
  additionalProperties: false,
  properties: { quoteId: { type: "string", pattern: "^q_[0-9a-f]{16}$" }, xdr: { type: "string", minLength: 1 } },
} as const;

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function buildApp(deps: AppDeps): { app: FastifyInstance; metrics: Metrics } {
  const { store, clients } = deps;
  const metrics = new Metrics();
  const app = Fastify({ logger: deps.logger ?? false, disableRequestLogging: true });

  const client = (n: Network) => {
    const c = clients[n];
    if (!c) throw new HttpError(400, `network ${n} is not configured`);
    return c;
  };

  const shell = (): pages.Shell => {
    const c = store.counts();
    return { receipts: Object.values(c.receiptsByResult).reduce((a, b) => a + b, 0), bound: c.receiptsMemoMatch };
  };

  app.addHook("onResponse", async (req, reply) => {
    metrics.http.inc({ route: req.routeOptions.url ?? "unmatched", method: req.method, status: String(reply.statusCode) });
  });

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; validation?: unknown; extra?: Record<string, unknown> };
    const status = e instanceof HttpError ? e.statusCode : e.validation ? 400 : (e.statusCode ?? 500);
    if (status >= 500) req.log.error(err);
    const body = { error: status >= 500 && !(e instanceof HttpError) ? "internal error" : e.message, ...(e instanceof HttpError ? e.extra : {}) };
    if (wantsHtml(req.headers.accept, req.url)) return reply.status(status).type("text/html").send(pages.errorPage(status, body.error, shell()));
    return reply.status(status).send(body);
  });

  // ---------------- API ----------------

  async function issueQuote(b: Record<string, string>): Promise<Quote> {
    const forbidden = FORBIDDEN.filter((k) => k in b);
    if (forbidden.length)
      throw new HttpError(400, `${forbidden.join(", ")} cannot be supplied: Pathfy derives the path and the bound from the ledger`, { forbidden });
    if ((b.destAmount === undefined) === (b.sendAmount === undefined))
      throw new HttpError(400, "give exactly one of destAmount (strict receive) or sendAmount (strict send)");
    let sourceAsset, destAsset;
    try {
      sourceAsset = parseAsset(b.sourceAsset ?? "native");
      destAsset = parseAsset(b.destAsset!);
    } catch (e) {
      if (e instanceof AssetParseError) throw new HttpError(400, e.message);
      throw e;
    }
    const network = (b.network ?? "testnet") as Network;
    const pfReq: PreflightRequest = {
      mode: b.destAmount !== undefined ? "strict_receive" : "strict_send",
      source: b.from!,
      sourceAsset,
      destination: b.to!,
      destAsset,
      destAmount: b.destAmount,
      sendAmount: b.sendAmount,
      ...(b.destMemo ? { destMemo: b.destMemo as unknown as PreflightRequest["destMemo"] } : {}),
    };
    let q: Quote;
    try {
      q = await buildQuote(client(network), pfReq);
    } catch (e) {
      if (e instanceof MalformedRequestError) throw new HttpError(400, `malformed: ${e.message}`, { check: e.check });
      throw e;
    }
    store.saveQuote(q);
    metrics.quotes.inc({ verdict: q.verdict });
    for (const c of q.checks) if (c.status === "FAIL") metrics.preflightFailures.inc({ code: c.maps_to });
    return q;
  }

  app.post("/quote", { schema: { body: quoteBody } }, async (req, reply) => reply.status(201).send(await issueQuote(req.body as Record<string, string>)));

  app.get("/quote/:id", async (req) => {
    const { id } = req.params as { id: string };
    const q = store.getQuote(id);
    if (!q) throw new HttpError(404, `quote ${id} not found`);
    return { ...q, receipts: store.receiptsForQuote(id).map((r) => r.txHash) };
  });

  app.get("/quote/:id/watch", async (req) => {
    const { id } = req.params as { id: string };
    const q = store.getQuote(id);
    if (!q) throw new HttpError(404, `quote ${id} not found`);
    const w = await watchQuote(client(q.network), q);
    metrics.watches.inc({ status: w.status });
    return w;
  });

  app.post("/settle", { schema: { body: settleBody } }, async (req) => {
    const { quoteId, xdr } = req.body as { quoteId: string; xdr: string };
    const q = store.getQuote(quoteId);
    if (!q) throw new HttpError(404, `quote ${quoteId} not found`);
    if (q.network === "mainnet") throw new HttpError(403, "mainnet is only read: Pathfy submits payments on testnet");
    const c = client(q.network);
    let out;
    try {
      out = await submitQuotedTx(c, xdr, q);
    } catch (e) {
      if (e instanceof SettleRefused) throw new HttpError(422, e.message);
      if (e instanceof Error && /XDR|envelope|base64/i.test(e.message)) throw new HttpError(400, `invalid transaction XDR: ${e.message}`);
      throw e;
    }
    metrics.settlements.inc({ status: out.status });
    let receipt: Receipt | null = null;
    if (out.status === "SUCCESS" || out.status === "FAILED") {
      receipt = await fetchReceipt(c, q, out.hash);
      if (receipt) {
        store.saveReceipt(receipt, q.network);
        metrics.receipts.inc({ memo_match: String(receipt.memoMatches) });
      }
    }
    const explanation = out.status === "REJECTED" || out.status === "EXPIRED" ? explain(out.resultCodes?.transaction ?? "tx_too_late") : undefined;
    return { submit: out, receipt, explanation };
  });

  app.get("/receipt/:txHash", async (req) => {
    const { txHash } = req.params as { txHash: string };
    const r = await resolveReceipt(txHash);
    return r;
  });

  async function resolveReceipt(txHash: string): Promise<{ receipt: Receipt; network: string }> {
    const hash = txHash.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(400, "a transaction hash is 64 hex characters");
    const stored = store.getReceipt(hash);
    if (stored) return stored;
    // Unknown here: find it on-chain, then find the quote through its MEMO_HASH.
    for (const [network, c] of Object.entries(clients) as Array<[Network, HorizonClient]>) {
      const rec = await c.getOrNull<{ memo_type: string; memo?: string } & Parameters<typeof receiptFrom>[1]>(`/transactions/${hash}`);
      if (!rec) continue;
      if ((rec.memo_type === "id" || rec.memo_type === "text") && rec.memo !== undefined) {
        // A recipient memo: the quote is found by its record (memo + accounts), then every field must match.
        const fromAcc = (rec as unknown as { source_account: string }).source_account;
        const match = store
          .quotesWithMemo(network, rec.memo_type, rec.memo, fromAcc)
          .map((q) => receiptFrom(q, rec))
          .find((r) => r.txMatchesQuote);
        if (!match) throw new HttpError(404, `transaction found on ${network} with MEMO_${rec.memo_type.toUpperCase()} ${rec.memo}, but no quote known to this server matches it`);
        store.saveReceipt(match, network);
        metrics.receipts.inc({ memo_match: String(match.memoMatches) });
        return { receipt: match, network };
      }
      if (rec.memo_type !== "hash" || !rec.memo)
        throw new HttpError(404, `transaction found on ${network} but it carries no MEMO_HASH, so it was not settled from a Pathfy quote`);
      const quoteHash = Buffer.from(rec.memo, "base64").toString("hex");
      const q = store.getQuoteByHash(quoteHash);
      if (!q) throw new HttpError(404, `transaction found on ${network} with MEMO_HASH ${quoteHash}, but no quote with that hash is known to this server`, { quoteHash });
      const receipt = receiptFrom(q, rec);
      store.saveReceipt(receipt, network);
      metrics.receipts.inc({ memo_match: String(receipt.memoMatches) });
      return { receipt, network };
    }
    throw new HttpError(404, `transaction ${hash} not found on ${Object.keys(clients).join(" or ")}`);
  }

  function corridorView() {
    const rounds = store.corridorRounds(3);
    return {
      rounds: rounds.map((r) => ({ round: r.round, startedAt: r.startedAt, ledger: r.ledger })),
      bandRatio: rounds.at(-1)?.bandRatio ?? null,
      corridors: rounds.length ? aggregate(rounds) : [],
    };
  }

  app.get("/corridors", async () => corridorView());

  app.get("/explain/:code", async (req) => explain((req.params as { code: string }).code));

  app.get("/health", async () => ({
    ok: true,
    networks: Object.keys(clients),
    quotes: Object.values(store.counts().quotesByVerdict).reduce((a, b) => a + b, 0),
  }));

  app.get("/metrics", async (_req, reply) => {
    const c = store.counts();
    const text = [
      metrics.http.render(),
      metrics.quotes.render(),
      metrics.preflightFailures.render(),
      metrics.settlements.render(),
      metrics.receipts.render(),
      gauge("pathfy_quotes_stored", "Quotes in the store, by verdict", Object.entries(c.quotesByVerdict).map(([v, n]) => [{ verdict: v }, n])),
      gauge("pathfy_receipts_stored", "Receipts in the store, by result code", Object.entries(c.receiptsByResult).map(([v, n]) => [{ result: v }, n])),
      gauge("pathfy_receipts_memo_match", "Stored receipts whose memo is the one the quote prescribes (MEMO_HASH, or the recipient memo)", [[{}, c.receiptsMemoMatch]]),
      gauge("pathfy_receipts_within_bounds", "Stored receipts settled within the quoted bound", [[{}, c.receiptsWithinBounds]]),
      gauge("pathfy_corridor_rounds_stored", "Corridor measurement rounds in the store", [[{}, c.corridorRounds]]),
      gauge(
        "pathfy_horizon_requests",
        "Horizon requests made by this process, by network",
        (Object.entries(clients) as Array<[string, HorizonClient]>).map(([n, cl]) => [{ network: n }, cl.requestCount]),
      ),
    ].join("\n\n");
    return reply.type("text/plain; version=0.0.4").send(text + "\n");
  });

  // ---------------- Explorer ----------------

  const assets = loadAssets();
  app.get("/assets/:dir/:file", async (req, reply) => {
    const { dir, file } = req.params as { dir: string; file: string };
    const a = assets.get(`${dir}/${file}`);
    if (!a) throw new HttpError(404, "no such file");
    return reply.header("cache-control", "public, max-age=3600").type(a.type).send(a.body);
  });

  const homePage = (form: { values?: pages.FormValues; error?: string } = {}) => {
    const receipts = store.listReceipts(50).map((r) => ({ ...r, quote: store.getQuote(r.receipt.quoteId) }));
    const networks = (["mainnet", "testnet"] as Network[]).filter((n) => clients[n]);
    return pages.home(corridorView(), store.listQuotes(10), receipts, shell(), { networks, ...form });
  };

  app.get("/", async (_req, reply) => reply.type("text/html").send(homePage()));

  // The explorer's form: same rules as POST /quote, answered with a page. It takes no key and signs nothing.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
  app.get("/check", async (_req, reply) => reply.redirect("/", 302));
  app.post("/check", async (req, reply) => {
    const f = (req.body ?? {}) as pages.FormValues;
    const t = (k: keyof pages.FormValues) => String(f[k] ?? "").trim();
    const body: Record<string, string> = {
      network: t("network"),
      from: t("from"),
      to: t("to"),
      sourceAsset: t("sourceAsset") || "native",
      destAsset: t("destAsset"),
      [t("mode") === "send" ? "sendAmount" : "destAmount"]: t("amount").replace(/,/g, ""),
    };
    const refuse = (error: string) => reply.status(400).type("text/html").send(homePage({ values: f, error }));
    const validate = req.compileValidationSchema(quoteBody);
    if (!validate(body)) return refuse(FIELD_HELP[validate.errors?.[0]?.instancePath?.slice(1) ?? ""] ?? "Fill in every field.");
    try {
      const q = await issueQuote(body);
      return deps.ephemeral ? reply.type("text/html").send(await quoteHtml(q)) : reply.redirect(`/quotes/${q.id}`, 303);
    } catch (e) {
      if (e instanceof HttpError && e.statusCode === 400) return refuse(e.message);
      throw e;
    }
  });

  app.get("/quotes/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = store.getQuote(id);
    if (!q) throw new HttpError(404, `quote ${id} not found${deps.ephemeral ? ". This demo site keeps new quotes only for a short time" : ""}`);
    return reply.type("text/html").send(await quoteHtml(q));
  });

  async function quoteHtml(q: Quote): Promise<string> {
    // While the quote can still be signed, show whether its bound holds right now.
    let live: WatchResult | null = null;
    if (Date.parse(q.validUntil) > Date.now()) live = await watchQuote(client(q.network), q).catch(() => null);
    return pages.quotePage(q, store.receiptsForQuote(q.id), live, shell());
  }

  app.get("/receipts/:txHash", async (req, reply) => {
    const { receipt, network } = await resolveReceipt((req.params as { txHash: string }).txHash);
    const q = store.getQuote(receipt.quoteId)!;
    return reply.type("text/html").send(pages.receiptPage(receipt, q, network, shell()));
  });

  app.get("/search", async (req, reply) => {
    const q = String((req.query as { q?: string }).q ?? "").trim();
    if (/^q_[0-9a-f]{16}$/.test(q)) return reply.redirect(`/quotes/${q}`);
    if (/^[0-9a-fA-F]{64}$/.test(q)) {
      const byHash = store.getQuoteByHash(q);
      if (byHash) return reply.redirect(`/quotes/${byHash.id}`);
      return reply.redirect(`/receipts/${q.toLowerCase()}`);
    }
    throw new HttpError(400, "paste a transaction hash, a quote hash, or a quote id (q_…)");
  });

  return { app, metrics };
}

function wantsHtml(accept: string | undefined, url: string): boolean {
  return /^\/(quotes|receipts|search|check)\b|^\/$/.test(url) || (!!accept && accept.includes("text/html") && !accept.includes("application/json"));
}
