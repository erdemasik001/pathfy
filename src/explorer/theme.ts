/**
 * Page shell and stylesheet of the explorer. Server-rendered; the only client JS moves the menu highlight.
 * Static files live in /public and are served from an in-memory whitelist.
 */
import { readFileSync, readdirSync } from "node:fs";

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const REPO = "https://github.com/erdemasik001/pathfy";

const PUBLIC = new URL("../../public/", import.meta.url);
const TYPES: Record<string, string> = { svg: "image/svg+xml", woff2: "font/woff2" };

/** Every servable file, keyed by "dir/name". Nothing outside this map can be requested. */
export function loadAssets(): Map<string, { type: string; body: Buffer }> {
  const out = new Map<string, { type: string; body: Buffer }>();
  for (const dir of ["icons", "fonts"])
    for (const name of readdirSync(new URL(`${dir}/`, PUBLIC))) {
      const type = TYPES[name.split(".").pop()!];
      if (type) out.set(`${dir}/${name}`, { type, body: readFileSync(new URL(`${dir}/${name}`, PUBLIC)) });
    }
  return out;
}

export const icon = (name: string, size = 24, cls = "") => `<img src="/assets/icons/${name}.svg" width="${size}" height="${size}" alt="" class="${cls}">`;

const CSS = `
@font-face{font-family:Manrope;src:url(/assets/fonts/manrope.woff2) format("woff2");font-weight:200 800;font-display:swap}
:root{--bg:#f5f7f9;--card:#fff;--ink:#030303;--dark:#1c1c1c;--muted:#6f6f6f;--line:#ebedee;--ok:#24783f;--okbg:#e6f4eb;--warn:#8a5a00;--warnbg:#fdf1d8;--bad:#b93130;--badbg:#fbe9e9;--mint:#6ab686;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;font:500 15px/1.55 Manrope,system-ui,sans-serif;background:var(--bg);color:var(--ink);display:grid;grid-template-columns:272px minmax(0,1fr);min-height:100vh}
a{color:inherit;text-underline-offset:3px}a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--dark);outline-offset:2px}
p{margin:0}b,strong{font-weight:700}code{font:12.5px var(--mono)}
.side{background:var(--card);border-right:1px solid var(--line);padding:32px 24px;display:flex;flex-direction:column;position:sticky;top:0;height:100vh;overflow:auto}
.brand{display:flex;align-items:center;gap:10px;font-size:21px;font-weight:700;text-decoration:none;padding:0 8px}
.total{background:var(--dark);color:#fff;border-radius:18px;padding:18px;margin:28px 0;display:block;text-decoration:none}
.total .n{font-size:28px;font-weight:700;line-height:1.2;margin-top:2px}.total .up{color:var(--mint);font-weight:700;font-size:14px;margin-top:6px;display:flex;align-items:center;gap:4px}
.side nav{display:flex;flex-direction:column;gap:4px}
.side nav a{display:flex;align-items:center;gap:12px;padding:11px 10px;border-radius:12px;font-weight:700;font-size:16px;text-decoration:none;border:1px solid transparent}
.side nav a:hover{background:var(--bg)}.side nav a[aria-current]{background:var(--bg);border-color:#d3d7d9}
.side nav.low{margin-top:auto;border-top:1px solid var(--line);padding-top:16px}
.top{background:var(--card);padding:20px 32px;display:flex;align-items:center;gap:20px;justify-content:space-between}
.search{display:flex;align-items:center;gap:10px;background:var(--bg);border-radius:12px;padding:0 6px 0 16px;flex:1;max-width:560px;height:46px;min-width:0}
.search input{border:0;background:none;font:600 14px Manrope,sans-serif;flex:1;min-width:0;height:100%;outline-offset:-2px}.search input::placeholder{color:#6f7374;opacity:1}
.btn{border:0;border-radius:100px;background:#000;color:#fff;font:700 14px Manrope,sans-serif;padding:11px 22px;cursor:pointer;white-space:nowrap}.btn:hover{background:#333}
.search .btn{padding:8px 16px;font-size:13px;border-radius:9px}
.nets{font-size:13px;color:var(--muted);white-space:nowrap}
main{padding:32px;max-width:1360px}
[id]{scroll-margin-top:24px}h1{font-size:28px;line-height:1.25;font-weight:700;margin:0;letter-spacing:-.01em}h2{font-size:21px;font-weight:800;margin:0;line-height:1.3}
.lead{color:var(--muted);max-width:68ch;margin-top:8px}.sec{margin-top:36px}.sec>h2,.head{margin-bottom:14px}.head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;flex-wrap:wrap}
.card{background:var(--card);border-radius:20px;padding:28px}
.muted{color:var(--muted)}.small{font-size:13px}.note{color:var(--muted);font-size:13px;margin-top:14px;max-width:85ch}
.mono{font-family:var(--mono);font-size:13px}.hash{font-family:var(--mono);font-size:13px;overflow-wrap:anywhere}
.pill{display:inline-block;padding:3px 11px;border-radius:100px;font-size:12px;font-weight:700;white-space:nowrap;word-spacing:.12em}
.PASS,.WILL_SETTLE,.DEEP,.yes{background:var(--okbg);color:var(--ok)}.WARN,.AT_RISK,.ADEQUATE{background:var(--warnbg);color:var(--warn)}
.FAIL,.WILL_FAIL,.THIN,.no,.NO_PATH{background:var(--badbg);color:var(--bad)}.SKIPPED{background:var(--bg);color:var(--muted)}
.chain{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 6px;font-weight:700}.plus{margin:0 6px}.chain i{color:var(--muted);font-style:normal;font-weight:500}
.scroll{overflow-x:auto;margin:0 -28px;padding:0 28px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:13px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th:first-child,td:first-child{padding-left:0}th:last-child,td:last-child{padding-right:0}tr:last-child td{border-bottom:0}
th{font-size:13px;color:var(--muted);font-weight:600;white-space:nowrap}.num{text-align:right;font-variant-numeric:tabular-nums}td.num{white-space:nowrap}.wrap td.num{white-space:normal}
.check{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px 20px;margin-top:22px}
.field label,.field legend{display:block;font-weight:700;font-size:14px;margin-bottom:7px;padding:0}.field{border:0;padding:0;margin:0;min-width:0}
.field input:not([type=radio]),.field select{width:100%;height:46px;border:1px solid #d9dcde;border-radius:12px;background:#fff;padding:0 14px;font:600 14px Manrope,sans-serif;color:var(--ink)}
.field input.acct{font:500 13px var(--mono)}.field input::placeholder{color:#767a7c;opacity:1}
.seg{display:flex;gap:8px;flex-wrap:wrap}.seg label{margin:0;position:relative;cursor:pointer}.seg input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
.seg span{display:block;border:1px solid #d9dcde;border-radius:100px;padding:11px 18px;font-size:14px}.seg input:checked+span{background:#000;border-color:#000;color:#fff}.seg input:focus-visible+span{outline:2px solid var(--dark);outline-offset:2px}
.go{grid-column:1/-1;display:flex;align-items:center;gap:18px;flex-wrap:wrap}.go .btn{padding:14px 28px;font-size:15px}
.err{background:var(--badbg);color:var(--bad);border-radius:12px;padding:12px 16px;margin-top:18px;font-weight:600}
.tries{display:flex;gap:10px;flex-wrap:wrap;align-items:center;border-top:1px solid var(--line);margin-top:24px;padding-top:20px}.tries form{margin:0}
.try{border:1px solid #d9dcde;background:#fff;border-radius:100px;padding:9px 16px;font:600 13px Manrope,sans-serif;cursor:pointer;color:var(--ink);text-align:left}.try:hover{border-color:#000}
.proofs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));background:var(--card);border-radius:20px;padding:12px}
.proofs a{text-decoration:none;padding:20px 16px;border-radius:14px;display:flex;flex-direction:column;gap:10px}.proofs a:hover{background:var(--bg)}
.proofs h3{font-size:17px;font-weight:800;margin:0 0 4px;line-height:1.3;min-height:2.6em}.kv{display:flex;justify-content:space-between;gap:12px;align-items:center}.kv span{white-space:nowrap}.kv span:first-child{color:var(--muted);font-weight:600;font-size:14px}.kv span:last-child{font-weight:700;font-size:14px;text-align:right;display:inline-flex;align-items:center;gap:2px}
.up{color:var(--ok)}.down{color:var(--bad)}
.two{display:grid;grid-template-columns:minmax(0,2fr) minmax(350px,1fr);gap:28px;align-items:start}
.heat td{vertical-align:middle}.heat .cell{text-align:center}.heat .cell .pill{min-width:88px}.heat .cell div{color:var(--muted);font-size:12px;margin-top:4px;white-space:nowrap}
.watch{list-style:none;margin:0;padding:0}.watch li{border-bottom:1px solid var(--line)}.watch li:last-child{border:0}
.watch a{display:flex;align-items:center;gap:12px;padding:14px 0;text-decoration:none}.watch a:hover b{text-decoration:underline}.watch .mono{white-space:nowrap}.watch .r{margin-left:auto;text-align:right}.watch small{display:block;white-space:nowrap;color:var(--muted);font-size:13px}
.dot{width:42px;height:42px;border-radius:50%;display:grid;place-items:center;flex:none}
.hero{border-radius:20px;padding:28px;display:grid;grid-template-columns:minmax(0,1fr);gap:8px;overflow-wrap:anywhere}.hero.WILL_SETTLE,.hero.ok{background:var(--dark);color:#fff}.hero.AT_RISK{background:var(--warnbg);color:var(--ink)}.hero.WILL_FAIL,.hero.bad{background:var(--badbg);color:var(--ink)}.hero .why{opacity:.85;font-size:14px;overflow-wrap:anywhere}
.hero .state{font-weight:700;font-size:14px}.hero.ok .state,.hero.WILL_SETTLE .state{color:var(--mint)}.hero.AT_RISK .state{color:var(--warn)}.hero.WILL_FAIL .state,.hero.bad .state{color:var(--bad)}
.hero p{max-width:75ch}.hero .fix{font-weight:700}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:22px;margin:0}.facts dt{color:var(--muted);font-size:13px;font-weight:600}.facts dd{margin:3px 0 0;font-weight:700;font-size:17px;font-variant-numeric:tabular-nums}.facts dd small{font-weight:600;color:var(--muted);font-size:13px}
.meta{border-top:1px solid var(--line);margin:24px 0 0;padding-top:20px;display:grid;gap:14px}.meta dt{color:var(--muted);font-size:13px;font-weight:600}.meta dd{margin:2px 0 0}
.same{display:grid;gap:12px}.same div{background:var(--bg);border-radius:12px;padding:14px 16px}.same span{display:block;color:var(--muted);font-size:13px;font-weight:600;margin-bottom:3px}
.ticks{list-style:none;padding:0;margin:18px 0 0;display:grid;gap:8px}.ticks li{display:flex;align-items:baseline;gap:10px}.ticks .pill{min-width:44px;text-align:center;flex:none}
.code{color:var(--muted);font:12px var(--mono);overflow-wrap:anywhere}.fixrow{margin-top:6px;font-weight:700}
details{margin-top:20px}summary{cursor:pointer;font-weight:700}pre{background:var(--dark);color:#e8eaeb;padding:18px;border-radius:14px;overflow:auto;font:12px/1.6 var(--mono)}
footer{color:var(--muted);font-size:13px;padding:8px 32px 32px}
@media(max-width:1300px){.proofs{grid-template-columns:repeat(2,minmax(0,1fr))}.proofs h3{min-height:0}}
@media(max-width:1180px){.two{grid-template-columns:minmax(0,1fr)}.nets{display:none}}
@media(max-width:1000px){th,td{padding:13px 7px}.stack{font-size:14px}}
@media(max-width:900px){body{display:block}.side{position:static;height:auto;padding:16px 20px;border:0;border-bottom:1px solid var(--line)}.total{display:none}.side nav{flex-direction:row;overflow-x:auto;margin-top:12px;gap:2px}.side nav a{padding:9px 12px;font-size:14px;white-space:nowrap}.side nav a img{display:none}.side nav.low{display:none}.top{padding:12px 20px}.search{max-width:none}main{padding:24px 20px}footer{padding:8px 20px 28px}}
@media(max-width:600px){.proofs{grid-template-columns:minmax(0,1fr)}.field input:not([type=radio]),.field input.acct,.search input{font-size:16px}.stack td[data-l]{display:flex;justify-content:space-between;gap:16px}.stack td[data-l]::before{content:attr(data-l);color:var(--muted);font-size:13px;font-weight:600;flex:none}.stack td[data-l]>span{text-align:right;min-width:0}.stack td[data-l]:empty{display:none}.check{grid-template-columns:minmax(0,1fr)}.card,.hero{padding:20px;border-radius:16px}.scroll{margin:0 -20px;padding:0 20px}h1{font-size:24px}.proofs h3{min-height:0}.stack thead,.stack tr.h{display:none}.stack tr{display:block;padding:12px 0;border-bottom:1px solid var(--line)}.stack tr:last-child{border-bottom:0;padding-bottom:0}.proofs{padding:4px}.seg span{padding:11px 14px;font-size:13px}.stack td{display:block;border:0;padding:3px 0}.stack td.num{text-align:left}.heat td:first-child{font-size:13px;min-width:64px}.heat th,.heat td{padding:11px 3px}.heat .cell .pill{min-width:0;font-size:10.5px;padding:3px 7px}.heat .cell div{font-size:11px}.side{padding:14px 12px}.side nav{justify-content:space-between}.side nav a{padding:9px 8px;font-size:13px}}
@media(max-width:360px){.watch .dot{display:none}.side nav a{padding:9px 5px;font-size:12px}.watch small{white-space:normal}.heat .cell .pill{font-size:9.5px;padding:3px 5px}.heat .cell div{white-space:normal}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
`;

export interface Shell {
  /** Receipts in the store, and how many are tied to their quote. */
  receipts: number;
  bound: number;
}

const NAV: Array<[string, string, string]> = [
  ["/", "home", "Check a payment"],
  ["/#corridors", "chart", "Corridors"],
  ["/#receipts", "wallet", "Receipts"],
  ["/#quotes", "news", "Quotes"],
];

/** Menu entry a page belongs to. */
export type Section = "check" | "receipts" | "quotes";

/**
 * Home page only: its menu entries are sections of one page. A clicked section stays marked while it is on screen
 * (two of them sit side by side); after that, the section crossing the upper part of the window is marked.
 */
const MENU_JS = `(()=>{
const ids=["check","corridors","receipts","quotes"],el=i=>document.getElementById(i);
const link=i=>document.querySelector('.side nav a[href="'+(i==="check"?"/":"/#"+i)+'"]');
let picked=null,arrived=false;
const mark=i=>ids.forEach(x=>x===i?link(x).setAttribute("aria-current","true"):link(x).removeAttribute("aria-current"));
const seen=i=>{const r=el(i).getBoundingClientRect();return r.top<innerHeight*.9&&r.bottom>innerHeight*.1};
const update=()=>{if(picked){if(seen(picked)){arrived=true}else if(arrived)picked=null}
if(picked)return mark(picked);
mark(ids.filter(i=>el(i).getBoundingClientRect().top<innerHeight*.4).pop()||"check")};
const pick=()=>{const i=location.hash.slice(1);picked=ids.includes(i)?i:null;arrived=false;update()};
ids.slice(1).forEach(i=>link(i).addEventListener("click",()=>setTimeout(pick)));
link("check").addEventListener("click",e=>{if(location.pathname!=="/")return;e.preventDefault();history.pushState(null,"","/");scrollTo(0,0);picked="check";arrived=false;update()});
addEventListener("hashchange",pick);addEventListener("scroll",update,{passive:true});pick();
})()`;

export function layout(title: string, body: string, shell: Shell, active?: Section): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Pathfy</title><link rel="icon" type="image/svg+xml" href="/assets/icons/logo.svg"><link rel="preload" href="/assets/fonts/manrope.woff2" as="font" type="font/woff2" crossorigin><style>${CSS}</style></head><body>
<header class="side"><a class="brand" href="/">${icon("logo", 34)}Pathfy</a>
<a class="total" href="/#receipts"><div>On-chain receipts</div><div class="n">${esc(shell.receipts)}</div><div class="up">${esc(shell.bound)} tied to their quote ${shell.bound ? icon("arrow-up-light", 18) : ""}</div></a>
<nav aria-label="Main">${NAV.map(([href, i, label]) => `<a href="${href}"${href === (active === "check" ? "/" : `/#${active}`) ? ' aria-current="page"' : ""}>${icon(i, 26)}${label}</a>`).join("")}</nav>
<nav class="low" aria-label="Project"><a href="${REPO}/blob/main/JUDGE.md">${icon("dashboard", 26)}Verify it yourself</a><a href="${REPO}">${icon("code", 26)}Source code</a></nav></header>
<div><div class="top"><form class="search" action="/search">${icon("search", 20)}<input name="q" placeholder="Transaction hash, quote hash or quote id" aria-label="Transaction hash, quote hash or quote id"><button class="btn">Look up</button></form><span class="nets">Mainnet is only read. Payments settle on testnet.</span></div>
<main>${body}</main><footer>Pathfy runs on classic Stellar operations, with no smart contract.</footer></div>${active === "check" ? `<script>${MENU_JS}</script>` : ""}</body></html>`;
}
