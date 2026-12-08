import type { Db, PendingNotification } from "../db/db.ts";
import { currentStops, nearestStops, type NearbyStop } from "../geo/stops.ts";
import { placeNote, placeOf } from "../geo/geocode.ts";
import { currentTransit } from "../geo/timetables.ts";
import { transitFor, type TransitInfo } from "../geo/transit.ts";

export interface AlertContext {
  /** Other copies of the same flat (other portals or re-posts). */
  alsoOn: Array<{ source: string; url: string }>;
  /** When the flat was first seen anywhere / first posted, if that was a while ago. */
  listedSince: string | null;
  /** Rent per m² compared with similar listings in the same district (or city). */
  market: { perM2: number; median: number; area: string; samples: number } | null;
  /** Nearest public-transport stop (and nearest tram/train stop if different), from GPS. */
  stops: NearbyStop[];
  /** Weekday-morning trip to the centre and night connections from it (GTFS timetables). */
  transit: TransitInfo | null;
  /** Set when the location was looked up from the address text (street or only neighbourhood). */
  placeNote: string | null;
}

const MIN_SAMPLES = 6;

export function alertContext(db: Db, p: PendingNotification, now = new Date()): AlertContext {
  const l = p.listing;
  const members = p.groupId != null ? db.groupMembers(p.groupId).filter((m) => m.id !== p.id) : [];
  const alsoOn = members.filter((m) => m.listing.url !== l.url).map((m) => ({ source: m.listing.source, url: m.listing.url }));

  const firstDates = [p.firstSeenAt, l.postedAt, ...members.map((m) => m.firstSeenAt), ...members.map((m) => m.listing.postedAt)]
    .filter((d): d is string => !!d && !Number.isNaN(new Date(d).getTime()))
    .sort();
  const first = firstDates[0] ?? null;
  const listedSince = first && now.getTime() - new Date(first).getTime() > 3 * 86_400_000 ? first : null;

  let market: AlertContext["market"] = null;
  if (l.rentCzk && l.areaM2 && l.areaM2 >= 15) {
    const since = new Date(now.getTime() - 90 * 86_400_000).toISOString();
    for (const where of [{ district: l.district }, { city: l.city }]) {
      const area = where.district ?? where.city;
      if (!area) continue;
      const samples = db.rentPerM2Samples(where, since);
      if (samples.length < MIN_SAMPLES) continue;
      market = { perM2: l.rentCzk / l.areaM2, median: median(samples), area, samples: samples.length };
      break;
    }
  }
  const place = placeOf(l);
  return {
    alsoOn,
    listedSince,
    market,
    // Nearest stops only when the street is known; a neighbourhood centre says nothing about the nearest stop.
    stops: place && place.precision !== "area" ? nearestStops(currentStops(), place.point) : [],
    transit: place ? transitFor(currentTransit(), place.point) : null,
    placeNote: placeNote(place),
  };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
