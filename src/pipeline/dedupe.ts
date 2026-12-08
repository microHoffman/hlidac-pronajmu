import type { Db, StoredListing } from "../db/db.ts";
import type { Listing } from "../domain/listing.ts";
import { distanceKm } from "./geo.ts";

/** How far back to look for another copy of the same flat. */
const WINDOW_DAYS = 60;

/**
 * Same flat on another portal (or re-posted on the same one)? Deliberately strict: a wrong merge would hide a
 * real flat, while a missed merge only costs one extra alert. Requires the same layout, area within 3 m²,
 * rent within 7 %, and either the same street or phone number, or a near-identical GPS point with near-identical
 * area and rent (portals sometimes put hidden addresses at a district's centre, so GPS alone is not enough).
 */
export function isSameFlat(a: Listing, b: Listing): boolean {
  // Aggregators (Realitify, Realingo…) relay the original portal's URL.
  if (a.url && a.url === b.url) return true;
  if (!a.disposition || a.disposition !== b.disposition) return false;
  if (a.areaM2 == null || b.areaM2 == null || Math.abs(a.areaM2 - b.areaM2) > 3) return false;
  if (a.rentCzk == null || b.rentCzk == null) return false;
  if (Math.abs(a.rentCzk - b.rentCzk) > 0.07 * Math.max(a.rentCzk, b.rentCzk)) return false;
  if (a.gps && b.gps) {
    const km = distanceKm(a.gps, b.gps);
    if (km > 1.5) return false; // clearly different places, whatever the street text says
    const nearIdentical = Math.abs(a.areaM2 - b.areaM2) <= 1 && Math.abs(a.rentCzk - b.rentCzk) <= 0.03 * Math.max(a.rentCzk, b.rentCzk);
    if (km <= 0.15 && nearIdentical) return true;
  }
  const sa = street(a.address, a.city, a.district);
  if (sa && sa === street(b.address, b.city, b.district)) return true;
  const pa = phone(a.contact?.phone);
  return !!pa && pa === phone(b.contact?.phone);
}

export interface DuplicateMatch {
  groupId: number;
  /** Another copy was already alerted (or is about to be). */
  alerted: boolean;
  /** Another copy was read by the AI and turned down; its cheapest rent. */
  aiRejectedRent: number | null;
  aiRejected: boolean;
  members: StoredListing[];
}

export function findDuplicate(db: Db, l: Listing, now = new Date()): DuplicateMatch | null {
  if (!l.disposition) return null; // free-text posts without a layout are left to the AI
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const candidates = l.disposition ? db.dupeCandidates(l.disposition, since) : [];
  const match = candidates.find((c) => !(c.listing.source === l.source && c.listing.sourceId === l.sourceId) && isSameFlat(l, c.listing));
  if (!match) return null;
  const members = db.groupMembers(match.groupId);
  const rejected = members.filter((m) => m.aiStatus === "done" && m.notifyStatus === "skipped");
  const rents = rejected.map((m) => m.listing.rentCzk).filter((r): r is number => r != null);
  return {
    groupId: match.groupId,
    alerted: members.some((m) => m.notifyStatus === "sent" || m.notifyStatus === "pending"),
    aiRejected: rejected.length > 0,
    aiRejectedRent: rents.length ? Math.min(...rents) : null,
    members,
  };
}

/** First part of the address ("Kounicova 12, Brno - Veveří" → "kounicova"), without diacritics and numbers. */
export function street(address: string | null | undefined, city?: string | null, district?: string | null): string | null {
  if (!address) return null;
  const first = address.split(",")[0] ?? "";
  if (/\s[-–]\s/.test(first)) return null; // "Brno - Veveří": city and district, no street
  const s = norm(first)
    .replace(/[0-9/]+[a-z]?\b/g, "")
    .replace(/\b(ul|ulice|tr|trida|nam|namesti)\.?\s/g, "")
    .replace(/[^a-z ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // A bare city or district name is not a street.
  if (!s || s.length < 4 || s.includes("brno") || s === norm(city ?? "") || s === norm(district ?? "")) return null;
  return s;
}

function norm(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}

function phone(p: string | null | undefined): string | null {
  const d = (p ?? "").replace(/\D/g, "");
  return d.length >= 9 ? d.slice(-9) : null;
}
