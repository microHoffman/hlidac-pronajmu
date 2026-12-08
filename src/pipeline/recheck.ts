import type { Db } from "../db/db.ts";
import { knownFees } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import type { Source, SourceContext } from "../sources/types.ts";
import { isMeaningfulDrop, queuePriceDrop } from "./price.ts";

const RECHECK_EVERY_H = 12;
const WATCH_DAYS = 45;

/**
 * Re-open listings you were alerted about (at most `limit` per run, each every ~12 h for 45 days):
 * a 404/410 marks the listing as removed, a lower price queues a "price dropped" message.
 * Failures other than "gone" are ignored here; the regular runs report source health.
 */
export async function recheckAlerted(db: Db, sources: Source[], ctx: SourceContext, limit = 4, now = new Date()): Promise<{ checked: number; removed: number; drops: number }> {
  const iso = now.toISOString();
  const byId = new Map(sources.map((s) => [s.id, s]));
  const queue = db.recheckQueue(limit, new Date(now.getTime() - RECHECK_EVERY_H * 3_600_000).toISOString(), new Date(now.getTime() - WATCH_DAYS * 86_400_000).toISOString());
  const out = { checked: 0, removed: 0, drops: 0 };
  for (const s of queue) {
    const source = byId.get(s.listing.source);
    if (!source?.fetchDetail) {
      db.markChecked(s.id, iso);
      continue;
    }
    try {
      const fresh = await source.fetchDetail(s.listing, ctx);
      out.checked++;
      db.markChecked(s.id, iso);
      // Portals swap photos; the old links start returning 404.
      if (fresh.images.length && JSON.stringify(fresh.images) !== JSON.stringify(s.listing.images)) db.setImages(s.id, fresh.images);
      const prev = db.updatePrice(s.id, fresh.rentCzk, knownFees(fresh.fees), iso);
      if (prev?.rent != null && fresh.rentCzk != null && isMeaningfulDrop(prev.rent, fresh.rentCzk)) {
        queuePriceDrop(db, s.id, fresh, prev.rent, fresh.rentCzk);
        out.drops++;
      }
    } catch (err) {
      const gone = err instanceof SourceError && (err.status === 404 || err.status === 410);
      db.markChecked(s.id, iso, gone);
      if (gone) out.removed++;
      else if (err instanceof SourceError && (err.outcome === "blocked" || err.outcome === "rate_limited")) break;
      ctx.log.debug({ id: s.id, err: (err as Error).message, gone }, "recheck");
    }
  }
  return out;
}
