/**
 * Quote / receipt / corridor-round store on Node's built-in SQLite
 * (no native build step). Rows keep the full JSON; a few columns are
 * extracted for lookups and metrics.
 */
import { DatabaseSync } from "node:sqlite";
import { verifyQuoteHash } from "../quote/build.js";
import type { Quote } from "../quote/types.js";
import type { Receipt } from "../receipt/verify.js";

export interface StoredReceipt {
  receipt: Receipt;
  network: string;
}

export interface Counts {
  quotesByVerdict: Record<string, number>;
  receiptsByResult: Record<string, number>;
  receiptsMemoMatch: number;
  receiptsWithinBounds: number;
  corridorRounds: number;
}

/** Receipts written before recipient memos existed carry only memoHashMatches; their tie was always MEMO_HASH. */
function parseReceipt(json: string): Receipt {
  const r = JSON.parse(json) as Receipt;
  return { ...r, binding: r.binding ?? "MEMO_HASH", memoMatches: r.memoMatches ?? r.memoHashMatches };
}

export class Store {
  private db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS quotes (
        id TEXT PRIMARY KEY,
        hash TEXT UNIQUE NOT NULL,
        network TEXT NOT NULL,
        verdict TEXT NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipts (
        tx_hash TEXT PRIMARY KEY,
        quote_id TEXT NOT NULL REFERENCES quotes(id),
        network TEXT NOT NULL,
        successful INTEGER NOT NULL,
        result_code TEXT NOT NULL,
        memo_match INTEGER NOT NULL,
        within_bounds INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS corridor_rounds (
        started_at TEXT PRIMARY KEY,
        ledger INTEGER NOT NULL,
        json TEXT NOT NULL
      );
    `);
  }

  /** Stores a quote only if its hash verifies. Idempotent. */
  saveQuote(q: Quote): void {
    if (!verifyQuoteHash(q)) throw new Error(`refusing to store quote ${q.id}: hash does not verify`);
    this.db
      .prepare("INSERT OR IGNORE INTO quotes (id, hash, network, verdict, created_at, json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(q.id, q.canonicalHash, q.network, q.verdict, q.depth.measuredAt, JSON.stringify(q));
  }

  getQuote(id: string): Quote | null {
    const r = this.db.prepare("SELECT json FROM quotes WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Quote) : null;
  }

  getQuoteByHash(hash: string): Quote | null {
    const r = this.db.prepare("SELECT json FROM quotes WHERE hash = ?").get(hash.toLowerCase()) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Quote) : null;
  }

  /** Quotes that prescribe a recipient memo (QUOTE_RECORD binding), newest first. */
  quotesWithMemo(network: string, type: string, value: string, source: string): Quote[] {
    const rows = this.db
      .prepare(
        `SELECT json FROM quotes WHERE network = ? AND json_extract(json, '$.memo.type') = ? AND json_extract(json, '$.memo.value') = ?
         AND json_extract(json, '$.source.account') = ? ORDER BY created_at DESC LIMIT 50`,
      )
      .all(network, type, value, source) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json));
  }

  listQuotes(limit = 50): Quote[] {
    return (this.db.prepare("SELECT json FROM quotes ORDER BY created_at DESC LIMIT ?").all(limit) as Array<{ json: string }>).map((r) =>
      JSON.parse(r.json),
    );
  }

  saveReceipt(r: Receipt, network: string): void {
    this.db
      .prepare(
        `INSERT INTO receipts (tx_hash, quote_id, network, successful, result_code, memo_match, within_bounds, created_at, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tx_hash) DO UPDATE SET json = excluded.json`,
      )
      .run(r.txHash, r.quoteId, network, r.successful ? 1 : 0, r.resultCode, (r.memoMatches ?? r.memoHashMatches) ? 1 : 0, r.withinQuotedBounds ? 1 : 0, r.settledAt, JSON.stringify(r));
  }

  getReceipt(txHash: string): StoredReceipt | null {
    const r = this.db.prepare("SELECT json, network FROM receipts WHERE tx_hash = ?").get(txHash.toLowerCase()) as
      | { json: string; network: string }
      | undefined;
    return r ? { receipt: parseReceipt(r.json), network: r.network } : null;
  }

  listReceipts(limit = 50): StoredReceipt[] {
    return (this.db.prepare("SELECT json, network FROM receipts ORDER BY created_at DESC LIMIT ?").all(limit) as Array<{ json: string; network: string }>).map(
      (r) => ({ receipt: parseReceipt(r.json), network: r.network }),
    );
  }

  receiptsForQuote(quoteId: string): Receipt[] {
    return (this.db.prepare("SELECT json FROM receipts WHERE quote_id = ? ORDER BY created_at").all(quoteId) as Array<{ json: string }>).map((r) =>
      parseReceipt(r.json),
    );
  }

  saveCorridorRound(round: { startedAt: string; ledger: number }): void {
    this.db.prepare("INSERT OR IGNORE INTO corridor_rounds (started_at, ledger, json) VALUES (?, ?, ?)").run(round.startedAt, round.ledger, JSON.stringify(round));
  }

  /** Most recent rounds, oldest first. */
  corridorRounds(limit = 3): any[] {
    const rows = this.db.prepare("SELECT json FROM corridor_rounds ORDER BY started_at DESC LIMIT ?").all(limit) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json)).reverse();
  }

  counts(): Counts {
    const group = (sql: string) =>
      Object.fromEntries((this.db.prepare(sql).all() as Array<{ k: string; n: number }>).map((r) => [r.k, Number(r.n)]));
    const one = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    return {
      quotesByVerdict: group("SELECT verdict AS k, COUNT(*) AS n FROM quotes GROUP BY verdict"),
      receiptsByResult: group("SELECT result_code AS k, COUNT(*) AS n FROM receipts GROUP BY result_code"),
      receiptsMemoMatch: one("SELECT COUNT(*) AS n FROM receipts WHERE memo_match = 1"),
      receiptsWithinBounds: one("SELECT COUNT(*) AS n FROM receipts WHERE within_bounds = 1"),
      corridorRounds: one("SELECT COUNT(*) AS n FROM corridor_rounds"),
    };
  }

  close(): void {
    this.db.close();
  }
}
