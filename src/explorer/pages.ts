/**
 * Server-rendered explorer pages. No client framework, no JS required.
 */
import { assetName, type AssetRef } from "../assets.js";
import type { CorridorRow } from "../corridors/report.js";
import type { PreflightCheck } from "../preflight/types.js";
import type { Quote } from "../quote/types.js";
import type { StoredReceipt } from "../store/db.js";
import type { Receipt } from "../receipt/verify.js";
import type { WatchResult } from "../quote/watch.js";

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = `
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--card:#fff;--ok:#15803d;--okbg:#dcfce7;--warn:#a16207;--warnbg:#fef9c3;--bad:#b91c1c;--badbg:#fee2e2;--skip:#57534e;--skipbg:#f5f5f4;--accent:#4338ca}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{border-bottom:1px solid var(--line);background:var(--card)}
.bar{max-width:1120px;margin:0 auto;padding:14px 24px;display:flex;gap:24px;align-items:center}
.brand{font-weight:700;font-size:18px;color:var(--fg)}.brand span{color:var(--muted);font-weight:400;font-size:14px;margin-left:8px}
form.search{margin-left:auto;display:flex;gap:8px}form.search input{width:420px;max-width:50vw;padding:7px 10px;border:1px solid var(--line);border-radius:6px;font:13px ui-monospace,monospace}
form.search button{padding:7px 14px;border:0;border-radius:6px;background:var(--fg);color:#fff;cursor:pointer}
main{max-width:1120px;margin:0 auto;padding:28px 24px 64px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 10px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.sub{color:var(--muted);margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.kv dt{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em}.kv dd{margin:2px 0 12px;font-variant-numeric:tabular-nums}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.04em;background:#f5f5f4}
tr:last-child td{border-bottom:0}td.num{text-align:right;font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;word-break:break-all}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.PASS,.WILL_SETTLE,.DEEP,.yes{background:var(--okbg);color:var(--ok)}.WARN,.AT_RISK,.ADEQUATE{background:var(--warnbg);color:var(--warn)}
.FAIL,.WILL_FAIL,.THIN,.no,.NO_PATH{background:var(--badbg);color:var(--bad)}.SKIPPED{background:var(--skipbg);color:var(--skip)}
.big{font-size:15px;padding:4px 12px}
.remedy{color:var(--muted);font-size:13px;margin-top:4px}
.chain{font-size:17px;font-weight:600}.arrow{color:var(--muted);margin:0 5px;font-weight:400}
.split{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:800px){.split{grid-template-columns:1fr}}
.proof{border-left:4px solid var(--ok)}.proof.badproof{border-left-color:var(--bad)}
.heat td.cell{text-align:center}.heat td.cell .pill{min-width:92px}
details{margin-top:12px}summary{cursor:pointer;color:var(--muted)}pre{background:#1c1917;color:#e7e5e4;padding:14px;border-radius:8px;overflow:auto;font-size:12px}
.empty{color:var(--muted);font-style:italic}
footer{color:var(--muted);font-size:12px;text-align:center;padding:24px}
`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Pathfy</title><style>${CSS}</style></head><body>
<header><div class="bar"><a class="brand" href="/">Pathfy<span>settlement proofs for Stellar path payments</span></a>
<form class="search" action="/search"><input name="q" placeholder="transaction hash, quote hash or q_… id" aria-label="search"><button>Look up</button></form></div></header>
<main>${body}</main><footer>Pathfy · classic Stellar rails, no contracts · quotes are bound to transactions with MEMO_HASH</footer></body></html>`;
}

const pill = (s: string, extra = "") => `<span class="pill ${esc(s)} ${extra}">${esc(s.replace(/_/g, " "))}</span>`;

const chain = (src: AssetRef, path: Array<{ asset: AssetRef }>, dst: AssetRef) =>
  [src, ...path.map((h) => h.asset), dst].map((a) => esc(assetName(a))).join(`<span class="arrow">→</span>`);

function explorerTx(network: string, hash: string): string {
  const net = network === "mainnet" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${net}/tx/${hash}`;
}

export function errorPage(status: number, message: string): string {
  return layout(`Error ${status}`, `<h1>${status}</h1><p class="sub">${esc(message)}</p><p><a href="/">← back</a></p>`);
}

// ---------------- home ----------------

export function home(
  view: { rounds: Array<{ round: number; startedAt: string; ledger: number }>; corridors: CorridorRow[] },
  quotes: Quote[],
  receipts: StoredReceipt[],
): string {
  const sizes = [...new Set(view.corridors.map((r) => r.levelUsd))].sort((a, b) => a - b);
  const pairs = [...new Set(view.corridors.map((r) => r.pair))];
  const cell = (pair: string, size: number) => {
    const r = view.corridors.find((x) => x.pair === pair && x.levelUsd === size);
    if (!r) return `<td class="cell">—</td>`;
    const h = r.minHeadroom == null ? "" : r.minHeadroom >= 1000 ? "≥1000×" : `${r.minHeadroom.toFixed(2)}×`;
    return `<td class="cell">${pill(r.worstVerdict)}<div class="remedy">${esc(h)} · ${esc(r.hops.join("/"))} hop</div></td>`;
  };
  const heat = view.corridors.length
    ? `<table class="heat"><tr><th>Corridor (mainnet)</th>${sizes.map((s) => `<th style="text-align:center">USD ${s.toLocaleString("en-US")}</th>`).join("")}</tr>
${pairs.map((p) => `<tr><td><b>${esc(p.replace("->", " → "))}</b></td>${sizes.map((s) => cell(p, s)).join("")}</tr>`).join("\n")}</table>
<p class="remedy">Worst verdict across ${view.rounds.length} round(s) (ledgers ${esc(view.rounds.map((r) => r.ledger).join(", "))}). Headroom = depth within 2% of the best price on the thinnest hop ÷ amount needed. DEEP ≥ 5×, ADEQUATE ≥ 1.5×.</p>`
    : `<p class="empty">No corridor measurements loaded.</p>`;

  const rlist = receipts.length
    ? `<table><tr><th>Transaction</th><th>Result</th><th>Bound to its quote</th><th>Network</th></tr>${receipts
        .map(
          ({ receipt: r, network }) =>
            `<tr><td class="mono"><a href="/receipts/${esc(r.txHash)}">${esc(r.txHash.slice(0, 16))}…</a></td><td>${pill(r.successful ? "PASS" : "FAIL")} <span class="mono">${esc(r.resultCode.replace(/^PATH_PAYMENT_STRICT_(RECEIVE|SEND)_/, ""))}</span></td><td>${pill(r.memoMatches && r.txMatchesQuote ? "yes" : "no")} <span class="remedy">${r.binding === "QUOTE_RECORD" ? "record" : "MEMO_HASH"}</span></td><td>${esc(network)}</td></tr>`,
        )
        .join("")}</table>`
    : `<p class="empty">No receipts yet.</p>`;

  const qlist = quotes.length
    ? `<table><tr><th>Quote</th><th>Corridor</th><th>Amount</th><th>Verdict</th><th>Network</th></tr>${quotes
        .map(
          (q) =>
            `<tr><td class="mono"><a href="/quotes/${esc(q.id)}">${esc(q.id)}</a></td><td>${chain(q.source.asset, q.path, q.destination.asset)}</td><td class="num">${esc(q.destAmount ?? q.sendAmount)}</td><td>${pill(q.verdict)}</td><td>${esc(q.network)}</td></tr>`,
        )
        .join("")}</table>`
    : `<p class="empty">No quotes yet.</p>`;

  return layout(
    "Explorer",
    `<h1>Will this path payment settle?</h1>
<p class="sub">Pathfy checks all 13 path payment result codes against the ledger before a payment is sent, bounds it by measured depth, and binds the quote to the transaction with MEMO_HASH.</p>
<h2>Corridor depth map</h2>${heat}
<h2>Recent receipts</h2>${rlist}
<h2>Recent quotes</h2>${qlist}`,
  );
}

// ---------------- quote ----------------

function checksTable(checks: PreflightCheck[], mode: string): string {
  const prefix = mode === "strict_receive" ? "PATH_PAYMENT_STRICT_RECEIVE_" : "PATH_PAYMENT_STRICT_SEND_";
  return `<table><tr><th style="width:110px">Status</th><th style="width:230px">Check</th><th>Evidence read from the ledger</th></tr>
${checks
  .map(
    (c) => `<tr><td>${pill(c.status)}</td><td><b>${esc(c.id)}</b><div class="mono remedy">${esc(c.maps_to.startsWith("SEP") ? c.maps_to : prefix + c.maps_to)}</div></td>
<td>${esc(c.evidence)}${c.remedy && c.status !== "PASS" ? `<div class="remedy">→ ${esc(c.remedy)}</div>` : ""}</td></tr>`,
  )
  .join("\n")}</table>`;
}

function liveSection(w: WatchResult | null, q: Quote): string {
  if (!w) return "";
  const cls = w.status === "HOLDS" ? "PASS" : w.status === "AT_RISK" ? "WARN" : "FAIL";
  const receive = q.mode === "strict_receive";
  return `<h2>Live depth check · ${esc(w.secondsLeft)} s left</h2><div class="card"><p>${pill(cls)} <b>${esc(w.status.replace("_", " "))}</b> — ${esc(w.message)}</p>
<table><tr><th>Path</th><th class="num">Quoted</th><th class="num">Now (ledger ${esc(w.ledger)})</th><th class="num">${receive ? "sendMax" : "destMin"}</th><th class="num">Allowance used</th><th>Depth now</th></tr>${w.legs
    .map(
      (l) =>
        `<tr><td>${chain(q.source.asset, l.path, q.destination.asset)}</td><td class="num">${esc(l.quoted)}</td><td class="num">${esc(l.current ?? "—")}${l.priceSource === "book-walk" ? ' <span class="remedy">book walk</span>' : ""}</td><td class="num">${esc(l.bound)}</td><td class="num">${l.allowanceUsed === null ? "—" : `${Math.round(l.allowanceUsed * 100)}%`}</td><td>${pill(l.depthVerdict)} ${esc(l.headroomRatio)}×</td></tr>`,
    )
    .join("")}</table><p class="remedy">Re-priced against the current ledger each time this page loads, until the quote expires. API: <code>GET /quote/${esc(q.id)}/watch</code>.</p></div>`;
}

export function quotePage(q: Quote, receipts: Receipt[], live: WatchResult | null = null): string {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const receive = q.mode === "strict_receive";
  const passed = q.checks.filter((c) => c.status === "PASS").length;
  const alts =
    q.alternatives.length > 1
      ? `<h2>Paths measured</h2><table><tr><th></th><th>Path</th><th class="num">Source</th><th class="num">Destination</th><th class="num">Headroom</th><th>Depth</th></tr>${q.alternatives
          .map(
            (a) =>
              `<tr><td>${a.chosen ? "▶" : ""}</td><td>${chain(q.source.asset, a.path, q.destination.asset)}</td><td class="num">${esc(a.sourceAmount)}</td><td class="num">${esc(a.destAmount)}</td><td class="num">${esc(a.headroomRatio)}×</td><td>${pill(a.depthVerdict)}</td></tr>`,
          )
          .join("")}</table><p class="remedy">THIN paths are skipped; among the rest Pathfy picks the lowest committed ${receive ? "sendMax" : "destMin"} after each path's own slippage.</p>`
      : "";
  const legsHtml = q.legs?.length
    ? `<h2>Split into ${q.legs.length} path payments</h2><table><tr><th>Leg</th><th>Path</th><th class="num">Delivers</th><th class="num">Quoted cost</th><th class="num">sendMax</th><th>Depth</th></tr>${q.legs
        .map(
          (l, i) =>
            `<tr><td>${i + 1}</td><td>${chain(q.source.asset, l.path, q.destination.asset)}</td><td class="num">${esc(l.destAmount)}</td><td class="num">${esc(l.quotedSourceAmount)}</td><td class="num">${esc(l.sendMax)} <span class="remedy">+${esc(l.slippageBps)} bps</span></td><td>${pill(l.depth.verdict)} ${esc(l.depth.headroomRatio)}×</td></tr>`,
        )
        .join("")}</table><p class="remedy">The full amount through one path would have crossed the payer's own offer (OFFER_CROSS_SELF). Both legs are operations of one transaction, so the payment is still atomic.</p>`
    : "";
  const rlist = receipts.length
    ? `<h2>Settlements</h2><table><tr><th>Transaction</th><th>Result</th><th>Ledger</th></tr>${receipts
        .map((r) => `<tr><td class="mono"><a href="/receipts/${esc(r.txHash)}">${esc(r.txHash)}</a></td><td>${pill(r.successful ? "PASS" : "FAIL")} ${esc(r.resultCode)}</td><td>${esc(r.ledger)}</td></tr>`)
        .join("")}</table>`
    : "";

  return layout(
    `Quote ${q.id}`,
    `<h1>Quote <span class="mono">${esc(q.id)}</span> ${pill(q.verdict, "big")}</h1>
<p class="sub">${esc(q.network)} · ${esc(q.mode.replace("_", " "))} · quoted at ledger ${esc(q.quotedAtLedger)} · valid until ${esc(q.validUntil)}</p>
<div class="card"><div class="chain">${q.legs?.length ? q.legs.map((l) => chain(q.source.asset, l.path, q.destination.asset)).join('<span class="arrow"> + </span>') : chain(q.source.asset, q.path, q.destination.asset)}</div>
<div class="grid kv" style="margin-top:14px">
<dl><dt>${receive ? "Delivers exactly" : "Spends exactly"}</dt><dd><b>${esc(receive ? q.destAmount : q.sendAmount)} ${esc(receive ? dst : src)}</b></dd></dl>
<dl><dt>Quoted ${receive ? "cost" : "output"}</dt><dd>${esc(receive ? q.quotedSourceAmount ?? "—" : q.quotedDestAmount ?? "—")} ${esc(receive ? src : dst)}</dd></dl>
<dl><dt>${receive ? "sendMax" : "destMin"} (computed)</dt><dd>${esc(receive ? q.sendMax ?? "—" : q.destMin ?? "—")} ${esc(receive ? src : dst)} <span class="remedy">${receive ? "+" : "−"}${esc(q.slippageBps)} bps</span></dd></dl>
<dl><dt>Depth</dt><dd>${pill(q.depth.verdict)} ${esc(q.depth.headroomRatio)}× ${q.depth.thinnestHop >= 0 ? `on hop ${q.depth.thinnestHop + 1}` : ""}</dd></dl>
</div>
<dl class="kv"><dt>Canonical hash → MEMO_HASH</dt><dd class="mono">${esc(q.canonicalHash)}</dd>
<dt>From → to</dt><dd class="mono">${esc(q.source.account)} → ${esc(q.destination.account)}</dd></dl></div>
${liveSection(live, q)}
<h2>Pre-flight · ${passed}/${q.checks.length} passed</h2>${checksTable(q.checks, q.mode)}
${legsHtml}${alts}${rlist}
<h2>Verify this quote yourself</h2><div class="card"><p>The hash is SHA-256 over the quote JSON without <code>id</code> and <code>canonicalHash</code>, with keys sorted, no whitespace and every number written as a string. <code>pathfy receipt &lt;tx&gt; --quote quote.json</code> recomputes it and compares it with the transaction's MEMO_HASH.</p>
<details><summary>Quote JSON</summary><pre>${esc(JSON.stringify(q, null, 2))}</pre></details></div>`,
  );
}

// ---------------- receipt ----------------

export function receiptPage(r: Receipt, q: Quote, network: string): string {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const receive = q.mode === "strict_receive";
  const allGood = r.memoMatches && r.quoteHashValid && r.txMatchesQuote;
  const row = (label: string, quoted: string, actual: string) => `<tr><td>${esc(label)}</td><td class="num">${quoted}</td><td class="num">${actual}</td></tr>`;

  const sideBySide = `<table><tr><th>Field</th><th class="num">Quoted</th><th class="num">Settled on-chain</th></tr>
${row(`Source spent (${src})`, esc(receive ? `${q.quotedSourceAmount ?? "—"} · max ${q.sendMax}` : q.sendAmount), r.successful ? `<b>${esc(r.actualSourceAmount)}</b>` : "—")}
${row(`Destination received (${dst})`, esc(receive ? q.destAmount : `${q.quotedDestAmount ?? "—"} · min ${q.destMin}`), r.successful ? `<b>${esc(r.actualDestAmount)}</b>` : "—")}
${
    q.legs?.length
      ? q.legs
          .map((l, i) => {
            const a = r.legs?.[i];
            return row(
              `Leg ${i + 1}`,
              `${chain(q.source.asset, l.path, q.destination.asset)} · ${esc(l.destAmount)} for ≤ ${esc(l.sendMax)}`,
              a ? `${chain(q.source.asset, a.path, q.destination.asset)} · ${esc(a.delivered)} for ${esc(a.paid)} ${pill(a.withinBound ? "yes" : "no")}` : "—",
            );
          })
          .join("")
      : row("Path", chain(q.source.asset, q.path, q.destination.asset), r.successful ? chain(q.source.asset, r.actualPath, q.destination.asset) : "—")
  }
${row("Deviation", "", r.deviationBps == null ? "—" : `${esc(r.deviationBps)} bps`)}
${row("Within bound", "", r.successful ? pill(r.withinQuotedBounds ? "yes" : "no") : "—")}</table>`;

  const fills = r.fills.length
    ? `<h2>Fills</h2><table><tr><th>Venue</th><th>Id</th><th class="num">Paid</th><th class="num">Received</th></tr>${r.fills
        .map(
          (f) =>
            `<tr><td>${f.venue === "liquidity_pool" ? "Liquidity pool" : "Order book"}</td><td class="mono">${esc(f.id.length > 20 ? f.id.slice(0, 20) + "…" : f.id)}</td><td class="num">${esc(f.paid.amount)} ${esc(assetName(f.paid.asset))}</td><td class="num">${esc(f.received.amount)} ${esc(assetName(f.received.asset))}</td></tr>`,
        )
        .join("")}</table><p class="remedy">Read from the transaction result: each claim atom says whether an order book offer or a liquidity pool filled it.</p>`
    : "";

  const failure = r.successful
    ? ""
    : `<h2>What went wrong</h2><div class="card"><p><b>${esc(r.explanation.title)}</b> — ${esc(r.explanation.cause)}</p><p>→ ${esc(r.explanation.remedy)}</p>${
        r.explanation.preventedBy
          ? `<p class="remedy">Pre-flight check <b>${esc(r.explanation.preventedBy)}</b> reported <b>${esc(q.checks.find((c) => c.id === r.explanation.preventedBy)?.status ?? "—")}</b> in this quote before the payment was sent.</p>`
          : ""
      }</div>`;

  const memoHex = r.memoHashMatches ? q.canonicalHash : "(different)";
  return layout(
    `Receipt ${r.txHash.slice(0, 12)}`,
    `<h1>Receipt ${pill(r.successful ? "PASS" : "FAIL", "big")}</h1>
<p class="sub mono">${esc(r.txHash)} · ${esc(network)} ledger ${esc(r.ledger)} · ${esc(r.settledAt)} · <a href="${esc(explorerTx(network, r.txHash))}">stellar.expert ↗</a></p>
<p class="mono">${esc(r.resultCode)}</p>
<h2>Proof</h2>${
    r.binding === "QUOTE_RECORD"
      ? `<div class="card proof ${allGood ? "" : "badproof"}">
<p>The recipient needed its own memo (<b>MEMO_${esc(q.memo!.type.toUpperCase())} ${esc(q.memo!.value)}</b>), so the transaction cannot carry the quote hash. The tie to quote <a href="/quotes/${esc(q.id)}">${esc(q.id)}</a> is Pathfy's record: every field of the transaction must equal the quote.</p>
<p>${pill(r.memoMatches ? "yes" : "no")} memo is the one the quote prescribes &nbsp; ${pill(r.quoteHashValid ? "yes" : "no")} quote JSON hashes to its hash &nbsp; ${pill(r.txMatchesQuote ? "yes" : "no")} transaction fields equal the quote</p>
${r.mismatches.length ? `<p class="remedy">${esc(r.mismatches.join("; "))}</p>` : ""}</div>`
      : `<div class="card proof ${allGood ? "" : "badproof"}">
<div class="grid kv">
<dl><dt>Transaction MEMO_HASH</dt><dd class="mono">${esc(memoHex)}</dd></dl>
<dl><dt>Quote canonical hash</dt><dd class="mono"><a href="/quotes/${esc(q.id)}">${esc(q.canonicalHash)}</a></dd></dl></div>
<p>${pill(r.memoHashMatches ? "yes" : "no")} MEMO_HASH equals the quote hash &nbsp; ${pill(r.quoteHashValid ? "yes" : "no")} quote JSON hashes to its hash &nbsp; ${pill(r.txMatchesQuote ? "yes" : "no")} transaction fields equal the quote</p>
${r.mismatches.length ? `<p class="remedy">${esc(r.mismatches.join("; "))}</p>` : ""}
<p class="remedy">This payment was executed from quote <a href="/quotes/${esc(q.id)}">${esc(q.id)}</a>. The link is on-chain, in the memo, with no smart contract.</p></div>`
  }
<h2>Quoted vs settled</h2>${sideBySide}
${fills}${failure}
<details><summary>Receipt JSON</summary><pre>${esc(JSON.stringify(r, null, 2))}</pre></details>`,
  );
}
