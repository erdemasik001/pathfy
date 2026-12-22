/**
 * Submission with the semantics from the Stellar timeouts FAQ:
 * Horizon gives up after ~30 s (504) but Core keeps trying for a few ledgers,
 * so a timed-out transaction may still land. Therefore:
 *
 *   - never resubmit the same transaction after a timeout; poll its hash
 *   - it is definitively dead only once a ledger has closed after maxTime
 *   - submitting a hash that is already in the ledger returns that result
 *   - a transaction past maxTime is never posted
 *   - concurrent submissions of one hash in this process share one attempt
 */
import type { HorizonClient } from "../horizon/client.js";
import type { Quote } from "../quote/types.js";
import { maxTimeOf } from "../quote/build.js";
import { SettleRefused, parseTx, txHashHex, txMismatches } from "./transaction.js";

export type SubmitStatus = "SUCCESS" | "FAILED" | "REJECTED" | "EXPIRED";

export interface SubmitOutcome {
  status: SubmitStatus;
  /** SUCCESS: applied. FAILED: in a ledger, operation failed (fee charged). REJECTED: never entered a ledger. EXPIRED: maxTime passed without inclusion. */
  hash: string;
  ledger?: number;
  resultCodes?: { transaction: string; operations?: string[] };
  /** The hash was already in the ledger before this call. */
  duplicate: boolean;
  /** Result came from polling after a timeout. */
  polled: boolean;
  notes: string[];
}

export interface SubmitOptions {
  nowSec?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

interface TxRecord {
  hash: string;
  ledger: number;
  successful: boolean;
}

const inflight = new Map<string, Promise<SubmitOutcome>>();

export async function submitQuotedTx(c: HorizonClient, signedXdr: string, q: Quote, opts: SubmitOptions = {}): Promise<SubmitOutcome> {
  const tx = parseTx(signedXdr, q);
  const mismatch = txMismatches(tx, q);
  if (mismatch.length) throw new SettleRefused(`transaction does not match quote ${q.id}: ${mismatch.join("; ")}`);
  const hash = txHashHex(tx);

  const running = inflight.get(hash);
  if (running) return running;
  const p = submitOnce(c, signedXdr, hash, maxTimeOf(q), opts).finally(() => inflight.delete(hash));
  inflight.set(hash, p);
  return p;
}

async function submitOnce(c: HorizonClient, xdr: string, hash: string, maxTime: number, opts: SubmitOptions): Promise<SubmitOutcome> {
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 3_000;

  const existing = await c.getOrNull<TxRecord>(`/transactions/${hash}`);
  if (existing) return fromRecord(existing, { duplicate: true, polled: false, notes: ["already in the ledger; not resubmitted"] });

  let res: { status: number; body: any } | null = null;
  const notes: string[] = [];
  if (nowSec() > maxTime) {
    // Past maxTime Core rejects it (tx_too_late). Do not post; only confirm nothing landed.
    notes.push(`quote validity ended at ${maxTime}; not submitted`);
    const rec = await pollFor(c, hash, maxTime, nowSec, sleep, pollMs);
    if (rec) return fromRecord(rec, { duplicate: true, polled: true, notes });
    notes.push("the transaction can never be applied; build a new quote");
    return { status: "EXPIRED", hash, resultCodes: { transaction: "tx_too_late" }, duplicate: false, polled: true, notes };
  }
  try {
    res = await c.postForm("/transactions", { tx: xdr });
  } catch (e) {
    notes.push(`submission error: ${(e as Error).message}; polling instead of resubmitting`);
  }

  if (res && res.status === 200) {
    return { status: "SUCCESS", hash, ledger: res.body.ledger, duplicate: false, polled: false, notes };
  }
  if (res && res.status === 400 && res.body?.extras?.result_codes) {
    const codes = res.body.extras.result_codes as { transaction: string; operations?: string[] };
    if (codes.transaction === "tx_failed") {
      // Applied and failed: it is in a ledger. Read the ledger number from the record.
      const rec = await pollFor(c, hash, maxTime, nowSec, sleep, pollMs);
      return { status: "FAILED", hash, ledger: rec?.ledger, resultCodes: codes, duplicate: false, polled: false, notes };
    }
    return { status: "REJECTED", hash, resultCodes: codes, duplicate: false, polled: false, notes };
  }

  // 504, 503 (TRY_AGAIN_LATER), gateway errors, network errors: the tx may still land.
  if (res) notes.push(`Horizon answered ${res.status}; polling by hash, not resubmitting`);
  const rec = await pollFor(c, hash, maxTime, nowSec, sleep, pollMs);
  if (rec) return fromRecord(rec, { duplicate: false, polled: true, notes });
  notes.push(`no ledger closed after maxTime ${maxTime} contains the transaction: it can never be applied; build a new quote`);
  return { status: "EXPIRED", hash, duplicate: false, polled: true, notes };
}

function fromRecord(r: TxRecord, o: { duplicate: boolean; polled: boolean; notes: string[] }): SubmitOutcome {
  return {
    status: r.successful ? "SUCCESS" : "FAILED",
    hash: r.hash,
    ledger: r.ledger,
    resultCodes: r.successful ? undefined : { transaction: "tx_failed" },
    ...o,
  };
}

/**
 * Poll GET /transactions/{hash} until found, or until a ledger has closed
 * after maxTime (then the transaction is invalid forever).
 */
async function pollFor(
  c: HorizonClient,
  hash: string,
  maxTime: number,
  nowSec: () => number,
  sleep: (ms: number) => Promise<void>,
  pollMs: number,
): Promise<TxRecord | null> {
  for (;;) {
    const rec = await c.getOrNull<TxRecord>(`/transactions/${hash}`);
    if (rec) return rec;
    if (nowSec() > maxTime) {
      const l = await c.get<{ _embedded: { records: Array<{ closed_at: string }> } }>("/ledgers", { order: "desc", limit: "1" });
      const closed = Math.floor(Date.parse(l._embedded.records[0]!.closed_at) / 1000);
      if (closed > maxTime) {
        // One last look: the closing ledger might be the one that included it.
        return c.getOrNull<TxRecord>(`/transactions/${hash}`);
      }
    }
    await sleep(pollMs);
  }
}
