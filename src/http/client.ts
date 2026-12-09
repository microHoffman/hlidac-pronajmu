import { classifyResponse, type Classification, type Outcome } from "./classify.ts";

/** Thrown when a request fails in a way the health monitor should know about. */
export class SourceError extends Error {
  readonly outcome: Outcome;
  readonly retryAfterSec: number | undefined;
  readonly status: number | undefined;
  readonly sample: string | undefined;

  constructor(outcome: Outcome, message: string, opts: { retryAfterSec?: number; status?: number; sample?: string } = {}) {
    super(message);
    this.name = "SourceError";
    this.outcome = outcome;
    this.retryAfterSec = opts.retryAfterSec;
    this.status = opts.status;
    this.sample = opts.sample;
  }
}

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "cs-CZ,cs;q=0.9,en;q=0.8",
};

export interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  json?: unknown;
  timeoutMs?: number;
}

export interface HttpClient {
  text(url: string, opts?: RequestOptions): Promise<string>;
  json<T = unknown>(url: string, opts?: RequestOptions): Promise<T>;
  /** Where a redirect points, without following it (null when the answer isn't a redirect). Optional for test fakes. */
  redirectTarget?(url: string, opts?: Pick<RequestOptions, "timeoutMs">): Promise<string | null>;
}

/**
 * Polite HTTP client: browser-like headers, a minimum gap between requests to the same host,
 * timeouts, and classification of blocks / rate limits into SourceError.
 */
export function createHttpClient(opts: { minGapMs?: number; fetchImpl?: typeof fetch } = {}): HttpClient {
  const minGapMs = opts.minGapMs ?? 1500;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nextSlot = new Map<string, number>();

  async function waitForHost(host: string): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, nextSlot.get(host) ?? 0);
    nextSlot.set(host, slot + minGapMs + Math.floor(Math.random() * minGapMs * 0.5));
    if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
  }

  async function request(url: string, o: RequestOptions = {}, accept: string): Promise<string> {
    await waitForHost(new URL(url).host);
    const headers: Record<string, string> = { ...BROWSER_HEADERS, Accept: accept, ...o.headers };
    let body: string | undefined;
    if (o.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(o.json);
    }
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: o.method ?? (body ? "POST" : "GET"),
        headers,
        body,
        redirect: "follow",
        signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === "TimeoutError" || e.name === "AbortError") throw new SourceError("timeout", `timeout fetching ${url}`);
      throw new SourceError("network_error", `${e.message} fetching ${url}`);
    }
    const text = await res.text();
    const c: Classification = classifyResponse({ status: res.status, url: res.url || url, headers: res.headers, body: text }, url);
    if (c.outcome !== "ok") {
      throw new SourceError(c.outcome, `${c.detail} for ${url}`, {
        retryAfterSec: c.retryAfterSec,
        status: res.status,
        sample: text.slice(0, 5000),
      });
    }
    return text;
  }

  return {
    text: (url, o) => request(url, o, "text/html,application/xhtml+xml,*/*;q=0.8"),
    async redirectTarget(url, o) {
      await waitForHost(new URL(url).host);
      let res: Response;
      try {
        res = await fetchImpl(url, { headers: BROWSER_HEADERS, redirect: "manual", signal: AbortSignal.timeout(o?.timeoutMs ?? 20_000) });
      } catch (err) {
        const e = err as Error;
        if (e.name === "TimeoutError" || e.name === "AbortError") throw new SourceError("timeout", `timeout fetching ${url}`);
        throw new SourceError("network_error", `${e.message} fetching ${url}`);
      }
      await res.body?.cancel();
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      return location ? new URL(location, url).toString() : null;
    },
    async json<T>(url: string, o?: RequestOptions): Promise<T> {
      const text = await request(url, o, "application/json");
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new SourceError("schema_changed", `expected JSON from ${url}`, { sample: text.slice(0, 2000) });
      }
    },
  };
}
