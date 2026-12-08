/** What happened when we asked a source for data. Stored per run and used for health alerts. */
export type Outcome =
  | "ok"
  | "empty"
  | "rate_limited"
  | "blocked"
  | "http_error"
  | "timeout"
  | "network_error"
  | "schema_changed";

export const FAILURE_OUTCOMES: ReadonlySet<Outcome> = new Set([
  "rate_limited",
  "blocked",
  "http_error",
  "timeout",
  "network_error",
  "schema_changed",
]);

export interface HttpSnapshot {
  status: number;
  url: string;
  headers: Headers;
  body: string;
}

export interface Classification {
  outcome: Outcome;
  detail: string;
  retryAfterSec?: number;
}

const BLOCK_SIGNATURES: Array<[RegExp, string]> = [
  [/cf-chl|challenge-platform|Attention Required! \| Cloudflare|cf-error-details|__cf_bm/i, "Cloudflare challenge"],
  [/anubis|Making sure you(?:'|&#39;)re not a bot|Oh noes!/i, "Anubis proof-of-work wall"],
  [/Vercel Security Checkpoint|x-vercel-mitigated/i, "Vercel security checkpoint"],
  [/g-recaptcha|hcaptcha|cf-turnstile|captcha/i, "captcha page"],
  [/Zamezení přístupu|Access denied|You have been blocked/i, "access denied page"],
];

/** Classify an HTTP response. Only looks at status, final URL, a few headers and the start of the body. */
export function classifyResponse(res: HttpSnapshot, requestedUrl: string): Classification {
  const head = res.body.slice(0, 20_000);
  if (res.status === 429) {
    return { outcome: "rate_limited", detail: "HTTP 429", retryAfterSec: parseRetryAfter(res.headers.get("retry-after")) };
  }
  const redirectedToLogin =
    res.url !== requestedUrl && /\/(login|signin|prihlaseni|prihlasit)(\b|\/|\?)/i.test(new URL(res.url).pathname);
  if (redirectedToLogin) return { outcome: "blocked", detail: `redirected to login page ${res.url}` };

  const mitigated = res.headers.get("x-vercel-mitigated") ?? res.headers.get("cf-mitigated");
  if (mitigated) return { outcome: "blocked", detail: `bot mitigation header (${mitigated})` };

  if (res.status === 403 || res.status === 503 || res.status === 401 || isHtml(res)) {
    for (const [re, label] of BLOCK_SIGNATURES) {
      // A normal HTML page may mention "captcha" in a script; only trust signatures on error statuses
      // or on short pages that look like an interstitial.
      if (re.test(head) && (res.status >= 400 || head.length < 15_000)) {
        return { outcome: "blocked", detail: `${label} (HTTP ${res.status})` };
      }
    }
  }
  if (res.status === 403 || res.status === 401) return { outcome: "blocked", detail: `HTTP ${res.status}` };
  if (res.status >= 400) {
    return { outcome: "http_error", detail: `HTTP ${res.status}`, retryAfterSec: parseRetryAfter(res.headers.get("retry-after")) };
  }
  return { outcome: "ok", detail: `HTTP ${res.status}` };
}

function isHtml(res: HttpSnapshot): boolean {
  return (res.headers.get("content-type") ?? "").includes("text/html");
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.round((date - Date.now()) / 1000));
}
