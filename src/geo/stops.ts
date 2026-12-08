import { unzipSync } from "fflate";
import type { GeoPoint } from "../domain/listing.ts";
import { distanceKm } from "../pipeline/geo.ts";

/**
 * Public-transport stops from the region's open GTFS timetables (profile area.transitGtfsUrl, e.g. IDS JMK's
 * https://kordis-jmk.cz/gtfs/gtfs.zip for Brno). Used for "nearest stop and walking time".
 */

export type Mode = "metro" | "tram" | "trolejbus" | "bus" | "vlak" | "loď";

export interface Stop {
  name: string;
  lat: number;
  lng: number;
  /** Lines by mode, e.g. { tram: ["1", "6"], bus: ["67"] }. */
  lines: Partial<Record<Mode, string[]>>;
}

export interface NearbyStop {
  name: string;
  /** Straight-line distance in metres. */
  distanceM: number;
  /** Estimated walk: straight line × 1.3 detour at 4.8 km/h. */
  walkMin: number;
  lines: Partial<Record<Mode, string[]>>;
}

const MODE_BY_ROUTE_TYPE: Record<string, Mode> = { "1": "metro", "401": "metro", "0": "tram", "2": "vlak", "3": "bus", "4": "loď", "11": "trolejbus", "800": "trolejbus", "700": "bus", "109": "vlak", "100": "vlak", "900": "tram" };
const MODE_ORDER: Mode[] = ["metro", "vlak", "tram", "trolejbus", "bus", "loď"];
const RAIL: Mode[] = ["metro", "vlak", "tram"];

/** Minimal RFC 4180 CSV parsing for one line (GTFS quotes fields that contain commas). */
export function csvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function* rows(text: string): Generator<Record<string, string>> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = csvLine(lines[0] ?? "");
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cells = csvLine(line);
    const r: Record<string, string> = {};
    header.forEach((h, j) => (r[h] = cells[j] ?? ""));
    yield r;
  }
}

function lineSort(a: string, b: string): number {
  return a.localeCompare(b, "cs", { numeric: true });
}

/** Build the stop list from a GTFS zip: platforms with the same name are merged, lines collected per mode. */
export function buildStops(zip: Uint8Array): Stop[] {
  const files = unzipSync(zip, { filter: (f) => ["stops.txt", "routes.txt", "trips.txt", "stop_times.txt"].includes(f.name) });
  const dec = new TextDecoder();
  const text = (name: string) => {
    const f = files[name];
    if (!f) throw new Error(`GTFS: ${name} missing`);
    return dec.decode(f);
  };

  const routeInfo = new Map<string, { mode: Mode; name: string }>();
  for (const r of rows(text("routes.txt"))) {
    const mode = MODE_BY_ROUTE_TYPE[r.route_type ?? ""] ?? "bus";
    routeInfo.set(r.route_id ?? "", { mode, name: r.route_short_name || r.route_long_name || "" });
  }
  const tripRoute = new Map<string, string>();
  for (const r of rows(text("trips.txt"))) tripRoute.set(r.trip_id ?? "", r.route_id ?? "");

  // stop_times is ~45 MB: scan it without building row objects.
  const st = text("stop_times.txt");
  const header = csvLine(st.slice(0, st.indexOf("\n")).replace(/^\uFEFF/, "").trim());
  const tripCol = header.indexOf("trip_id");
  const stopCol = header.indexOf("stop_id");
  const stopRoutes = new Map<string, Set<string>>();
  let start = st.indexOf("\n") + 1;
  while (start < st.length) {
    let end = st.indexOf("\n", start);
    if (end === -1) end = st.length;
    const cells = st.slice(start, end).split(","); // these columns are never quoted
    start = end + 1;
    const route = tripRoute.get(cells[tripCol] ?? "");
    const stop = cells[stopCol]?.replace(/"/g, "");
    if (!route || !stop) continue;
    let set = stopRoutes.get(stop);
    if (!set) stopRoutes.set(stop, (set = new Set()));
    set.add(route);
  }

  const byName = new Map<string, { lat: number; lng: number; n: number; lines: Map<Mode, Set<string>> }>();
  for (const r of rows(text("stops.txt"))) {
    if (r.location_type && r.location_type !== "0") continue;
    const routes = stopRoutes.get(r.stop_id ?? "");
    if (!routes?.size) continue;
    const lat = Number(r.stop_lat);
    const lng = Number(r.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    // Platforms share a name; keep one point per name (their average) unless they are far apart.
    const key = `${r.stop_name}@${lat.toFixed(2)},${lng.toFixed(2)}`;
    let s = byName.get(key);
    if (!s) byName.set(key, (s = { lat: 0, lng: 0, n: 0, lines: new Map() }));
    s.lat += lat;
    s.lng += lng;
    s.n++;
    for (const id of routes) {
      const info = routeInfo.get(id);
      if (!info?.name) continue;
      let set = s.lines.get(info.mode);
      if (!set) s.lines.set(info.mode, (set = new Set()));
      set.add(info.name);
    }
  }
  return [...byName.entries()].map(([key, s]) => ({
    name: key.slice(0, key.lastIndexOf("@")),
    lat: +(s.lat / s.n).toFixed(6),
    lng: +(s.lng / s.n).toFixed(6),
    lines: Object.fromEntries(MODE_ORDER.filter((m) => s.lines.has(m)).map((m) => [m, [...(s.lines.get(m) as Set<string>)].sort(lineSort)])),
  }));
}

export function walkMinutes(distanceM: number): number {
  return Math.max(1, Math.round((distanceM * 1.3) / 80));
}

/**
 * The nearest stop, plus the nearest tram/train stop when that is a different one within a 20-minute walk.
 */
export function nearestStops(stops: Stop[], at: GeoPoint): NearbyStop[] {
  const near = stops
    .map((s) => ({ s, d: distanceKm(at, { lat: s.lat, lng: s.lng }) * 1000 }))
    .filter((x) => x.d < 3000)
    .sort((a, b) => a.d - b.d);
  const first = near[0];
  if (!first) return [];
  const toNearby = (x: { s: Stop; d: number }): NearbyStop => ({ name: x.s.name, distanceM: Math.round(x.d), walkMin: walkMinutes(x.d), lines: x.s.lines });
  const out = [toNearby(first)];
  const hasRail = (s: Stop) => RAIL.some((m) => s.lines[m]?.length);
  if (!hasRail(first.s)) {
    const rail = near.find((x) => hasRail(x.s));
    if (rail && walkMinutes(rail.d) <= 20) out.push(toNearby(rail));
  }
  return out;
}

/** "tram 1, 6 · bus 67" (at most a few lines per mode). */
export function linesText(lines: NearbyStop["lines"], perMode = 4): string {
  return MODE_ORDER.filter((m) => lines[m]?.length)
    .map((m) => {
      const l = lines[m] as string[];
      return `${m} ${l.slice(0, perMode).join(", ")}${l.length > perMode ? "…" : ""}`;
    })
    .join(" · ");
}

let current: Stop[] = [];
export function currentStops(): Stop[] {
  return current;
}
export function setStops(stops: Stop[]): void {
  current = stops;
}
