import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/db.ts";
import type { HealthChange } from "./health.ts";

/**
 * Incidents hand a broken source to the fix agent on the host (ops/fix-agent). Files in DATA_DIR/incidents:
 *   new → working → fixed | failed            (written by the host helper)
 *   fixed → apply_requested | dismissed        (written by the bot when you tap a button)
 *   apply_requested → applying → applied | apply_failed   (host helper)
 * Each side only writes the states it owns, so they never write the same file at the same time.
 */
export type IncidentStatus = "new" | "working" | "fixed" | "failed" | "apply_requested" | "applying" | "applied" | "apply_failed" | "dismissed";

export interface Incident {
  id: string;
  source: string;
  outcome: string;
  detail: string;
  sample: string | null;
  createdAt: string;
  updatedAt: string;
  status: IncidentStatus;
  branch?: string;
  summary?: string;
  diffstat?: string;
  error?: string;
}

/** Outcomes a code change can fix. Blocks and rate limits are not code problems. */
const FIXABLE = new Set(["schema_changed", "http_error", "empty"]);

export function incidentsDir(dataDir: string): string {
  return join(dataDir, "incidents");
}

/** Open an incident for a newly broken source, at most once per source per day. */
export function maybeOpenIncident(db: Db, dataDir: string, change: HealthChange, sample: string | null, now = new Date()): Incident | null {
  if (!FIXABLE.has(change.to)) return null;
  const day = now.toISOString().slice(0, 10);
  const key = `incident:${change.source}`;
  if (db.getMeta(key) === day) return null;
  db.setMeta(key, day);
  const iso = now.toISOString();
  const inc: Incident = {
    id: `${change.source}-${iso.replace(/[-:]/g, "").slice(0, 13)}`,
    source: change.source,
    outcome: change.to,
    detail: change.detail,
    sample: sample ? sample.slice(0, 20_000) : null,
    createdAt: iso,
    updatedAt: iso,
    status: "new",
  };
  writeIncident(dataDir, inc);
  return inc;
}

export function writeIncident(dataDir: string, inc: Incident): void {
  const dir = incidentsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${inc.id}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(inc, null, 2));
  renameSync(tmp, join(dir, `${inc.id}.json`)); // atomic, and wakes the host's path unit
}

export function readIncident(dataDir: string, id: string): Incident | null {
  if (!/^[a-z0-9-]+$/i.test(id)) return null;
  try {
    return JSON.parse(readFileSync(join(incidentsDir(dataDir), `${id}.json`), "utf8")) as Incident;
  } catch {
    return null;
  }
}

export function listIncidents(dataDir: string): Incident[] {
  let files: string[];
  try {
    files = readdirSync(incidentsDir(dataDir)).filter((f) => f.endsWith(".json") && !f.startsWith("."));
  } catch {
    return [];
  }
  return files.map((f) => readIncident(dataDir, f.slice(0, -5))).filter((i): i is Incident => i !== null);
}
