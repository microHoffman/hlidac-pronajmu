import type { Db } from "../db/db.ts";
import { knownFees, type Listing } from "../domain/listing.ts";
import { findCopies } from "./dedupe.ts";
import { hashPhotos, type PhotoHash } from "./photos.ts";
import { isMeaningfulDrop, queuePriceDrop } from "./price.ts";
import type { HealthChange, RunResult } from "../health/health.ts";
import { recordRun } from "../health/health.ts";
import { SourceError } from "../http/client.ts";
import type { Source, SourceContext } from "../sources/types.ts";
import { prefilter } from "./prefilter.ts";

export interface IngestStats {
  items: number;
  newItems: number;
  alerts: number;
  detailAttempts: number;
  detailErrors: number;
  duplicates: number;
  priceDrops: number;
  seeded: boolean;
}

/**
 * Fetch the newest listings of one source and store the new ones.
 * On the very first successful run the source is "seeded": listings are stored without alerting.
 */
export interface IngestOptions {
  /** Queue new non-rejected listings for the AI before alerting. */
  ai?: boolean;
  /** Fingerprint photos for duplicate matching (default on; tests turn it off to stay offline). */
  photos?: boolean;
}

export async function ingest(source: Source, ctx: SourceContext, db: Db, now = new Date(), opts: IngestOptions = {}): Promise<IngestStats> {
  const iso = now.toISOString();
  const latest = await source.fetchLatest(ctx);
  const seeding = !db.sourceState(source.id).seeded_at;
  const stats: IngestStats = { items: latest.length, newItems: 0, alerts: 0, detailAttempts: 0, detailErrors: 0, duplicates: 0, priceDrops: 0, seeded: seeding };
  const seen = new Set<string>();

  for (const item of latest) {
    if (seen.has(item.sourceId)) continue;
    seen.add(item.sourceId);
    const existing = db.getListing(source.id, item.sourceId);
    if (existing) {
      const prev = db.touchListing(existing, item.rentCzk, iso, knownFees(item.fees));
      if (prev?.rent != null && item.rentCzk != null && existing.notify_status === "sent" && isMeaningfulDrop(prev.rent, item.rentCzk)) {
        queuePriceDrop(db, existing.id, { ...item }, prev.rent, item.rentCzk);
        stats.priceDrops++;
      }
      continue;
    }
    stats.newItems++;
    let listing: Listing = item;
    let verdict = prefilter(listing, ctx.profile);
    let hasDetail = false;
    // Details cost an extra request each, so fetch them only for listings that may be interesting,
    // and not while seeding (hundreds of old listings).
    if (!seeding && verdict.verdict !== "rejected" && source.fetchDetail) {
      stats.detailAttempts++;
      try {
        listing = await source.fetchDetail(item, ctx);
        hasDetail = true;
        verdict = prefilter(listing, ctx.profile);
      } catch (err) {
        if (err instanceof SourceError && (err.outcome === "blocked" || err.outcome === "rate_limited")) throw err;
        stats.detailErrors++;
        ctx.log.warn({ source: source.id, id: item.sourceId, err: (err as Error).message }, "detail fetch failed; keeping list data");
      }
    }
    // Photos of listings that may be alerted, to recognise the same flat on other portals.
    const hashes: PhotoHash[] | null = !seeding && verdict.verdict !== "rejected" && opts.photos !== false && listing.images.length ? await hashPhotos(listing.images) : null;
    // Another copy of a flat you were already alerted about: keep it in the group, don't alert twice.
    const dup = findCopies(db, listing, now, { hashes: hashes ?? undefined }).match;
    let notifyStatus: "seeded" | "skipped" | "pending" | "duplicate" = seeding ? "seeded" : verdict.verdict === "rejected" ? "skipped" : "pending";
    if (notifyStatus === "pending" && dup?.alerted) {
      notifyStatus = "duplicate";
      stats.duplicates++;
      const alertedRents = dup.members.filter((m) => m.notifyStatus === "sent" && m.listing.rentCzk != null).map((m) => m.listing.rentCzk as number);
      const cheapest = alertedRents.length ? Math.min(...alertedRents) : null;
      if (cheapest != null && listing.rentCzk != null && isMeaningfulDrop(cheapest, listing.rentCzk)) {
        stats.priceDrops++;
        queuePriceDrop(db, dup.groupId, listing, cheapest, listing.rentCzk, `Stejný byt se objevil znovu (${listing.source}) s nižší cenou.`);
      }
    }
    // A copy of a flat the AI already turned down (usually with more details) is not alerted again,
    // unless this copy is meaningfully cheaper.
    if (notifyStatus === "pending" && dup && !dup.alerted && dup.aiRejected) {
      const cheaper = dup.aiRejectedRent != null && listing.rentCzk != null && isMeaningfulDrop(dup.aiRejectedRent, listing.rentCzk);
      if (!cheaper) {
        notifyStatus = "duplicate";
        stats.duplicates++;
      }
    }
    if (notifyStatus === "pending") stats.alerts++;
    const aiStatus = notifyStatus === "pending" ? (opts.ai ? "pending" : "off") : null;
    const groupId = dup ? db.mergeGroups(dup.groupIds) : null;
    const id = db.insertListing(listing, { verdict: verdict.verdict, reasons: verdict.reasons, notifyStatus, hasDetail, now: iso, aiStatus, groupId });
    if (hashes) db.savePhotoHashes(id, hashes, iso);
    if (dup) ctx.log.info({ id, source: source.id, group: groupId, why: dup.why, status: notifyStatus }, "same flat as an earlier listing");
  }

  if (seeding) db.updateSourceState(source.id, { seeded_at: iso });
  return stats;
}

/** Run one source end to end and record its health. */
export async function runSource(source: Source, ctx: SourceContext, db: Db, opts: IngestOptions = {}): Promise<{ result: RunResult; change: HealthChange | null; stats?: IngestStats }> {
  const started = new Date();
  let result: RunResult;
  let stats: IngestStats | undefined;
  try {
    stats = await ingest(source, ctx, db, started, opts);
    const allDetailsFailed = stats.detailAttempts >= 3 && stats.detailErrors === stats.detailAttempts;
    result = {
      outcome: stats.items === 0 && !source.quietOk ? "empty" : "ok",
      detail: `${stats.items} položek, ${stats.newItems} nových${stats.duplicates ? `, ${stats.duplicates} duplicit` : ""}${stats.seeded ? " (první načtení bez upozornění)" : ""}${stats.detailErrors ? `, ${stats.detailErrors} detailů selhalo` : ""}`,
      items: stats.items,
      newItems: stats.newItems,
    };
    if (allDetailsFailed) result = { ...result, outcome: "schema_changed", detail: `všechny detaily selhaly (${stats.detailErrors})` };
  } catch (err) {
    const e = err as Error;
    if (err instanceof SourceError) {
      result = { outcome: err.outcome, detail: e.message, items: 0, newItems: 0, retryAfterSec: err.retryAfterSec, sample: err.sample };
    } else {
      result = { outcome: "http_error", detail: `${e.name}: ${e.message}`, items: 0, newItems: 0 };
    }
    ctx.log.warn({ source: source.id, outcome: result.outcome, err: e.message }, "source run failed");
  }
  const change = recordRun(db, source.id, started, result);
  ctx.log.info({ source: source.id, outcome: result.outcome, detail: result.detail }, "source run");
  return { result, change, stats };
}
