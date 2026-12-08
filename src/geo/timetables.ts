import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GeoPoint } from "../domain/listing.ts";
import type { Logger } from "../log.ts";
import type { Stop } from "./stops.ts";
import { DEFAULT_WINDOWS, sameWindows, type TransitTable, type TransitWindows } from "./transit.ts";

const MAX_AGE_MS = 7 * 86_400_000;
const BUILDER = fileURLToPath(new URL("../cli/timetables-build.ts", import.meta.url));

let transit: TransitTable | null = null;
export const currentTransit = () => transit;
export const setTransit = (t: TransitTable | null) => void (transit = t);

/** Stops and travel-time tables as last built (no download). */
export function loadCachedTimetables(dataDir: string): { stops: Stop[]; transit: TransitTable | null } {
  const dir = join(dataDir, "gtfs");
  const read = <T>(f: string): T | null => (existsSync(join(dir, f)) ? (JSON.parse(readFileSync(join(dir, f), "utf8")) as T) : null);
  return { stops: read<Stop[]>("stops.json") ?? [], transit: read<TransitTable>("transit.json") };
}

/**
 * Refresh the public transport timetables weekly: download the GTFS feed and build the stop list and travel-time
 * table in a separate short-lived process (it needs a few hundred MB for a few seconds). Never throws.
 * Without a feed URL there are no travel times, stops or night connections.
 */
export async function refreshTimetables(
  dataDir: string,
  centre: GeoPoint,
  gtfsUrl: string | undefined,
  log: Logger,
  o: { windows?: TransitWindows; fetchImpl?: typeof fetch } = {},
): Promise<{ stops: Stop[]; transit: TransitTable | null }> {
  const windows = o.windows ?? DEFAULT_WINDOWS;
  const fetchImpl = o.fetchImpl ?? fetch;
  if (!gtfsUrl) {
    log.info("no area.transitGtfsUrl in the profile: travel times and night connections are off");
    return { stops: [], transit: null };
  }
  const dir = join(dataDir, "gtfs");
  const marker = join(dir, "transit.json");
  if (existsSync(marker) && existsSync(join(dir, "stops.json")) && Date.now() - statSync(marker).mtimeMs < MAX_AGE_MS) {
    const cached = loadCachedTimetables(dataDir);
    // Rebuilt right away when the profile's time windows changed.
    if (cached.transit && sameWindows(cached.transit.windows, windows)) return cached;
  }
  try {
    const res = await fetchImpl(gtfsUrl, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    mkdirSync(dir, { recursive: true });
    const zip = join(dir, "gtfs.zip");
    writeFileSync(`${zip}.tmp`, new Uint8Array(await res.arrayBuffer()));
    renameSync(`${zip}.tmp`, zip);
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--max-old-space-size=1024", BUILDER, zip, dir, String(centre.lat), String(centre.lng), JSON.stringify(windows)], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => (err = (err + String(d)).slice(-2000)));
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`timetable build failed (${code}): ${err}`))));
    });
    const t = loadCachedTimetables(dataDir);
    log.info({ stops: t.stops.length, platforms: t.transit?.stops.length, dates: t.transit?.dates, ms: Date.now() - started }, "public transport timetables updated");
    return t;
  } catch (err) {
    log.warn({ err: (err as Error).message.slice(0, 500) }, "could not update public transport timetables");
    return loadCachedTimetables(dataDir);
  }
}

/** Atomic JSON write (used by the builder). */
export function writeJson(file: string, data: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(data));
  renameSync(`${file}.tmp`, file);
}
