import type { Db, StoredListing } from "../db/db.ts";
import type { GeoPoint, Listing } from "../domain/listing.ts";
import { distanceKm } from "./geo.ts";
import { sharedPhotos, type PhotoHash } from "./photos.ts";

/** How far back to look for another copy of the same flat. */
const WINDOW_DAYS = 60;

export type Same = "yes" | "maybe" | "no";

export interface Comparison {
  same: Same;
  /** Short reason, for logs and the regroup report. */
  why: string;
  /** For ranking uncertain candidates: higher = more likely the same flat. */
  score: number;
  /** A clear contradiction (another layout, area, rent, street or place): never in one group. */
  hard?: boolean;
}

/**
 * Same flat on another portal (or re-posted on the same one)?
 *
 * Portals leave out different details (Bazoš gives only a postcode and an approximate point, e-mail alerts
 * no address, areas differ by a few m²), so several kinds of evidence count:
 * - the same photos (strongest: agencies upload the same pictures everywhere),
 * - the same description text,
 * - the same street or phone with matching layout, area and rent,
 * - a near-identical GPS point with near-identical area and rent.
 * Clear contradictions (another layout, area or rent far apart, far-apart exact locations) rule a match out,
 * whatever else agrees: new-build projects reuse the same photos for different flats.
 * "maybe" means plausible but unproven; the AI step asks the AI to compare the two listings.
 */
export function compareFlats(a: Listing, b: Listing, ha: PhotoHash[] = [], hb: PhotoHash[] = []): Comparison {
  // Aggregators (Realitify, Realingo…) relay the original portal's URL.
  if (a.url && a.url === b.url) return { same: "yes", why: "stejný odkaz", score: 100 };

  if (a.disposition && b.disposition && a.disposition !== b.disposition) return no("jiná dispozice");
  const areaDiff = a.areaM2 != null && b.areaM2 != null ? Math.abs(a.areaM2 - b.areaM2) : null;
  if (areaDiff != null && areaDiff > Math.max(5, 0.1 * Math.max(a.areaM2!, b.areaM2!))) return no("jiná plocha");
  const rentRel = a.rentCzk != null && b.rentCzk != null ? Math.abs(a.rentCzk - b.rentCzk) / Math.max(a.rentCzk, b.rentCzk, 1) : null;
  if (rentRel != null && rentRel > 0.12) return no("jiný nájem");
  const pa = point(a);
  const pb = point(b);
  const km = pa && pb ? distanceKm(pa.p, pb.p) : null;
  if (km != null && km > (pa!.exact && pb!.exact ? 1.5 : 8)) return no("jinde");

  const photos = Math.min(sharedPhotos(ha, hb), sharedPhotos(hb, ha));
  const sa = street(a.address, a.city, a.district);
  const sb = street(b.address, b.city, b.district);
  // Two different streets: different flats, unless many photos agree (a corner house has two addresses).
  // One landlord may use the same kitchen photo for two flats, so one or two shared photos are not enough.
  if (sa && sb && sa !== sb && photos < 3) return no("jiná ulice");
  const text = textSimilarity(a.description, b.description);
  const streetSame = !!sa && sa === sb;
  const phoneSame = !!phone(a.contact?.phone) && phone(a.contact?.phone) === phone(b.contact?.phone);
  const sameLayout = !!a.disposition && a.disposition === b.disposition;
  const closeNumbers = sameLayout && areaDiff != null && areaDiff <= 3 && rentRel != null && rentRel <= 0.07;
  const nearIdentical = areaDiff != null && areaDiff <= 1 && rentRel != null && rentRel <= 0.03;

  if (photos >= 2) return { same: "yes", why: `${photos} stejné fotky`, score: 95 };
  if (photos === 1 && (closeNumbers || streetSame || phoneSame || text >= 0.5)) return { same: "yes", why: "stejná fotka a shodné údaje", score: 90 };
  if (text >= 0.6 && (closeNumbers || streetSame || phoneSame)) return { same: "yes", why: "stejný popis", score: 85 };
  if (closeNumbers && (streetSame || phoneSame)) return { same: "yes", why: streetSame ? "stejná ulice, plocha a cena" : "stejný telefon, plocha a cena", score: 80 };
  if (closeNumbers && km != null && km <= 0.15 && pa!.exact && pb!.exact && nearIdentical) return { same: "yes", why: "stejné místo, plocha a cena", score: 80 };

  // Plausible but unproven.
  const layoutOk = sameLayout || !a.disposition || !b.disposition;
  const rentOk = rentRel == null || rentRel <= 0.07;
  const near = km == null || km <= (pa!.exact && pb!.exact ? 0.5 : 5) || streetSame;
  if (photos === 1) return { same: "maybe", why: "jedna stejná fotka", score: 60 };
  if (text >= 0.3 && layoutOk) return { same: "maybe", why: "podobný popis", score: 50 + Math.round(text * 20) };
  if (layoutOk && rentOk && near && (areaDiff == null || areaDiff <= 5) && (closeNumbers || streetSame || phoneSame)) {
    return { same: "maybe", why: "shodné údaje, nejisté místo", score: 40 + (streetSame ? 10 : 0) + (closeNumbers ? 5 : 0) };
  }
  return { same: "no", why: "málo shod", score: 0, hard: false };
}

/** The strict yes/no of compareFlats, without photos. */
export function isSameFlat(a: Listing, b: Listing): boolean {
  return compareFlats(a, b).same === "yes";
}

const no = (why: string): Comparison => ({ same: "no", why, score: 0, hard: true });

/**
 * Whether two groups of listings must stay apart: some pair across them clearly contradicts (another layout,
 * street, area…), or the AI said they are different flats. Stops chains like A≈B, B≈C from merging A and C
 * when A and C are clearly different.
 */
export function groupsConflict(db: Db, a: StoredListing[], b: StoredListing[]): boolean {
  if (!a.length || !b.length) return false;
  const hashes = db.photoHashes([...a, ...b].map((m) => m.id));
  return a.some((x) =>
    b.some((y) => {
      const ai = db.getDupeCheck(x.id, y.id);
      if (ai && !ai.same && ai.confidence >= 75) return true;
      return compareFlats(x.listing, y.listing, hashes.get(x.id) ?? [], hashes.get(y.id) ?? []).hard === true;
    }),
  );
}

/** A listing's location: the source's GPS (exact, except Bazoš's approximate point) or a looked-up address. */
function point(l: Listing): { p: GeoPoint; exact: boolean } | null {
  if (l.gps) return { p: l.gps, exact: l.source !== "bazos" };
  if (l.geo) return { p: l.geo, exact: false };
  return null;
}

export interface DuplicateMatch {
  groupId: number;
  /** All groups this listing matches (more than one when it links copies not yet known to be the same). */
  groupIds: number[];
  /** Another copy was already alerted (or is about to be). */
  alerted: boolean;
  /** Another copy was read by the AI and turned down; its cheapest rent. */
  aiRejectedRent: number | null;
  aiRejected: boolean;
  members: StoredListing[];
  why: string;
}

export interface Candidates {
  match: DuplicateMatch | null;
  /** Plausible copies to let the AI compare, most likely first. */
  uncertain: Array<{ stored: StoredListing; why: string }>;
}

/**
 * Look for other copies of a listing among those seen in the last 60 days. `selfId` excludes the listing itself
 * (and treats its own group as the starting point) when it is already stored.
 */
export function findCopies(db: Db, l: Listing, now = new Date(), o: { hashes?: PhotoHash[]; selfId?: number } = {}): Candidates {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const candidates = db.dupeCandidates(l.disposition, since).filter((c) => c.id !== o.selfId && !(c.listing.source === l.source && c.listing.sourceId === l.sourceId));
  const hashes = db.photoHashes(candidates.map((c) => c.id));
  const own = o.hashes ?? (o.selfId != null ? (db.photoHashes([o.selfId]).get(o.selfId) ?? []) : []);
  const selfGroup = o.selfId != null ? db.getStored(o.selfId)?.groupId : undefined;
  const yes: Array<{ c: StoredListing; why: string; score: number }> = [];
  const maybe: Array<{ c: StoredListing; why: string; score: number }> = [];
  for (const c of candidates) {
    if (selfGroup != null && c.groupId === selfGroup) continue;
    const r = compareFlats(l, c.listing, own, hashes.get(c.id) ?? []);
    if (r.same === "yes") yes.push({ c, why: r.why, score: r.score });
    else if (r.same === "maybe") maybe.push({ c, why: r.why, score: r.score });
  }
  // Strongest match first; another matching group joins only if it doesn't clash with those already chosen.
  yes.sort((x, y) => y.score - x.score);
  const groupIds: number[] = [];
  const chosen: StoredListing[] = o.selfId != null && selfGroup != null ? db.groupMembers(selfGroup) : [];
  for (const y of yes) {
    if (groupIds.includes(y.c.groupId)) continue;
    const members = db.groupMembers(y.c.groupId);
    if (groupsConflict(db, chosen, members)) continue;
    groupIds.push(y.c.groupId);
    chosen.push(...members);
  }
  const uncertain = maybe
    .filter((m) => !groupIds.includes(m.c.groupId) && !yes.some((y) => y.c.groupId === m.c.groupId))
    .sort((x, y) => y.score - x.score)
    .filter((m, i, all) => all.findIndex((n) => n.c.groupId === m.c.groupId) === i)
    .map((m) => ({ stored: m.c, why: m.why }));
  if (!groupIds.length) return { match: null, uncertain };
  return { match: describeGroups(db, groupIds, o.selfId, yes[0]!.why), uncertain };
}

/** Backwards-compatible: the strict match only. */
export function findDuplicate(db: Db, l: Listing, now = new Date(), hashes?: PhotoHash[]): DuplicateMatch | null {
  return findCopies(db, l, now, { hashes }).match;
}

/** What the other copies in these groups went through. `selfId` is left out of the verdicts. */
export function describeGroups(db: Db, groupIds: number[], selfId: number | undefined, why: string): DuplicateMatch {
  const members = groupIds.flatMap((g) => db.groupMembers(g)).filter((m) => m.id !== selfId);
  const rejected = members.filter((m) => m.aiStatus === "done" && m.notifyStatus === "skipped");
  const rents = rejected.map((m) => m.listing.rentCzk).filter((r): r is number => r != null);
  return {
    groupId: Math.min(...groupIds),
    groupIds,
    // A copy still waiting for the AI doesn't count yet: whichever of the two is judged first is the one alerted.
    alerted: members.some((m) => m.notifyStatus === "sent" || (m.notifyStatus === "pending" && m.aiStatus !== "pending")),
    aiRejected: rejected.length > 0,
    aiRejectedRent: rents.length ? Math.min(...rents) : null,
    members,
    why,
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

/**
 * Share of three-word phrases two descriptions have in common (Jaccard), 0 when either is too short to tell.
 * Agencies paste the same text on every portal; e-mail alerts and short posts don't count.
 */
export function textSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const sa = shingles(a);
  const sb = shingles(b);
  if (sa.size < 25 || sb.size < 25) return 0;
  let common = 0;
  for (const s of sa) if (sb.has(s)) common++;
  return common / (sa.size + sb.size - common);
}

const shingleCache = new Map<string, Set<string>>();

function shingles(text: string | null | undefined): Set<string> {
  const key = text ?? "";
  const hit = shingleCache.get(key);
  if (hit) return hit;
  if (shingleCache.size > 5000) shingleCache.clear();
  const set = makeShingles(key);
  shingleCache.set(key, set);
  return set;
}

function makeShingles(text: string): Set<string> {
  const words = norm(text)
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length > 1);
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function norm(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}

function phone(p: string | null | undefined): string | null {
  const d = (p ?? "").replace(/\D/g, "");
  return d.length >= 9 ? d.slice(-9) : null;
}
