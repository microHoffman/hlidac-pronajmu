import type { Db, SourceState } from "../db/db.ts";
import type { Outcome } from "../http/classify.ts";

/** Failures that are often transient: only reported after this many in a row. */
const TRANSIENT: ReadonlySet<Outcome> = new Set(["http_error", "timeout", "network_error"]);
const TRANSIENT_THRESHOLD = 3;
const EMPTY_THRESHOLD = 3;
const BASE_BACKOFF_MIN = 10;
const MAX_BACKOFF_MIN = 6 * 60;

export interface RunResult {
  outcome: Outcome;
  detail: string;
  items: number;
  newItems: number;
  retryAfterSec?: number;
  /** Part of the unexpected response, for the fix agent. */
  sample?: string;
}

export interface HealthChange {
  source: string;
  from: string;
  to: string;
  detail: string;
  since: string | null;
  lastOkAt: string | null;
  backoffUntil: string | null;
}

/**
 * Record one run and update the source's health. Returns a change worth telling the user about
 * (e.g. ok → blocked, blocked → ok), or null.
 */
export function recordRun(db: Db, source: string, startedAt: Date, r: RunResult, now = new Date()): HealthChange | null {
  const iso = now.toISOString();
  db.recordRun({ source, startedAt: startedAt.toISOString(), finishedAt: iso, outcome: r.outcome, detail: r.detail, items: r.items, newItems: r.newItems });
  const s = db.sourceState(source);

  if (r.outcome === "ok" || r.outcome === "empty") {
    const empties = r.outcome === "empty" ? s.consecutive_empty + 1 : 0;
    const status = empties >= EMPTY_THRESHOLD ? "empty" : "ok";
    db.updateSourceState(source, {
      status,
      status_since: status === s.status ? s.status_since : iso,
      status_detail: status === "empty" ? `${empties} prázdných odpovědí po sobě` : null,
      last_ok_at: r.outcome === "ok" ? iso : s.last_ok_at,
      consecutive_failures: 0,
      consecutive_empty: empties,
      backoff_until: null,
    });
    return maybeAlert(db, s, source, status, status === "empty" ? `${empties} prázdných odpovědí po sobě` : r.detail, iso);
  }

  const failures = s.consecutive_failures + 1;
  const backoffMin = Math.min(MAX_BACKOFF_MIN, BASE_BACKOFF_MIN * 2 ** (failures - 1));
  const backoffSec = Math.max(backoffMin * 60, r.retryAfterSec ?? 0);
  const backoffUntil = new Date(now.getTime() + backoffSec * 1000).toISOString();
  const reportable = !TRANSIENT.has(r.outcome) || failures >= TRANSIENT_THRESHOLD;
  const status = reportable ? r.outcome : s.status;
  db.updateSourceState(source, {
    status,
    status_since: status === s.status ? s.status_since : iso,
    status_detail: r.detail,
    consecutive_failures: failures,
    backoff_until: backoffUntil,
  });
  return maybeAlert(db, { ...s, backoff_until: backoffUntil }, source, status, r.detail, iso);
}

function maybeAlert(db: Db, s: SourceState, source: string, status: string, detail: string, iso: string): HealthChange | null {
  if (status === s.alerted_status) return null;
  db.updateSourceState(source, { alerted_status: status });
  return {
    source,
    from: s.alerted_status,
    to: status,
    detail,
    since: status === s.status ? s.status_since : iso,
    lastOkAt: s.last_ok_at,
    backoffUntil: status === "ok" ? null : s.backoff_until,
  };
}

export function isBackingOff(db: Db, source: string, now = new Date()): Date | null {
  const until = db.sourceState(source).backoff_until;
  if (!until) return null;
  const d = new Date(until);
  return d > now ? d : null;
}
