/**
 * Minimal Horizon HTTP client: retry with backoff on 429/5xx, client-side
 * rate limiting (public Horizon allows 3600 requests/hour), 404 as null.
 *
 * `fetch` is injectable so tests never touch the network.
 */

export type Network = "mainnet" | "testnet";

export const NETWORKS: Record<Network, { horizon: string; passphrase: string }> = {
  mainnet: { horizon: "https://horizon.stellar.org", passphrase: "Public Global Stellar Network ; September 2015" },
  testnet: { horizon: "https://horizon-testnet.stellar.org", passphrase: "Test SDF Network ; September 2015" },
};

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export interface HorizonClientOptions {
  baseUrl: string;
  network?: Network;
  fetch?: FetchLike;
  /** Max requests per hour; 0 disables limiting. Default 3600. */
  requestsPerHour?: number;
  /** Max attempts on 429/5xx. Default 4. */
  maxAttempts?: number;
  /** Bucket size for request bursts. Default 20. */
  burst?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class HorizonError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Horizon ${status} on ${path}: ${body.slice(0, 300)}`);
  }
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class HorizonClient {
  readonly baseUrl: string;
  readonly network?: Network;
  private readonly fetchFn: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly refillPerMs: number;
  private readonly burst: number;
  private tokens: number;
  private lastRefill = Date.now();
  requestCount = 0;

  constructor(opts: HorizonClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.network = opts.network;
    this.fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = opts.sleep ?? realSleep;
    this.maxAttempts = opts.maxAttempts ?? 4;
    // Token bucket: refills at requestsPerHour, bursts up to `burst` (a pre-flight is ~10 requests).
    const rph = opts.requestsPerHour ?? 3600;
    this.refillPerMs = rph > 0 ? rph / 3_600_000 : 0;
    this.burst = opts.burst ?? 20;
    this.tokens = this.burst;
  }

  url(path: string, params: Record<string, string> = {}): string {
    const u = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** GET returning parsed JSON, or null on 404. Throws HorizonError otherwise. */
  async getOrNull<T>(path: string, params: Record<string, string> = {}): Promise<T | null> {
    const url = this.url(path, params);
    for (let attempt = 1; ; attempt++) {
      await this.throttle();
      this.requestCount++;
      const res = await this.fetchFn(url, { headers: { accept: "application/json" } });
      if (res.ok) return (await res.json()) as T;
      if (res.status === 404) return null;
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxAttempts) {
        await this.sleep(1_000 * 2 ** (attempt - 1));
        continue;
      }
      throw new HorizonError(res.status, path, await res.text());
    }
  }

  async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const r = await this.getOrNull<T>(path, params);
    if (r === null) throw new HorizonError(404, path, "not found");
    return r;
  }

  /**
   * POST a form. Returns status and parsed body without throwing on HTTP
   * errors: submission errors carry result codes the caller must read.
   * Never retried here — resubmission policy belongs to settle/submit.ts.
   */
  async postForm(path: string, form: Record<string, string>): Promise<{ status: number; body: any }> {
    await this.throttle();
    this.requestCount++;
    const res = await this.fetchFn(this.url(path), {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* non-JSON (gateway error page) */
    }
    return { status: res.status, body };
  }

  private async throttle() {
    if (!this.refillPerMs) return;
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + (now - this.lastRefill) * this.refillPerMs);
    this.lastRefill = now;
    if (this.tokens < 1) {
      const wait = Math.ceil((1 - this.tokens) / this.refillPerMs);
      await this.sleep(wait);
      this.tokens = 1;
      this.lastRefill = Date.now();
    }
    this.tokens -= 1;
  }
}

export function clientFor(network: Network, fetch?: FetchLike): HorizonClient {
  return new HorizonClient({ baseUrl: process.env.HORIZON_URL ?? NETWORKS[network].horizon, network, fetch });
}
