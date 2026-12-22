/**
 * Server-rendered explorer pages. No client framework; everything works without JS.
 */
import { assetName, assetParam, type AssetRef } from "../assets.js";
import { ASSETS } from "../corridors/assets.js";
import type { CorridorRow } from "../corridors/report.js";
import type { PreflightCheck } from "../preflight/types.js";
import type { Quote } from "../quote/types.js";
import type { WatchResult } from "../quote/watch.js";
import type { Receipt } from "../receipt/verify.js";
import type { StoredReceipt } from "../store/db.js";
import { esc, icon, layout, type Shell } from "./theme.js";

export { esc, type Shell } from "./theme.js";

const pill = (s: string) => `<span class="pill ${esc(s)}">${esc(s.replace(/_/g, " "))}</span>`;

const chain = (src: AssetRef, path: Array<{ asset: AssetRef }>, dst: AssetRef) =>
  `<span class="chain">${[src, ...path.map((h) => h.asset), dst].map((a) => esc(assetName(a))).join("<i>→</i>")}</span>`;

const chainsOf = (q: Quote) =>
  q.legs?.length ? q.legs.map((l) => chain(q.source.asset, l.path, q.destination.asset)).join('<span class="muted plus">+</span>') : chain(q.source.asset, q.path, q.destination.asset);

/** "21 Dec 2026, 22:14 UTC" */
function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} UTC`;
}

/**
 * A table whose rows become labelled lists on a phone. A heading starting with ">" is a right-aligned number column.
 * Cells are trusted HTML: callers escape.
 */
function table(heads: string[], rows: string[][], cls = ""): string {
  const num = (h: string) => (h.startsWith(">") ? ' class="num"' : "");
  const text = (h: string) => esc(h.replace(/^>/, ""));
  return `<div class="scroll"><table class="stack ${cls}"><thead><tr>${heads.map((h) => `<th${num(h)}>${text(h)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => (c ? `<td${num(heads[i]!)}${text(heads[i]!) ? ` data-l="${text(heads[i]!)}"` : ""}><span>${c}</span></td>` : "<td></td>")).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

/** Result codes may only wrap between their words. */
const code = (s: string) => esc(s).replace(/_/g, "_<wbr>");

/** Drop trailing zeros and group thousands: "1000.5000000" → "1,000.5". */
function amt(s: string | number | null | undefined): string {
  if (s === null || s === undefined || s === "") return "—";
  const [i, f = ""] = String(s).split(".");
  const frac = f.replace(/0+$/, "");
  return i!.replace(/\B(?=(\d{3})+$)/g, ",") + (frac ? `.${frac}` : "");
}

const shortCode = (c: string) => c.replace(/^PATH_PAYMENT_STRICT_(RECEIVE|SEND)_/, "");
const shortHash = (h: string) => `${h.slice(0, 8)}…${h.slice(-6)}`;

function explorerTx(network: string, hash: string): string {
  return `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/tx/${hash}`;
}

export function errorPage(status: number, message: string, shell: Shell): string {
  const title = status === 404 ? "Not found" : status >= 500 ? "Something went wrong" : "That did not work";
  return layout(`Error ${status}`, `<div class="card"><h1>${title}</h1><p class="lead">${esc(message)}</p><p style="margin-top:20px"><a href="/">Back to the start</a></p></div>`, shell);
}

// ---------------- home ----------------

export type FormValues = Partial<Record<"network" | "from" | "to" | "sourceAsset" | "destAsset" | "amount" | "mode", string>>;

const USDC = assetParam(ASSETS.USDC);
const BTC = assetParam(ASSETS.BTC);
const USDC_HOLDER = "GA2226DVH7XAGTRL7LELZ35V5QEAJDVQZLZOEKEIMXBGHB3CB5FCYYPH";

/** One-click checks. The mainnet accounts are public issuers and a holder, and are only read. */
const EXAMPLES: Array<{ label: string; values: Required<FormValues> }> = [
  {
    label: "XLM to 1,000 USDC",
    values: { network: "mainnet", from: ASSETS.USDC.type === "native" ? "" : ASSETS.USDC.issuer, to: USDC_HOLDER, sourceAsset: "XLM", destAsset: USDC, amount: "1000", mode: "receive" },
  },
  {
    label: "BTC to 1,000 USDC, a thin market",
    values: { network: "mainnet", from: ASSETS.BTC.type === "native" ? "" : ASSETS.BTC.issuer, to: USDC_HOLDER, sourceAsset: BTC, destAsset: USDC, amount: "1000", mode: "receive" },
  },
  {
    label: "Recipient without a trustline",
    values: {
      network: "testnet",
      from: "GAXQNMQ3ZEAH5OIVNKDICVVNQLK5QEWXCCJOLZGSF5X3QIPZBBGWPULU",
      to: "GCMQUQ5SXR4HE5FCYZZQSGDCCBWISCAIRPOHVOXDRDZFDWLKQ5RTUDQ7",
      sourceAsset: "XLM",
      destAsset: "PFUSD:GATB3HROHIX762OY4CSQ5NZC27X2TPI2J67ARGV3NW4FE7M7UQK4LUJJ",
      amount: "100",
      mode: "receive",
    },
  },
];

function checkForm(v: FormValues, networks: string[], error?: string): string {
  const val = (k: keyof FormValues) => esc(v[k] ?? "");
  const network = v.network ?? networks[0];
  const radio = (name: string, value: string, label: string, on: boolean) =>
    `<label><input type="radio" name="${name}" value="${value}"${on ? " checked" : ""}><span>${label}</span></label>`;
  return `<div class="card" id="check"><h1>Will this path payment settle?</h1>
<p class="lead">Pathfy reads the ledger, runs a check for every way the payment can fail, and tells you before anything is sent. It never asks for a key.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/check" class="check">
<div class="field"><label for="from">Sender account</label><input class="acct" id="from" name="from" value="${val("from")}" placeholder="G…" required autocomplete="off" spellcheck="false"></div>
<div class="field"><label for="to">Recipient account</label><input class="acct" id="to" name="to" value="${val("to")}" placeholder="G…" required autocomplete="off" spellcheck="false"></div>
<div class="field"><label for="sourceAsset">Sender pays in</label><input id="sourceAsset" name="sourceAsset" value="${esc(v.sourceAsset ?? "XLM")}" list="assets" placeholder="XLM or CODE:ISSUER" autocomplete="off" spellcheck="false"></div>
<div class="field"><label for="destAsset">Recipient gets</label><input id="destAsset" name="destAsset" value="${val("destAsset")}" list="assets" placeholder="XLM or CODE:ISSUER" required autocomplete="off" spellcheck="false"></div>
<div class="field"><label for="amount">Amount</label><input id="amount" name="amount" value="${val("amount")}" inputmode="decimal" placeholder="1000" required autocomplete="off"></div>
<fieldset class="field"><legend>The amount is what</legend><div class="seg">${radio("mode", "receive", "the recipient gets", v.mode !== "send")}${radio("mode", "send", "the sender spends", v.mode === "send")}</div></fieldset>
<fieldset class="field"><legend>Network</legend><div class="seg">${networks.map((n) => radio("network", esc(n), n === "mainnet" ? "Mainnet" : "Testnet", n === network)).join("")}</div></fieldset>
<div class="go"><button class="btn">Check payment</button></div>
<datalist id="assets">${Object.entries(ASSETS)
    .map(([code, a]) => `<option value="${esc(a.type === "native" ? "XLM" : assetParam(a))}">${esc(code)}</option>`)
    .join("")}</datalist></form>
<div class="tries"><span class="muted small">Or try one:</span>${EXAMPLES.filter((e) => networks.includes(e.values.network))
    .map(
      (e) =>
        `<form method="post" action="/check">${Object.entries(e.values)
          .map(([k, x]) => `<input type="hidden" name="${k}" value="${esc(x)}">`)
          .join("")}<button class="try">${esc(e.label)}</button></form>`,
    )
    .join("")}</div></div>`;
}

/** Up to four receipts that each show something different. */
function proofCards(items: Array<StoredReceipt & { quote: Quote | null }>): string {
  type Item = (typeof items)[number] & { quote: Quote };
  const all = items.filter((i): i is Item => i.quote !== null);
  const warned = (i: Item) => !i.receipt.successful && i.quote.checks.find((c) => c.id === i.receipt.explanation.preventedBy)?.status === "FAIL";
  const kinds: Array<[string, Item | undefined]> = [
    ["Settled from its quote", all.find((i) => i.receipt.successful && !i.quote.legs && !i.quote.memo && i.quote.mode === "strict_receive")],
    ["Failure called in advance", all.find(warned)],
    ["Split around the payer's own offer", all.find((i) => i.receipt.successful && i.quote.legs)],
    ["Exchange deposit with its own memo", all.find((i) => i.receipt.successful && i.quote.memo)],
  ];
  const cards = kinds.filter((k): k is [string, Item] => !!k[1]);
  if (!cards.length) return "";
  return `<section class="sec"><h2>Proven on chain</h2><div class="proofs">${cards
    .map(([title, { receipt: r, quote: q }]) => {
      const dst = esc(assetName(q.destination.asset));
      return `<a href="/receipts/${esc(r.txHash)}"><h3>${esc(title)}</h3>
<div class="kv"><span>${r.successful ? "Delivered" : "Amount"}</span><span>${esc(amt(r.successful ? r.actualDestAmount : (q.destAmount ?? q.sendAmount)))} ${dst}</span></div>
<div class="kv"><span>Pathfy said</span><span>${pill(q.verdict)}</span></div>
<div class="kv"><span>Chain said</span><span class="${r.successful ? "up" : "down"}">${r.successful ? "Success" : esc(shortCode(r.resultCode).replace(/_/g, " "))}${icon(r.successful ? "arrow-up" : "arrow-down", 20)}</span></div></a>`;
    })
    .join("")}</div></section>`;
}

export function home(
  view: { rounds: Array<{ round: number; startedAt: string; ledger: number }>; corridors: CorridorRow[] },
  quotes: Quote[],
  receipts: Array<StoredReceipt & { quote: Quote | null }>,
  shell: Shell,
  form: { networks: string[]; values?: FormValues; error?: string },
): string {
  const sizes = [...new Set(view.corridors.map((r) => r.levelUsd))].sort((a, b) => a - b);
  const pairs = [...new Set(view.corridors.map((r) => r.pair))];
  const cell = (pair: string, size: number) => {
    const r = view.corridors.find((x) => x.pair === pair && x.levelUsd === size);
    if (!r) return `<td class="cell">—</td>`;
    const h = r.minHeadroom == null ? "" : r.minHeadroom >= 1000 ? "over 1,000×" : `${r.minHeadroom < 10 ? r.minHeadroom.toFixed(1) : Math.round(r.minHeadroom)}×`;
    return `<td class="cell">${pill(r.worstVerdict)}<div>${esc(h)}</div></td>`;
  };
  const heat = view.corridors.length
    ? `<div class="scroll"><table class="heat"><thead><tr><th>Corridor</th>${sizes.map((s) => `<th class="cell">$${s.toLocaleString("en-US")}</th>`).join("")}</tr></thead>
<tbody>${pairs.map((p) => `<tr><td><b>${esc(p.replace("->", " → "))}</b></td>${sizes.map((s) => cell(p, s)).join("")}</tr>`).join("\n")}</tbody></table></div>
<p class="note">The multiple is how much liquidity sits within 2% of the best price on the thinnest hop, compared with what the payment needs. DEEP is 5× or more, ADEQUATE 1.5× or more. Worst result of ${view.rounds.length} mainnet round${view.rounds.length === 1 ? "" : "s"}${view.rounds.length ? `, last measured ${esc(when(view.rounds.at(-1)!.startedAt))}` : ""}.</p>`
    : `<p class="muted">No corridor measurements loaded.</p>`;

  const rlist = receipts.length
    ? `<ul class="watch">${receipts
        .slice(0, 8)
        .map(
          ({ receipt: r, network }) =>
            `<li><a href="/receipts/${esc(r.txHash)}"><span class="dot ${r.successful ? "yes" : "no"}">${icon(r.successful ? "arrow-up" : "arrow-down", 22)}</span><span><b class="mono">${esc(shortHash(r.txHash))}</b><small>ledger ${esc(r.ledger)}</small></span><span class="r"><b class="${r.successful ? "up" : "down"}">${esc(r.successful ? "Success" : shortCode(r.resultCode).replace(/_/g, " "))}</b><small>${r.memoMatches && r.txMatchesQuote ? "matches its quote" : "does not match"}</small></span></a></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No receipts yet. Settle a quote and it shows up here.</p>`;

  const qlist = quotes.length
    ? `<table class="stack"><thead><tr><th>Quote</th><th>Path</th><th class="num">Amount</th><th>Verdict</th><th>Network</th></tr></thead><tbody>${quotes
        .map(
          (q) =>
            `<tr><td class="mono"><a href="/quotes/${esc(q.id)}">${esc(q.id)}</a></td><td>${chainsOf(q)}</td><td class="num">${esc(q.destAmount ? `${amt(q.destAmount)} ${assetName(q.destination.asset)}` : `${amt(q.sendAmount)} ${assetName(q.source.asset)}`)}</td><td>${pill(q.verdict)}</td><td>${esc(q.network)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted">No quotes yet.</p>`;

  return layout(
    "Check a payment",
    `${checkForm(form.values ?? {}, form.networks, form.error)}
${proofCards(receipts)}
<div class="two sec"><section class="card" id="corridors"><div class="head"><h2>Corridor depth map</h2></div>${heat}</section>
<section class="card" id="receipts"><h2>Recent receipts</h2>${rlist}</section></div>
<section class="card sec" id="quotes"><div class="head"><h2>Recent quotes</h2></div>${qlist}</section>`,
    shell,
    "check",
  );
}

// ---------------- quote ----------------

function checksTable(checks: PreflightCheck[], mode: string): string {
  const prefix = mode === "strict_receive" ? "PATH_PAYMENT_STRICT_RECEIVE_" : "PATH_PAYMENT_STRICT_SEND_";
  const rank: Record<string, number> = { FAIL: 0, WARN: 1, PASS: 2, SKIPPED: 3 };
  const sorted = [...checks].sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
  return `<table class="stack"><thead><tr><th>Status</th><th>Check</th><th>What the ledger says</th></tr></thead><tbody>
${sorted
  .map(
    (c) => `<tr><td>${pill(c.status)}</td><td><b>${code(c.id)}</b><div class="code">${code(c.maps_to.startsWith("SEP") ? c.maps_to : prefix + c.maps_to)}</div></td>
<td style="overflow-wrap:anywhere">${esc(c.evidence)}${c.remedy && c.status !== "PASS" ? `<div class="fixrow">${esc(c.remedy)}</div>` : ""}</td></tr>`,
  )
  .join("\n")}</tbody></table>`;
}

function liveSection(w: WatchResult | null, q: Quote): string {
  if (!w) return "";
  const cls = w.status === "HOLDS" ? "PASS" : w.status === "AT_RISK" ? "WARN" : "FAIL";
  const receive = q.mode === "strict_receive";
  return `<section class="card sec"><div class="head"><h2>Does it still hold?</h2><span class="muted">${esc(w.secondsLeft)} s left</span></div>
<p><span class="pill ${cls}">${esc(w.status.replace("_", " "))}</span> ${esc(w.message)}</p>
${table(
    ["Path", ">Quoted", ">Now", receive ? ">sendMax" : ">destMin", ">Allowance used", "Depth now"],
    w.legs.map((l) => [
      chain(q.source.asset, l.path, q.destination.asset),
      esc(amt(l.quoted)),
      esc(amt(l.current)) + (l.priceSource === "book-walk" ? ' <span class="muted small">book walk</span>' : ""),
      esc(amt(l.bound)),
      l.allowanceUsed === null ? "—" : `${Math.round(l.allowanceUsed * 100)}%`,
      `${pill(l.depthVerdict)} ${esc(l.headroomRatio)}×`,
    ]),
  )}<p class="note">Priced again at ledger ${esc(w.ledger)}. Reload the page to check again while the quote is open.</p></section>`;
}

/** The verdict in one sentence, with the check that decided it. */
function verdictHero(q: Quote): string {
  const decisive = q.checks.find((c) => c.status === (q.verdict === "WILL_FAIL" ? "FAIL" : "WARN"));
  const line =
    q.verdict === "WILL_SETTLE" ? "This payment will settle" : q.verdict === "AT_RISK" ? "This payment can settle, but not safely" : "This payment would fail";
  const passed = q.checks.filter((c) => c.status === "PASS").length;
  const body = decisive
    ? `${decisive.remedy ? `<p class="fix">${esc(decisive.remedy)}</p>` : ""}<p class="why">${esc(decisive.evidence)}</p>`
    : `<p>All ${passed} checks pass, as long as it is sent before the quote expires and the price stays inside the bound.</p>`;
  return `<div class="hero ${esc(q.verdict)}"><span class="state">${esc(q.verdict.replace(/_/g, " "))}</span><h1>${line}</h1>${body}</div>`;
}

export function quotePage(q: Quote, receipts: Receipt[], live: WatchResult | null, shell: Shell): string {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const receive = q.mode === "strict_receive";
  const passed = q.checks.filter((c) => c.status === "PASS").length;
  const expired = Date.parse(q.validUntil) <= Date.now();
  const alts =
    q.alternatives.length > 1
      ? `<section class="card sec"><div class="head"><h2>Paths measured</h2></div>${table(
          ["Path", `>Pays ${src}`, `>Delivers ${dst}`, ">Headroom", "Depth", ""],
          q.alternatives.map((a) => [
            chain(q.source.asset, a.path, q.destination.asset),
            esc(amt(a.sourceAmount)),
            esc(amt(a.destAmount)),
            `${esc(a.headroomRatio)}×`,
            pill(a.depthVerdict),
            a.chosen ? "<b>Chosen</b>" : "",
          ]),
        )}<p class="note">Pathfy skips THIN paths when it can. Among the rest it picks the ${receive ? "lowest sendMax" : "highest destMin"} after each path's own slippage.</p></section>`
      : "";
  const legsHtml = q.legs?.length
    ? `<section class="card sec"><div class="head"><h2>Split into ${q.legs.length} path payments</h2></div>${table(
        ["Leg", "Path", ">Delivers", ">Quoted cost", ">sendMax", "Depth"],
        q.legs.map((l, i) => [
          String(i + 1),
          chain(q.source.asset, l.path, q.destination.asset),
          esc(amt(l.destAmount)),
          esc(amt(l.quotedSourceAmount)),
          esc(amt(l.sendMax)),
          `${pill(l.depth.verdict)} ${esc(l.depth.headroomRatio)}×`,
        ]),
      )}<p class="note">One path for the full amount would have crossed the payer's own offer (OFFER_CROSS_SELF). Both legs are in one transaction, so either both settle or neither does.</p></section>`
    : "";
  const rlist = receipts.length
    ? `<section class="card sec"><h2>Payments made from this quote</h2><ul class="watch">${receipts
        .map(
          (r) =>
            `<li><a href="/receipts/${esc(r.txHash)}"><span class="dot ${r.successful ? "yes" : "no"}">${icon(r.successful ? "arrow-up" : "arrow-down", 22)}</span><span><b class="mono">${esc(shortHash(r.txHash))}</b><small>ledger ${esc(r.ledger)}</small></span><span class="r"><b class="${r.successful ? "up" : "down"}">${esc(r.successful ? "Success" : shortCode(r.resultCode).replace(/_/g, " "))}</b></span></a></li>`,
        )
        .join("")}</ul></section>`
    : "";

  return layout(
    `Quote ${q.id}`,
    `${verdictHero(q)}
<section class="card sec" style="margin-top:20px"><div class="head"><h2>${chainsOf(q)}</h2><span class="muted">${expired ? "Expired" : "Valid until"} ${esc(when(q.validUntil))}</span></div>
<dl class="facts">
<div><dt>${receive ? "Recipient gets exactly" : "Sender spends exactly"}</dt><dd>${esc(amt(receive ? q.destAmount : q.sendAmount))} ${esc(receive ? dst : src)}</dd></div>
<div><dt>${receive ? "Quoted cost" : "Quoted output"}</dt><dd>${esc(amt(receive ? q.quotedSourceAmount : q.quotedDestAmount))} ${esc(receive ? src : dst)}</dd></div>
<div><dt>${receive ? "Pays at most (sendMax)" : "Gets at least (destMin)"}</dt><dd>${esc(amt(receive ? q.sendMax : q.destMin))} ${esc(receive ? src : dst)} <small>${receive ? "+" : "−"}${esc(q.slippageBps / 100)}%</small></dd></div>
<div><dt>Depth</dt><dd>${pill(q.depth.verdict)} <small>${esc(q.depth.headroomRatio)}×${q.depth.thinnestHop >= 0 ? ` on hop ${q.depth.thinnestHop + 1}` : ""}</small></dd></div>
</dl>
<dl class="meta"><div><dt>Sender</dt><dd class="hash">${esc(q.source.account)}</dd></div><div><dt>Recipient</dt><dd class="hash">${esc(q.destination.account)}</dd></div>
${q.memo ? `<div><dt>Recipient's memo (MEMO_${esc(q.memo.type.toUpperCase())})</dt><dd class="hash">${esc(q.memo.value)}</dd></div>` : ""}
<div><dt>Quote hash${q.memo ? "" : ", carried by the transaction as MEMO_HASH"}</dt><dd class="hash">${esc(q.canonicalHash)}</dd></div>
<div><dt>Quote</dt><dd><span class="mono">${esc(q.id)}</span> <span class="muted">${esc(q.network)}, ledger ${esc(q.quotedAtLedger)}</span></dd></div></dl></section>
${liveSection(live, q)}${rlist}
<section class="card sec"><div class="head"><h2>Checks</h2><span class="muted">${passed} of ${q.checks.length} pass</span></div>${checksTable(q.checks, q.mode)}</section>
${legsHtml}${alts}
<section class="card sec"><h2>Verify the hash yourself</h2><p class="note">It is the SHA-256 of the quote JSON without <code>id</code> and <code>canonicalHash</code>, with sorted keys, no whitespace and every number written as a string.</p>
<details><summary>Quote JSON</summary><pre>${esc(JSON.stringify(q, null, 2))}</pre></details></section>`,
    shell,
    "quotes",
  );
}

// ---------------- receipt ----------------

export function receiptPage(r: Receipt, q: Quote, network: string, shell: Shell): string {
  const src = assetName(q.source.asset);
  const dst = assetName(q.destination.asset);
  const receive = q.mode === "strict_receive";
  const row = (label: string, quoted: string, actual: string) => [`<b>${esc(label)}</b>`, quoted, actual];
  const tick = (ok: boolean, label: string) => `<li>${pill(ok ? "yes" : "no")}${label}</li>`;

  const predicted = r.explanation.preventedBy ? q.checks.find((c) => c.id === r.explanation.preventedBy) : undefined;
  const hero = r.successful
    ? `<div class="hero ok"><span class="state">SUCCESS</span><h1>${esc(amt(r.actualDestAmount))} ${esc(dst)} delivered for ${esc(amt(r.actualSourceAmount))} ${esc(src)}</h1><p>${r.deviationBps === 0 ? "Exactly the quoted price" : r.deviationBps == null ? "Settled" : `${esc(Math.abs(r.deviationBps) / 100)}% ${r.deviationBps > 0 ? "worse" : "better"} than quoted`}${r.withinQuotedBounds ? ", inside the bound." : ", outside the quoted bound."}</p></div>`
    : `<div class="hero bad"><span class="state">${esc(shortCode(r.resultCode).replace(/_/g, " "))}</span><h1>${esc(r.explanation.title)}</h1><p>${esc(r.explanation.cause)}</p><p class="fix">${esc(r.explanation.remedy)}</p>${
        predicted ? `<p>${predicted.status === "FAIL" ? "Pathfy had already said so" : "Pathfy's check"} before the payment was sent: check <b>${esc(predicted.id)}</b> was ${esc(predicted.status)}.</p>` : ""
      }</div>`;

  const legs = q.legs?.length
    ? q.legs
        .map((l, i) => {
          const a = r.legs?.[i];
          return row(
            `Leg ${i + 1}`,
            `${chain(q.source.asset, l.path, q.destination.asset)}<br>${esc(amt(l.destAmount))} for up to ${esc(amt(l.sendMax))}`,
            a ? `${chain(q.source.asset, a.path, q.destination.asset)}<br>${esc(amt(a.delivered))} for ${esc(amt(a.paid))} ${pill(a.withinBound ? "yes" : "no")}` : "—",
          );
        })
    : [row("Path", chain(q.source.asset, q.path, q.destination.asset), r.successful ? chain(q.source.asset, r.actualPath, q.destination.asset) : "—")];

  const sideBySide = table(
    ["", ">Quoted", ">On chain"],
    [
      row(`Spent (${src})`, esc(receive ? `${amt(q.quotedSourceAmount)}, at most ${amt(q.sendMax)}` : amt(q.sendAmount)), r.successful ? `<b>${esc(amt(r.actualSourceAmount))}</b>` : "—"),
      row(`Received (${dst})`, esc(receive ? amt(q.destAmount) : `${amt(q.quotedDestAmount)}, at least ${amt(q.destMin)}`), r.successful ? `<b>${esc(amt(r.actualDestAmount))}</b>` : "—"),
      ...legs,
    ],
    "wrap",
  );

  const fills = r.fills.length
    ? `<section class="card sec"><div class="head"><h2>Where the liquidity came from</h2></div>${table(
        ["Venue", "Id", ">Paid", ">Received"],
        r.fills.map((f) => [
          f.venue === "liquidity_pool" ? "Liquidity pool" : "Order book",
          `<span class="mono">${esc(f.id.length > 20 ? shortHash(f.id) : f.id)}</span>`,
          `${esc(amt(f.paid.amount))} ${esc(assetName(f.paid.asset))}`,
          `${esc(amt(f.received.amount))} ${esc(assetName(f.received.asset))}`,
        ]),
      )}</section>`
    : "";

  const mism = r.mismatches.length ? `<p class="err">${esc(r.mismatches.join("; "))}</p>` : "";
  const link = `<a href="/quotes/${esc(q.id)}">Open the quote</a>`;
  const proof =
    r.binding === "QUOTE_RECORD"
      ? `<p class="muted">The recipient needed its own memo, so the transaction carries <b>MEMO_${esc(q.memo!.type.toUpperCase())} ${esc(q.memo!.value)}</b> instead of the quote hash. The tie is Pathfy's record: every field of the transaction must equal the quote.</p>
<ul class="ticks">${tick(r.memoMatches, "The memo is the one the quote prescribes")}${tick(r.quoteHashValid, "The quote JSON hashes to its hash")}${tick(r.txMatchesQuote, "The transaction fields equal the quote")}</ul>`
      : `<div class="same"><div><span>MEMO_HASH in the transaction</span><b class="hash">${r.memoHashMatches ? esc(q.canonicalHash) : "different from the quote hash"}</b></div><div><span>SHA-256 of the quote</span><b class="hash">${esc(q.canonicalHash)}</b></div></div>
<ul class="ticks">${tick(r.memoHashMatches, "MEMO_HASH equals the quote hash")}${tick(r.quoteHashValid, "The quote JSON hashes to its hash")}${tick(r.txMatchesQuote, "The transaction fields equal the quote")}</ul>`;

  return layout(
    `Receipt ${r.txHash.slice(0, 12)}`,
    `${hero}
<section class="card sec" style="margin-top:20px"><div class="head"><h2>Which quote did this payment execute?</h2>${link}</div>${proof}${mism}
<dl class="meta"><div><dt>Transaction</dt><dd class="hash">${esc(r.txHash)}</dd></div><div><dt>Recorded</dt><dd>${esc(when(r.settledAt))}, ${esc(network)} ledger ${esc(r.ledger)}. <a href="${esc(explorerTx(network, r.txHash))}">See it on stellar.expert</a></dd></div><div><dt>Result code</dt><dd class="hash">${code(r.resultCode)}</dd></div></dl></section>
<section class="card sec"><div class="head"><h2>Quoted and settled</h2></div>${sideBySide}</section>
${fills}
<section class="card sec"><details style="margin:0"><summary>Receipt JSON</summary><pre>${esc(JSON.stringify(r, null, 2))}</pre></details></section>`,
    shell,
    "receipts",
  );
}
