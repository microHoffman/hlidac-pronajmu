import { describe, expect, it } from "vitest";
import { Db } from "../src/db/db.ts";
import { emptyListing, type Listing } from "../src/domain/listing.ts";
import { SourceError } from "../src/http/client.ts";
import { formatListing } from "../src/notify/format.ts";
import { alertContext, median } from "../src/pipeline/context.ts";
import { isSameFlat, street } from "../src/pipeline/dedupe.ts";
import { ingest } from "../src/pipeline/ingest.ts";
import { isMeaningfulDrop } from "../src/pipeline/price.ts";
import { recheckAlerted } from "../src/pipeline/recheck.ts";
import type { Source } from "../src/sources/types.ts";
import { log, testProfile } from "./helpers.ts";

const profile = testProfile();
const base = (source: string, id: string, patch: Partial<Listing> = {}): Listing => ({
  ...emptyListing(source, id),
  url: `https://${source}.cz/${id}`,
  title: "Byt",
  disposition: "2+kk",
  areaM2: 52,
  rentCzk: 19000,
  address: "Kounicova 12, Brno - Veveří",
  city: "Brno",
  district: "Veveří",
  gps: { lat: 49.2031, lng: 16.5991 },
  ...patch,
});

describe("isSameFlat", () => {
  const a = base("sreality", "1");
  it("matches the same flat on another portal", () => {
    expect(isSameFlat(a, base("bezrealitky", "9", { areaM2: 53, rentCzk: 19500, address: "Kounicova, Brno", gps: null }))).toBe(true);
    expect(isSameFlat(a, base("idnes", "9", { address: null, gps: { lat: 49.2035, lng: 16.5995 }, areaM2: 52, rentCzk: 19000 }))).toBe(true);
    expect(isSameFlat(a, base("idnes", "9", { address: null, gps: null, contact: { phone: "+420 777 123 456" } }))).toBe(false);
    expect(isSameFlat({ ...a, contact: { phone: "777123456" } }, base("idnes", "9", { address: null, gps: null, contact: { phone: "+420 777 123 456" } }))).toBe(true);
  });
  it("does not merge different flats", () => {
    expect(isSameFlat(a, base("x", "2", { disposition: "2+1" }))).toBe(false);
    expect(isSameFlat(a, base("x", "2", { areaM2: 60 }))).toBe(false);
    expect(isSameFlat(a, base("x", "2", { rentCzk: 22000 }))).toBe(false);
    expect(isSameFlat(a, base("x", "2", { address: "Štefánikova 5, Brno", gps: { lat: 49.215, lng: 16.6 } }))).toBe(false);
    // Same district centroid and no street: not enough when area/rent are only close
    expect(isSameFlat(base("x", "1", { address: "Brno - Veveří", rentCzk: 19000 }), base("y", "2", { address: "Brno - Veveří", rentCzk: 19800 }))).toBe(false);
    // Far apart GPS wins over a matching street name
    expect(isSameFlat(a, base("x", "2", { gps: { lat: 49.25, lng: 16.6 } }))).toBe(false);
  });
  it("normalizes streets", () => {
    expect(street("Kounicova 12/3, Brno - Veveří")).toBe("kounicova");
    expect(street("třída Kpt. Jaroše 5, Brno")).toBe("kpt jarose");
    expect(street("Brno - Veveří")).toBeNull();
    expect(street("Bílovice nad Svitavou", "Bílovice nad Svitavou")).toBeNull();
  });
});

describe("price drops", () => {
  it("only meaningful drops", () => {
    expect(isMeaningfulDrop(20000, 19500)).toBe(true);
    expect(isMeaningfulDrop(20000, 19800)).toBe(false);
    expect(isMeaningfulDrop(10000, 9690)).toBe(true);
    expect(isMeaningfulDrop(20000, 21000)).toBe(false);
  });
});

const ctx = { http: { text: async () => "", json: async () => ({}) as never }, profile, log };
const src = (id: string, pages: Listing[][], detail?: Source["fetchDetail"]): Source => {
  let n = 0;
  return { id, label: id, schedule: { day: [5, 8], night: [20, 30] }, fetchLatest: async () => pages[Math.min(n++, pages.length - 1)] ?? [], fetchDetail: detail };
};

async function seeded(...ids: string[]) {
  const db = new Db(":memory:");
  for (const id of ids) db.updateSourceState(id, { seeded_at: "2026-01-01T00:00:00Z" });
  return db;
}

describe("duplicates in ingest", () => {
  it("alerts once per flat and links the copies", async () => {
    const db = await seeded("sreality", "bezrealitky");
    await ingest(src("sreality", [[base("sreality", "1")]]), ctx, db);
    db.pendingNotifications().forEach((p) => db.setNotifyStatus(p.id, "sent", new Date().toISOString()));
    const stats = await ingest(src("bezrealitky", [[base("bezrealitky", "7", { address: "Kounicova, Brno", gps: null, areaM2: 51 })]]), ctx, db);
    expect(stats).toMatchObject({ newItems: 1, alerts: 0, duplicates: 1 });
    const copy = db.getListing("bezrealitky", "7")!;
    expect(copy.notify_status).toBe("duplicate");
    const first = db.getStored(db.getListing("sreality", "1")!.id)!;
    expect(db.getStored(copy.id)!.groupId).toBe(first.groupId);
  });

  it("queues a price drop when a copy is cheaper, or the listing's price falls", async () => {
    const db = await seeded("sreality", "bezrealitky");
    const s = src("sreality", [[base("sreality", "1")], [base("sreality", "1", { rentCzk: 18000 })]]);
    await ingest(s, ctx, db);
    db.pendingNotifications().forEach((p) => db.setNotifyStatus(p.id, "sent", new Date().toISOString()));
    const again = await ingest(s, ctx, db);
    expect(again.priceDrops).toBe(1);
    const copy = await ingest(src("bezrealitky", [[base("bezrealitky", "7", { rentCzk: 17000, areaM2: 52, address: "Kounicova, Brno", gps: null })]]), ctx, db);
    expect(copy).toMatchObject({ duplicates: 1, priceDrops: 1 });
    const msgs = db.pendingOutbox();
    expect(msgs.map((m) => m.kind)).toEqual(["price_drop", "price_drop"]);
    expect(msgs[0]!.html.replace(/\u00a0/g, " ")).toContain("19 000 Kč → <b>18 000 Kč</b>");
    expect(db.priceHistory(db.getListing("sreality", "1")!.id).map((h) => h.rent_czk)).toEqual([19000, 18000]);
  });

  it("does not re-alert a copy of a flat the AI rejected, unless it is cheaper", async () => {
    const db = await seeded("ulovdomov", "realitify");
    await ingest(src("ulovdomov", [[base("ulovdomov", "1", { url: "https://www.ulovdomov.cz/inzerat/x/1" })]]), ctx, db, new Date(), { ai: true });
    const id = db.getListing("ulovdomov", "1")!.id;
    db.saveAi(id, { status: "done", verdict: "rejected", reasons: ["30 000 Kč s poplatky"], notifyStatus: "skipped" });
    const relay = await ingest(src("realitify", [[base("realitify", "u1", { url: "https://www.ulovdomov.cz/inzerat/x/1", address: null, gps: null })]]), ctx, db, new Date(), { ai: true });
    expect(relay).toMatchObject({ duplicates: 1, alerts: 0 });
    const cheaper = await ingest(src("realitify", [[base("realitify", "u2", { rentCzk: 17500, url: "https://www.realitify.cz/u2" })]]), ctx, db, new Date(), { ai: true });
    expect(cheaper).toMatchObject({ duplicates: 0, alerts: 1 });
  });

  it("does not hide a flat whose earlier copy was never alerted", async () => {
    const db = await seeded("sreality", "bezrealitky");
    await ingest(src("sreality", [[base("sreality", "1", { rentCzk: 40000 })]]), ctx, db); // rejected: too expensive
    const stats = await ingest(src("bezrealitky", [[base("bezrealitky", "7", { rentCzk: 39000 })]]), ctx, db);
    expect(stats.duplicates).toBe(0);
  });
});

describe("recheck", () => {
  it("marks removed listings and reports price drops", async () => {
    const db = await seeded("sreality");
    await ingest(src("sreality", [[base("sreality", "1"), base("sreality", "2", { areaM2: 70, rentCzk: 21000 })]]), ctx, db);
    db.pendingNotifications().forEach((p) => db.setNotifyStatus(p.id, "sent", new Date().toISOString()));
    const detail: Source["fetchDetail"] = async (l) => {
      if (l.sourceId === "2") throw new SourceError("http_error", "HTTP 404", { status: 404 });
      return { ...l, rentCzk: 17500 };
    };
    const r = await recheckAlerted(db, [src("sreality", [[]], detail)], ctx);
    expect(r).toEqual({ checked: 1, removed: 1, drops: 1 });
    expect(db.getStored(db.getListing("sreality", "2")!.id)!.removedAt).not.toBeNull();
    expect(await recheckAlerted(db, [src("sreality", [[]], detail)], ctx)).toEqual({ checked: 0, removed: 0, drops: 0 }); // not again within 12 h
  });
});

describe("alert context", () => {
  it("adds other copies, listing age and the district median", async () => {
    const db = await seeded("sreality", "bezrealitky");
    for (let i = 0; i < 8; i++) {
      db.insertListing(base("x", `m${i}`, { areaM2: 50, rentCzk: 15000 + i * 500, gps: null, address: `Ulice${i}` }), { verdict: "rejected", reasons: [], notifyStatus: "skipped", hasDetail: false, now: new Date().toISOString() });
    }
    await ingest(src("sreality", [[base("sreality", "1", { postedAt: "2026-11-01" })]]), ctx, db);
    const p = db.pendingNotifications()[0]!;
    const c = alertContext(db, p, new Date("2026-12-07"));
    expect(c.market).toMatchObject({ area: "Veveří", samples: 9 });
    expect(c.listedSince).toBe("2026-11-01");
    const text = formatListing(p.listing, p.verdict, p.reasons, profile.area.center, null, c).replace(/\u00a0/g, " ");
    expect(text).toMatch(/📊 365 Kč\/m² · \+\d+ % vs. medián Veveří/);
    expect(text).toContain("📅 Inzerováno od 1. 11. 2026");
    expect(median([1, 3, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });
  it("shows the upfront cost", () => {
    const text = formatListing(base("sreality", "1", { fees: { total: 3000 }, depositCzk: 38000, commissionCzk: 0 }), "candidate", [], profile.area.center).replace(/\u00a0/g, " ");
    expect(text).toContain("💳 Na začátek ≈ <b>60 000 Kč</b> (kauce + 1. měsíc)");
  });
});
