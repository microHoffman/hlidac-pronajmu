import type { Profile } from "../config/profile.ts";
import type { Listing } from "../domain/listing.ts";
import { placeOf } from "../geo/geocode.ts";
import { currentTransit } from "../geo/timetables.ts";
import { transitFor, type NightSummary, type TransitTable } from "../geo/transit.ts";

/**
 * When the profile requires a night connection: the reason this listing breaks it (nothing from the centre for
 * longer than nightMaxGapMin on both a weekday and a Friday night), or null. Computed from the timetables, so
 * it doesn't depend on the AI; only used when the street (or exact GPS) is known.
 */
export function nightConnectionProblem(l: Pick<Listing, "gps" | "geo">, p: Profile, table: TransitTable | null = currentTransit()): string | null {
  if (!p.nightConnectionRequired) return null;
  const place = placeOf(l);
  if (!place || place.precision === "area") return null;
  const t = transitFor(table, place.point);
  if (!t) return null;
  const gap = (s: NightSummary) => (s.rideMin == null ? Infinity : (s.maxGapMin ?? Infinity));
  if (gap(t.night.weekday) <= p.nightMaxGapMin || gap(t.night.weekend) <= p.nightMaxGapMin) return null;
  const s = t.night.weekend;
  if (s.lastDep && s.nextDep) return `V noci z centra nic nejede (i v pá: poslední ${s.lastDep}, další až ${s.nextDep})`;
  return "V noci z centra nic nejede";
}
