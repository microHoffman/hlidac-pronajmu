import { unzipSync } from "fflate";
import type { GeoPoint } from "../domain/listing.ts";
import { distanceKm } from "../pipeline/geo.ts";
import { csvLine, walkMinutes } from "./stops.ts";

/**
 * Public-transport travel times from the region's GTFS timetables, computed by the bot itself (no route-planner
 * server): a Connection Scan over one typical weekday morning and two nights. Walking parts use the same
 * estimate as the nearest-stop line (straight line × 1.3 at 4.8 km/h).
 *
 * The result is a small table per stop platform:
 *  - toCentre: fastest trip to the centre on a typical weekday, arriving in the morning window (07:30–08:30)
 *  - night: from the centre to the stop on a weekday night and a Friday night: the trips that are worth
 *    taking ([departure from the centre, arrival, line], minutes since the evening's midnight; after
 *    midnight > 1440), found by leaving the centre every 15 minutes through the night window (22:00–05:00).
 */

/**
 * The time windows, in minutes since midnight: arriving in the centre on a weekday morning, and the night
 * (nightTo is on the next day, so above 1440). Set in the profile (area.morningArrival, area.night).
 */
export interface TransitWindows {
  arriveFrom: number;
  arriveTo: number;
  nightFrom: number;
  nightTo: number;
}
export const DEFAULT_WINDOWS: TransitWindows = { arriveFrom: 7 * 60 + 30, arriveTo: 8 * 60 + 30, nightFrom: 22 * 60, nightTo: 29 * 60 };
export const sameWindows = (a: TransitWindows | undefined, b: TransitWindows) =>
  (a ?? DEFAULT_WINDOWS).arriveFrom === b.arriveFrom && (a ?? DEFAULT_WINDOWS).arriveTo === b.arriveTo && (a ?? DEFAULT_WINDOWS).nightFrom === b.nightFrom && (a ?? DEFAULT_WINDOWS).nightTo === b.nightTo;

/** Night checks: leaving the centre every 15 min through the night window. */
export function nightSlots(w: TransitWindows): number[] {
  const out: number[] = [];
  for (let m = w.nightFrom; m <= w.nightTo; m += 15) out.push(m * 60);
  return out;
}
const CENTRE_RADIUS_M = 500;
const FOOTPATH_M = 400;
const TRANSFER_S = 60;

export interface StopTransit {
  name: string;
  lat: number;
  lng: number;
  /** Minutes from leaving this stop to arriving in the centre (incl. the walk from the arrival stop). */
  toCentre: number | null;
  /** Lines of the fastest morning trip, e.g. ["4"] or ["S3", "1"]. */
  toCentreLines: string[];
  night: { weekday: NightTrip[]; weekend: NightTrip[] };
}

/** [minutes of departure from the centre, minutes of arrival at the stop, line arriving at the stop] */
export type NightTrip = [number, number, string];

export interface TransitTable {
  builtAt: string;
  /** The windows the table was built for (missing in tables built before they were configurable: the defaults). */
  windows?: TransitWindows;
  dates: { weekday: string; weekend: string };
  stops: StopTransit[];
}

interface Platform {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

interface Conn {
  dep: number;
  arr: number;
  from: number;
  to: number;
  trip: number;
  route: number;
}

function rows(text: string): Array<Record<string, string>> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = csvLine(lines[0] ?? "");
  const out: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const c = csvLine(lines[i] as string);
    const r: Record<string, string> = {};
    header.forEach((h, j) => (r[h] = c[j] ?? ""));
    out.push(r);
  }
  return out;
}

function seconds(t: string): number {
  const [h, m, s] = t.split(":").map(Number);
  return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
}

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

/** Service ids running on a date (calendar.txt + calendar_dates.txt). */
function servicesOn(date: Date, calendar: Array<Record<string, string>>, exceptions: Map<string, Map<string, string>>): Set<string> {
  const day = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][date.getUTCDay()] as string;
  const d = ymd(date);
  const out = new Set<string>();
  for (const c of calendar) {
    if (c[day] === "1" && (c.start_date ?? "") <= d && d <= (c.end_date ?? "")) out.add(c.service_id ?? "");
  }
  for (const [sid, type] of exceptions.get(d) ?? []) {
    if (type === "1") out.add(sid);
    else out.delete(sid);
  }
  return out;
}

/** The date among the next three weeks with the most trips on the given weekdays (avoids holiday timetables). */
function typicalDate(from: Date, weekdays: number[], tripsPerService: Map<string, number>, calendar: Array<Record<string, string>>, exceptions: Map<string, Map<string, string>>): Date {
  let best: Date | null = null;
  let bestScore = -1;
  for (let i = 1; i <= 21; i++) {
    const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + i));
    if (!weekdays.includes(d.getUTCDay())) continue;
    let score = 0;
    for (const s of servicesOn(d, calendar, exceptions)) score += tripsPerService.get(s) ?? 0;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  if (!best) throw new Error("GTFS: no usable date");
  return best;
}

export function buildTransit(zip: Uint8Array, centre: GeoPoint, now = new Date(), w: TransitWindows = DEFAULT_WINDOWS): TransitTable {
  const files = unzipSync(zip, { filter: (f) => ["stops.txt", "routes.txt", "trips.txt", "stop_times.txt", "calendar.txt", "calendar_dates.txt"].includes(f.name) });
  const dec = new TextDecoder();
  const text = (n: string) => (files[n] ? dec.decode(files[n]) : "");

  // Platforms
  const platforms: Platform[] = [];
  const platformIdx = new Map<string, number>();
  for (const r of rows(text("stops.txt"))) {
    if (r.location_type && r.location_type !== "0") continue;
    const lat = Number(r.stop_lat);
    const lng = Number(r.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    platformIdx.set(r.stop_id ?? "", platforms.length);
    platforms.push({ id: r.stop_id ?? "", name: r.stop_name ?? "", lat, lng });
  }

  const routeNames: string[] = [];
  const routeIdx = new Map<string, number>();
  for (const r of rows(text("routes.txt"))) {
    routeIdx.set(r.route_id ?? "", routeNames.length);
    routeNames.push(r.route_short_name || r.route_long_name || "");
  }

  const calendar = rows(text("calendar.txt"));
  const exceptions = new Map<string, Map<string, string>>();
  for (const r of rows(text("calendar_dates.txt"))) {
    let m = exceptions.get(r.date ?? "");
    if (!m) exceptions.set(r.date ?? "", (m = new Map()));
    m.set(r.service_id ?? "", r.exception_type ?? "");
  }
  const tripInfo = new Map<string, { service: string; route: number }>();
  const tripsPerService = new Map<string, number>();
  for (const r of rows(text("trips.txt"))) {
    tripInfo.set(r.trip_id ?? "", { service: r.service_id ?? "", route: routeIdx.get(r.route_id ?? "") ?? -1 });
    tripsPerService.set(r.service_id ?? "", (tripsPerService.get(r.service_id ?? "") ?? 0) + 1);
  }

  const weekday = typicalDate(now, [2, 3, 4], tripsPerService, calendar, exceptions); // Tue–Thu
  const friday = typicalDate(now, [5], tripsPerService, calendar, exceptions);
  const next = (d: Date) => new Date(d.getTime() + 86_400_000);
  const svc = {
    weekday: servicesOn(weekday, calendar, exceptions),
    weekdayNext: servicesOn(next(weekday), calendar, exceptions),
    friday: servicesOn(friday, calendar, exceptions),
    saturday: servicesOn(next(friday), calendar, exceptions),
  };

  // Scenarios: [service set, time offset, window start, window end]
  const scen = {
    morning: [] as Conn[],
    nightWeekday: [] as Conn[],
    nightWeekend: [] as Conn[],
  };
  type Spec = { list: Conn[]; services: Set<string>; offset: number; from: number; to: number };
  const specs: Spec[] = [
    { list: scen.morning, services: svc.weekday, offset: 0, from: (w.arriveFrom - 120) * 60, to: (w.arriveTo + 30) * 60 },
    { list: scen.nightWeekday, services: svc.weekday, offset: 0, from: (w.nightFrom - 30) * 60, to: (w.nightTo + 120) * 60 },
    { list: scen.nightWeekday, services: svc.weekdayNext, offset: 86_400, from: 0, to: (w.nightTo + 120 - 1440) * 60 },
    { list: scen.nightWeekend, services: svc.friday, offset: 0, from: (w.nightFrom - 30) * 60, to: (w.nightTo + 120) * 60 },
    { list: scen.nightWeekend, services: svc.saturday, offset: 86_400, from: 0, to: (w.nightTo + 120 - 1440) * 60 },
  ];

  // stop_times, grouped by trip (the feed lists each trip's stops together, in order)
  const st = text("stop_times.txt");
  const header = csvLine(st.slice(0, st.indexOf("\n")).replace(/^\uFEFF/, "").trim());
  const col = (n: string) => header.indexOf(n);
  const [cTrip, cArr, cDep, cStop, cSeq, cPick, cDrop] = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence", "pickup_type", "drop_off_type"].map(col) as [number, number, number, number, number, number, number];
  let tripCounter = 0;
  let curTrip = "";
  let cur: Array<{ seq: number; stop: number; arr: number; dep: number; pick: boolean; drop: boolean }> = [];
  const flush = () => {
    const info = tripInfo.get(curTrip);
    if (!info || cur.length < 2) return;
    cur.sort((a, b) => a.seq - b.seq);
    for (const s of specs) {
      if (!s.services.has(info.service)) continue;
      const trip = tripCounter++;
      for (let i = 0; i + 1 < cur.length; i++) {
        const a = cur[i]!;
        const b = cur[i + 1]!;
        if (a.dep < s.from || a.dep > s.to) continue;
        // Boarding needs pickup at a, alighting needs drop-off at b; encode "no" by skipping the stop.
        s.list.push({ dep: a.dep + s.offset, arr: b.arr + s.offset, from: a.pick ? a.stop : -1, to: b.drop ? b.stop : -1, trip, route: info.route });
      }
    }
  };
  let start = st.indexOf("\n") + 1;
  while (start < st.length) {
    let end = st.indexOf("\n", start);
    if (end === -1) end = st.length;
    const cells = st.slice(start, end).replace(/\r$/, "").split(",").map((x) => x.replace(/^"|"$/g, ""));
    start = end + 1;
    const trip = cells[cTrip] ?? "";
    if (trip !== curTrip) {
      flush();
      curTrip = trip;
      cur = [];
    }
    const stop = platformIdx.get(cells[cStop] ?? "");
    if (stop === undefined) continue;
    cur.push({
      seq: Number(cells[cSeq]),
      stop,
      arr: seconds(cells[cArr] || cells[cDep] || "0:0:0"),
      dep: seconds(cells[cDep] || cells[cArr] || "0:0:0"),
      pick: (cells[cPick] ?? "0") !== "1",
      drop: (cells[cDrop] ?? "0") !== "1",
    });
  }
  flush();
  for (const l of Object.values(scen)) l.sort((a, b) => a.dep - b.dep || a.arr - b.arr);

  // Footpaths between nearby platforms (grid lookup), and the centre's platforms.
  const cell = (lat: number, lng: number) => `${Math.floor(lat * 200)}:${Math.floor(lng * 130)}`; // ~550 m cells
  const grid = new Map<string, number[]>();
  platforms.forEach((p, i) => {
    const k = cell(p.lat, p.lng);
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
  });
  const foot: Array<Array<[number, number]>> = platforms.map(() => []);
  platforms.forEach((p, i) => {
    const [a, b] = [Math.floor(p.lat * 200), Math.floor(p.lng * 130)];
    for (let da = -1; da <= 1; da++)
      for (let db = -1; db <= 1; db++)
        for (const j of grid.get(`${a + da}:${b + db}`) ?? []) {
          if (j === i) continue;
          const d = distanceKm(p, platforms[j]!) * 1000;
          if (d <= FOOTPATH_M) foot[i]!.push([j, walkMinutes(d) * 60]);
        }
  });
  const centreWalk = new Map<number, number>();
  platforms.forEach((p, i) => {
    const d = distanceKm(p, centre) * 1000;
    if (d <= CENTRE_RADIUS_M) centreWalk.set(i, d < 80 ? 0 : walkMinutes(d) * 60);
  });

  const n = platforms.length;

  /** Latest departure from every platform that still reaches the centre by `deadline` (reverse scan). */
  const reverse = (conns: Conn[], deadline: number) => {
    const S = new Float64Array(n).fill(-Infinity);
    const lastRoute = new Int32Array(n).fill(-1);
    const tripOk = new Map<number, number>(); // trip → route of the leg that reaches the target
    for (const [i, w] of centreWalk) S[i] = deadline - w;
    for (let k = conns.length - 1; k >= 0; k--) {
      const c = conns[k]!;
      if (c.arr > deadline) continue;
      let ok = tripOk.has(c.trip);
      if (!ok && c.to >= 0) {
        const need = centreWalk.has(c.to) ? c.arr : c.arr + TRANSFER_S;
        if (need <= S[c.to]!) ok = true;
      }
      if (!ok) continue;
      tripOk.set(c.trip, c.route);
      if (c.from >= 0 && c.dep > S[c.from]!) {
        S[c.from] = c.dep;
        lastRoute[c.from] = c.route;
        for (const [j, w] of foot[c.from]!) if (c.dep - w > S[j]!) S[j] = c.dep - w;
      }
    }
    return { S, lastRoute };
  };

  /**
   * Earliest arrival at every platform when leaving the centre at `t` (forward scan), with the departure
   * time and line of the first vehicle taken from the centre.
   */
  const forward = (conns: Conn[], t: number) => {
    const E = new Float64Array(n).fill(Infinity);
    const startDep = new Float64Array(n).fill(Infinity); // Infinity = still in the centre, nothing boarded
    const startRoute = new Int32Array(n).fill(-1);
    const lastRoute = new Int32Array(n).fill(-1);
    for (const [i, w] of centreWalk) E[i] = t + w;
    const boarded = new Map<number, [number, number]>(); // trip → [first departure, first route]
    let lo = 0;
    while (lo < conns.length && conns[lo]!.dep < t) lo++;
    for (let k = lo; k < conns.length; k++) {
      const c = conns[k]!;
      let b = boarded.get(c.trip);
      if (!b) {
        if (c.from < 0) continue;
        const fromCentre = !Number.isFinite(startDep[c.from]!);
        if (E[c.from]! + (fromCentre ? 0 : TRANSFER_S) > c.dep) continue;
        b = fromCentre ? [c.dep, c.route] : [startDep[c.from]!, startRoute[c.from]!];
        boarded.set(c.trip, b);
      }
      if (c.to >= 0 && c.arr < E[c.to]!) {
        E[c.to] = c.arr;
        startDep[c.to] = b[0];
        startRoute[c.to] = b[1];
        lastRoute[c.to] = c.route;
        for (const [j, w] of foot[c.to]!)
          if (c.arr + w < E[j]!) {
            E[j] = c.arr + w;
            startDep[j] = b[0];
            startRoute[j] = b[1];
            lastRoute[j] = c.route;
          }
      }
    }
    return { E, startDep, lastRoute };
  };

  // Morning: fastest trip arriving in the morning window (deadline every 5 min).
  const toCentre = new Float64Array(n).fill(Infinity);
  const toCentreRoute = new Int32Array(n).fill(-1);
  for (let dl = w.arriveFrom * 60; dl <= w.arriveTo * 60; dl += 300) {
    const { S, lastRoute } = reverse(scen.morning, dl);
    for (let i = 0; i < n; i++) {
      if (S[i] === -Infinity) continue;
      const dur = dl - S[i]!;
      if (dur < toCentre[i]!) {
        toCentre[i] = dur;
        toCentreRoute[i] = lastRoute[i]!;
      }
    }
  }

  const night = (conns: Conn[]) => {
    const trips: Array<Map<number, NightTrip>> = platforms.map(() => new Map());
    for (const t of nightSlots(w)) {
      const { E, startDep, lastRoute } = forward(conns, t);
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(E[i]!) || !Number.isFinite(startDep[i]!)) continue;
        const dep = Math.round(startDep[i]! / 60);
        const prev = trips[i]!.get(dep);
        const arr = Math.round(E[i]! / 60);
        if (!prev || arr < prev[1]) trips[i]!.set(dep, [dep, arr, routeNames[lastRoute[i]!] ?? ""]);
      }
    }
    return trips.map((m) => pareto([...m.values()]));
  };
  const nw = night(scen.nightWeekday);
  const ne = night(scen.nightWeekend);

  const stops: StopTransit[] = platforms.map((p, i) => ({
    name: p.name,
    lat: +p.lat.toFixed(6),
    lng: +p.lng.toFixed(6),
    toCentre: Number.isFinite(toCentre[i]!) ? Math.round(toCentre[i]! / 60) : null,
    toCentreLines: toCentreRoute[i]! >= 0 && routeNames[toCentreRoute[i]!] ? [routeNames[toCentreRoute[i]!] as string] : [],
    night: { weekday: nw[i]!, weekend: ne[i]! },
  }));
  return { builtAt: now.toISOString(), windows: w, dates: { weekday: weekday.toISOString().slice(0, 10), weekend: friday.toISOString().slice(0, 10) }, stops };
}

// ---- Using the table for one listing ------------------------------------------------------------------

export interface TransitInfo {
  /** Door to centre on a weekday morning: walk to the stop + ride. */
  toCentreMin: number;
  walkMin: number;
  stop: string;
  lines: string[];
  night: { weekday: NightSummary; weekend: NightSummary };
}

/** Trips worth taking: drop any that a later departure beats (arrives no later). */
export function pareto(trips: NightTrip[]): NightTrip[] {
  const sorted = [...trips].sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const out: NightTrip[] = [];
  let bestArr = Infinity;
  for (const t of sorted) {
    if (t[1] < bestArr) {
      out.push(t);
      bestArr = t[1];
    }
  }
  return out.reverse();
}

export interface NightSummary {
  /** Start of the night window ("22:00"). */
  from: string;
  /** No wait longer than an hour in the night window. */
  allNight: boolean;
  /** Longest gap between departures from the centre (minutes). */
  maxGapMin: number | null;
  /** Typical gap between departures from the centre in the deep night, midnight to half an hour before the end (minutes). */
  intervalMin: number | null;
  /** Typical door-to-door ride at night (minutes). */
  rideMin: number | null;
  /** Departure from the centre before the longest gap, and the next one after it ("HH:MM"). */
  lastDep: string | null;
  nextDep: string | null;
  /** Lines arriving at the stop in the deep night (00:30 to half an hour before the end). */
  lines: string[];
}

const hhmm = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

export function summarizeNight(trips: NightTrip[], gapLimit = 60, w: TransitWindows = DEFAULT_WINDOWS): NightSummary {
  const from = w.nightFrom;
  const to = w.nightTo;
  const deepFrom = Math.max(from, 24 * 60);
  const deepTo = to - 30;
  const deps = trips.filter((t) => t[0] >= from - 30 && t[0] <= to + 30);
  if (!deps.length) return { from: hhmm(from), allNight: false, maxGapMin: null, intervalMin: null, rideMin: null, lastDep: null, nextDep: null, lines: [] };
  const rides = deps.map((t) => t[1] - t[0]).sort((a, b) => a - b);
  // Gaps inside the night window, including before the first and after the last departure.
  const points = [from, ...deps.map((t) => Math.min(Math.max(t[0], from), to)), to];
  let maxGap = 0;
  let gapAt = -1;
  for (let k = 0; k + 1 < points.length; k++) {
    const g = points[k + 1]! - points[k]!;
    if (g > maxGap) {
      maxGap = g;
      gapAt = k;
    }
  }
  const before = gapAt > 0 ? deps[gapAt - 1] : undefined;
  const after = deps[gapAt];
  const lines = [...new Set(deps.filter((t) => t[0] >= deepFrom + 30 && t[0] <= deepTo).map((t) => t[2]).filter(Boolean))].sort((a, b) => a.localeCompare(b, "cs", { numeric: true }));
  // Departures within 5 minutes of each other (two night lines leaving together) count as one.
  const deep: number[] = [];
  for (const t of deps) if (t[0] >= deepFrom && t[0] <= deepTo && !(deep.length && t[0] - deep[deep.length - 1]! < 5)) deep.push(t[0]);
  const gaps = deep.slice(1).map((d, k) => d - deep[k]!).sort((a, b) => a - b);
  return {
    from: hhmm(from),
    allNight: maxGap <= gapLimit,
    maxGapMin: maxGap,
    intervalMin: gaps.length ? gaps[Math.floor(gaps.length / 2)]! : null,
    rideMin: rides[Math.floor(rides.length / 2)] ?? null,
    lastDep: maxGap > gapLimit && before ? hhmm(before[0]) : null,
    nextDep: maxGap > gapLimit && after && after[0] > (before?.[0] ?? -1) ? hhmm(after[0]) : null,
    lines,
  };
}

/** Just the weekday-morning door-to-centre time (walk + ride) from a point, for lists; null when no stop is in reach. */
export function toCentreFor(table: TransitTable | null, at: GeoPoint, maxWalkM = 1500): { min: number; walkMin: number; stop: string } | null {
  if (!table) return null;
  let best: { min: number; walkMin: number; stop: string } | null = null;
  for (const s of table.stops) {
    if (s.toCentre == null) continue;
    const d = distanceKm(at, s) * 1000;
    if (d > maxWalkM) continue;
    const walk = walkMinutes(d);
    if (!best || walk + s.toCentre < best.min) best = { min: walk + s.toCentre, walkMin: walk, stop: s.name };
  }
  return best;
}

/** Best stop within reach of a point: walk + ride, and the night picture through that stop. */
export function transitFor(table: TransitTable | null, at: GeoPoint, maxWalkM = 1500): TransitInfo | null {
  if (!table) return null;
  let best: { s: StopTransit; walk: number; total: number } | null = null;
  const nearby: Array<{ s: StopTransit; walk: number }> = [];
  for (const s of table.stops) {
    const d = distanceKm(at, s) * 1000;
    if (d > maxWalkM) continue;
    const walk = walkMinutes(d);
    nearby.push({ s, walk });
    if (s.toCentre == null) continue;
    const total = walk + s.toCentre;
    if (!best || total < best.total) best = { s, walk, total };
  }
  if (!best && !nearby.length) return null;
  // At night: every trip from the nearby stops (walk home added), keeping the ones worth taking.
  const nightFor = (kind: "weekday" | "weekend") =>
    summarizeNight(pareto(nearby.filter((x) => x.walk <= 15).flatMap(({ s, walk }) => s.night[kind].map((t): NightTrip => [t[0], t[1] + walk, t[2]]))), 60, table.windows ?? DEFAULT_WINDOWS);
  if (!best) return null;
  return { toCentreMin: best.total, walkMin: best.walk, stop: best.s.name, lines: best.s.toCentreLines, night: { weekday: nightFor("weekday"), weekend: nightFor("weekend") } };
}

export function nightText(n: TransitInfo["night"]): string {
  const one = (s: NightSummary) => {
    if (s.rideMin == null) return `po ${s.from} z centra nic nejede`;
    if (s.allNight) return `jezdí celou noc${s.lines.length ? ` (${s.lines.slice(0, 3).join(", ")})` : ""}${s.intervalMin ? `, z centra zhruba každých ${s.intervalMin} min` : ""}, cesta ~${s.rideMin} min`;
    if (s.lastDep && s.nextDep) return `poslední spoj z centra ${s.lastDep}, další ${s.nextDep}`;
    if (s.lastDep) return `poslední spoj z centra ${s.lastDep}`;
    if (s.nextDep) return `v noci nic, první spoj z centra ${s.nextDep}`;
    return "v noci řídké spoje";
  };
  const w = one(n.weekday);
  const e = one(n.weekend);
  if (w === e) return w;
  const [a, b] = [n.weekday, n.weekend];
  // Both run all night: one line, with the weekend interval only when it differs.
  if (a.allNight && b.allNight) {
    const lines = [...new Set([...a.lines, ...b.lines])].sort((x, y) => x.localeCompare(y, "cs", { numeric: true }));
    const iv = a.intervalMin && b.intervalMin && Math.abs(a.intervalMin - b.intervalMin) >= 10 ? `, z centra zhruba každých ${a.intervalMin} min (pá–so ${b.intervalMin} min)` : a.intervalMin ? `, z centra zhruba každých ${a.intervalMin} min` : "";
    return `jezdí celou noc${lines.length ? ` (${lines.slice(0, 3).join(", ")})` : ""}${iv}, cesta ~${a.rideMin} min`;
  }
  return `všední den ${w}; pá–so ${e}`;
}
