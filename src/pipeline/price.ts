import type { Db } from "../db/db.ts";
import type { Listing } from "../domain/listing.ts";
import { esc, sourceLabel } from "../notify/format.ts";

/** A drop worth telling you about: at least 3 % or 500 Kč. */
export function isMeaningfulDrop(oldRent: number, newRent: number): boolean {
  return newRent < oldRent && (oldRent - newRent >= 500 || (oldRent - newRent) / oldRent >= 0.03);
}

const czk = (n: number) => `${Math.round(n).toLocaleString("cs-CZ")} Kč`;

/** Queue a "price dropped" message for a flat you were already alerted about. */
export function queuePriceDrop(db: Db, listingId: number, l: Listing, oldRent: number, newRent: number, note = ""): void {
  const head = [l.disposition, l.areaM2 ? `${l.areaM2} m²` : null, l.district ?? l.city].filter(Boolean).join(" · ");
  const pct = Math.round(((oldRent - newRent) / oldRent) * 100);
  db.enqueue({
    listingId,
    kind: "price_drop",
    url: l.url,
    html: `📉 <b>Zlevněno</b> ${esc(head)}\n${czk(oldRent)} → <b>${czk(newRent)}</b> (−${pct} %)${note ? `\n${esc(note)}` : ""}\n🔗 ${esc(sourceLabel(l.source))}`,
  });
}
