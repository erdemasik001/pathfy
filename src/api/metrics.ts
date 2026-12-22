/** Minimal Prometheus text-format counters. */

type Labels = Record<string, string>;

const key = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${String(l[k]).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`)
    .join(",");

export class Counter {
  private values = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1): void {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}): number {
    return this.values.get(key(labels)) ?? 0;
  }
  render(type = "counter"): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${type}`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ""} ${v}`);
    return lines.join("\n");
  }
}

/** A gauge whose samples are computed at scrape time. */
export function gauge(name: string, help: string, samples: Array<[Labels, number]>): string {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
  for (const [l, v] of samples) lines.push(`${name}${Object.keys(l).length ? `{${key(l)}}` : ""} ${v}`);
  return lines.join("\n");
}

export class Metrics {
  http = new Counter("pathfy_http_requests_total", "HTTP requests by route, method and status");
  quotes = new Counter("pathfy_quotes_issued_total", "Quotes issued by this process, by verdict");
  preflightFailures = new Counter("pathfy_preflight_failures_total", "Failed pre-flight checks in issued quotes, by result code");
  settlements = new Counter("pathfy_settlements_total", "Settlement submissions by outcome");
  watches = new Counter("pathfy_quote_watches_total", "Depth re-checks of open quotes, by result");
  receipts = new Counter("pathfy_receipts_verified_total", "Receipts built by this process, by whether MEMO_HASH matched");
}
