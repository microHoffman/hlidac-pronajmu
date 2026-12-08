import type { Db } from "../db/db.ts";
import { hashPhotos } from "./photos.ts";

/** Listings this recent can still be matched as copies (same window as duplicate matching). */
const WINDOW_DAYS = 60;

/**
 * Fingerprint the photos of stored listings that have none yet (first loads of a source, listings whose photos
 * were replaced), newest first, a few at a time. Returns how many listings were done.
 */
export async function hashBacklog(db: Db, limit: number, now = new Date(), concurrency = 1): Promise<number> {
  const todo = db.unhashed(new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString(), limit);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const s = todo[next++]!;
      db.savePhotoHashes(s.id, await hashPhotos(s.listing.images), new Date().toISOString());
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return todo.length;
}
