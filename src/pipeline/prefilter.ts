import type { Profile } from "../config/profile.ts";
import { knownMonthlyTotal, type Listing } from "../domain/listing.ts";
import type { Verdict } from "../db/db.ts";
import { distanceKm } from "./geo.ts";

export interface PrefilterResult {
  verdict: Verdict;
  reasons: string[];
}

/**
 * Cheap check on clean, structured fields only. It rejects a listing only when a known value clearly
 * misses the profile (with tolerance); anything unknown keeps the listing as "maybe" for the AI / the user.
 */
export function prefilter(l: Listing, p: Profile): PrefilterResult {
  const rejected: string[] = [];
  const unsure: string[] = [];

  const d = l.disposition;
  if (d == null || d === "other" || d === "atypical") unsure.push(d ? `dispozice „${d}“ – ověřit` : "dispozice neuvedena");
  else if (!(p.dispositions as string[]).includes(d)) rejected.push(`dispozice ${d}`);

  if (l.areaM2 == null) unsure.push("plocha neuvedena");
  else if (l.areaM2 < p.minAreaM2 - p.areaToleranceM2) rejected.push(`${l.areaM2} m² < ${p.minAreaM2} m²`);

  const total = knownMonthlyTotal(l);
  const hardMax = p.maxTotalMonthlyCzk * (1 + p.priceTolerance);
  if (total == null) unsure.push("cena neuvedena");
  else if (total > hardMax) rejected.push(`${fmt(total)} Kč > ${fmt(p.maxTotalMonthlyCzk)} Kč`);

  if (l.gps) {
    const km = distanceKm(l.gps, p.area.center);
    if (km > p.area.maxDistanceKm) rejected.push(`${km.toFixed(0)} km od centra`);
  } else {
    unsure.push("poloha neuvedena");
  }

  if (rejected.length) return { verdict: "rejected", reasons: rejected };
  return { verdict: unsure.length ? "maybe" : "candidate", reasons: unsure };
}

function fmt(n: number): string {
  return Math.round(n).toLocaleString("cs-CZ");
}
