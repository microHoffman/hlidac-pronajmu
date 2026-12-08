import type { Geo, GeoPoint, Listing } from "../domain/listing.ts";
import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { distanceKm } from "../pipeline/geo.ts";

/**
 * Approximate location of listings that come without GPS (Facebook, Bazoš, e-mail alerts…), from the street
 * or neighbourhood they mention, via OpenStreetMap's public Nominatim service.
 *
 * Usage policy (https://operations.osmfoundation.org/policies/nominatim/): at most 1 request per second,
 * an identifying User-Agent, results cached. Only the street / neighbourhood / town text is sent.
 */
export const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const USER_AGENT = "hlidac-pronajmu/1.0 (personal, low-volume)";
const MIN_GAP_MS = 1100;
const MAX_KM = 45;
const PAUSE_MS = 3_600_000;

export interface PlaceText {
  street?: string | null;
  area?: string | null;
  town?: string | null;
}

export interface GeocodeCache {
  get(query: string): Geo | null | undefined;
  put(query: string, result: Geo | null): void;
}

export interface Geocoder {
  locate(place: PlaceText): Promise<Geo | null>;
}

const clean = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/\s+/g, " ")
    .replace(/^(ul\.|ulice)\s+/i, "")
    .replace(/\b(okres|okr\.)\s+/i, "")
    .trim();

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isCity = (s: string, city: string) => s.trim().toLowerCase() === city.toLowerCase();

/** With city Brno: "Brno - Židenice" / "Brno-Židenice" / "Brno – střed" → town Brno, area Židenice. */
export function splitTown(text: string, city: string): { town: string; area: string | null } {
  const m = new RegExp(`^(${escapeRe(city)})\\s*[-–]\\s*(.+)$`, "i").exec(text.trim());
  if (m && !/^venkov$/i.test(m[2]!.trim())) return { town: city, area: m[2]!.trim() };
  return { town: text.replace(/[-–]\s*venkov$/i, "").trim(), area: null };
}

/** Nominatim queries to try, most precise first. `city` is the profile's city, assumed when no town is given. */
export function queriesFor(p: PlaceText, city: string): Array<{ q: string; level: Geo["precision"]; label: string }> {
  let town = clean(p.town);
  let area = clean(p.area);
  let street = clean(p.street);
  if (town) {
    const s = splitTown(town, city);
    town = s.town;
    area ||= s.area ?? "";
  }
  // "Kounicova, Brno - Veveří" in one address field
  if (street.includes(",")) {
    const parts = street.split(",").map((x) => x.trim()).filter(Boolean);
    street = parts[0] ?? "";
    for (const part of parts.slice(1)) {
      const rest = clean(part.replace(/\b\d{3}\s?\d{2}\b/, ""));
      // postcodes, "okr. Brno-venkov", the town itself
      if (!rest || /^(okr\.?|okres)\s/i.test(part) || /venkov$/i.test(rest) || rest === town) continue;
      const s = splitTown(rest, city);
      if (!town) town = s.town;
      if (!area && s.area) area = s.area;
      else if (!area && s.town && s.town !== town) area = s.town;
    }
  }
  if (isCity(street, city) || street === town) street = "";
  if (street && splitTown(street, city).area) {
    area ||= splitTown(street, city).area ?? "";
    street = "";
  }
  const t = town || city;
  const out: Array<{ q: string; level: Geo["precision"]; label: string }> = [];
  if (street && /[a-zá-ž]{3}/i.test(street)) {
    const where = area || (isCity(t, city) ? "" : t);
    const label = where ? `${street}, ${where}` : street;
    // Some street names exist in several parts of a city: try with the neighbourhood first.
    if (area) out.push({ q: `${street}, ${area}, ${t}`, level: "street", label });
    out.push({ q: `${street}, ${t}`, level: "street", label });
  }
  if (area && !/^(střed|centrum|venkov)$/i.test(area)) out.push({ q: `${area}, ${t}`, level: "area", label: area });
  if (town && !isCity(town, city)) out.push({ q: town, level: "area", label: town });
  return out;
}

interface NominatimHit {
  lat: string;
  lon: string;
  place_rank?: number;
  name?: string;
}

export function createGeocoder(o: { cache: GeocodeCache; centre: GeoPoint; city: string; log: Logger; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }): Geocoder {
  const fetchImpl = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last = 0;
  let pausedUntil = 0;
  let chain: Promise<unknown> = Promise.resolve();

  const lookup = async (q: string): Promise<{ point: GeoPoint; rank: number } | null | "unavailable"> => {
    if (Date.now() < pausedUntil) return "unavailable";
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const c = o.centre;
    const params = new URLSearchParams({
      q,
      format: "jsonv2",
      limit: "1",
      countrycodes: "cz",
      "accept-language": "cs",
      viewbox: `${c.lng - 0.6},${c.lat + 0.4},${c.lng + 0.6},${c.lat - 0.4}`,
      bounded: "1",
    });
    try {
      const res = await fetchImpl(`${NOMINATIM_URL}?${params}`, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        pausedUntil = Date.now() + PAUSE_MS;
        o.log.warn({ status: res.status }, "address lookup (OpenStreetMap) refused; pausing for an hour");
        return "unavailable";
      }
      if (!res.ok) return null;
      const hits = (await res.json()) as NominatimHit[];
      const h = hits[0];
      if (!h) return null;
      const point = { lat: Number(h.lat), lng: Number(h.lon) };
      if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || distanceKm(point, c) > MAX_KM) return null;
      return { point, rank: h.place_rank ?? 0 };
    } catch (err) {
      o.log.warn({ err: (err as Error).message }, "address lookup failed");
      return "unavailable";
    }
  };

  const locate = async (place: PlaceText): Promise<Geo | null> => {
    for (const cand of queriesFor(place, o.city)) {
      const key = cand.q.toLowerCase();
      const cached = o.cache.get(key);
      if (cached !== undefined) {
        if (cached) return { ...cached, label: cand.label };
        continue;
      }
      const r = await lookup(cand.q);
      if (r === "unavailable") return null; // try again another time, don't cache
      // A street query that only matched a town or district is not street-level.
      const geo: Geo | null = r ? { ...r.point, precision: cand.level === "street" && r.rank >= 26 ? "street" : "area", label: cand.label } : null;
      o.cache.put(key, geo);
      if (geo) return geo;
    }
    return null;
  };

  // One lookup at a time, whoever calls.
  return {
    locate: (place) => {
      const run = chain.then(() => locate(place));
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

/** Where the listing is: GPS from the source, or an approximate looked-up location. */
export function placeOf(l: Pick<Listing, "gps" | "geo">): { point: GeoPoint; precision: "exact" | Geo["precision"]; label: string | null } | null {
  if (l.gps) return { point: l.gps, precision: "exact", label: null };
  if (l.geo) return { point: { lat: l.geo.lat, lng: l.geo.lng }, precision: l.geo.precision, label: l.geo.label };
  return null;
}

/** Note shown next to travel times based on a looked-up location. */
export function placeNote(p: ReturnType<typeof placeOf>): string | null {
  if (!p || p.precision === "exact") return null;
  return p.precision === "street" ? `poloha podle ulice ${p.label}` : `orientačně, poloha jen podle místa ${p.label}`;
}

/**
 * Look up recent listings that have no location yet: first the address the source gave, then what the AI
 * read in the text. Runs in the background (one request a second, cached). Returns how many were found.
 */
export async function backfillGeo(db: Db, geocoder: Geocoder, log: Logger, days = 14, limit = 200): Promise<number> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  let found = 0;
  for (const item of db.needingGeo(since, limit)) {
    const l = item.listing;
    let geo = await geocoder.locate({ street: l.address, area: l.district, town: l.city });
    if (!geo && item.aiLocation) geo = await geocoder.locate(item.aiLocation);
    if (geo) {
      db.setGeo(item.id, geo);
      found++;
    }
  }
  if (found) log.info({ found }, "looked up locations of listings without GPS");
  return found;
}
