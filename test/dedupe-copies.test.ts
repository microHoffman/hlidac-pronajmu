import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { AiProvider } from "../src/ai/provider.ts";
import { buildSameFlatPrompt, contactSheet, pickPhotos } from "../src/ai/same-flat.ts";
import { Db } from "../src/db/db.ts";
import { emptyListing, type Listing } from "../src/domain/listing.ts";
import { settleCopies } from "../src/pipeline/ai-step.ts";
import { compareFlats, findCopies, textSimilarity } from "../src/pipeline/dedupe.ts";
import { hashPhoto, samePhoto, sharedPhotos, type PhotoHash } from "../src/pipeline/photos.ts";
import { log } from "./helpers.ts";

/** A synthetic "photo": blocks of random grey levels, smoothed (seeded, so tests are stable). */
async function photo(seed: number, w = 800, h = 600): Promise<Buffer> {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 255;
  const cells = Buffer.alloc(16 * 12 * 3);
  for (let i = 0; i < cells.length; i += 3) cells[i] = cells[i + 1] = cells[i + 2] = rnd();
  return sharp(cells, { raw: { width: 16, height: 12, channels: 3 } }).resize(w, h, { kernel: "cubic" }).jpeg({ quality: 90 }).toBuffer();
}

const hashOf = async (b: Buffer) => (await hashPhoto(new Uint8Array(b)))!;

describe("photo fingerprints", () => {
  it("recognise a resized, recompressed or cropped copy, and tell different photos apart", async () => {
    const orig = await photo(1);
    const h = await hashOf(orig);
    const smaller = await hashOf(await sharp(orig).resize(400, 300).jpeg({ quality: 60 }).toBuffer());
    const cropped = await hashOf(await sharp(orig).extract({ left: 30, top: 20, width: 740, height: 560 }).toBuffer()); // edges trimmed
    const other = await hashOf(await photo(2));
    expect(samePhoto(h, smaller)).toBe(true);
    expect(samePhoto(h, cropped)).toBe(true);
    expect(samePhoto(h, other)).toBe(false);
  });

  it("ignores blank pictures", async () => {
    const blank = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#ffffff" } }).png().toBuffer();
    expect(await hashPhoto(new Uint8Array(blank))).toBeNull();
    expect(await hashPhoto(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

const flat = (source: string, id: string, patch: Partial<Listing> = {}): Listing => ({
  ...emptyListing(source, id),
  url: `https://${source}.cz/${id}`,
  title: "Byt",
  disposition: "2+kk",
  areaM2: 47,
  rentCzk: 19500,
  ...patch,
});

describe("AI photo comparison input", () => {
  it("puts each listing's photos into one picture, so the AI can't mix up whose photo is whose", async () => {
    const imgs = await Promise.all([1, 2].map(async (s) => ({ bytes: new Uint8Array(await photo(s, 750, 1000)), contentType: "image/jpeg" })));
    const sheet = (await contactSheet([...imgs, { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" }]))!;
    expect(sheet.count).toBe(2);
    expect(await sharp(sheet.image.bytes).metadata()).toMatchObject({ width: 512 * 2 + 16, height: 512 });
    const grid = (await contactSheet([...imgs, ...imgs]))!;
    expect(await sharp(grid.image.bytes).metadata()).toMatchObject({ width: 512 * 3 + 32, height: 512 * 2 + 16 }); // 3 per row
    expect(await contactSheet([])).toBeNull();
    const l = emptyListing("x", "1");
    expect(buildSameFlatPrompt(l, l, 2, 1)).toContain("the FIRST image holds only listing A's photos, the SECOND only listing B's");
    expect(buildSameFlatPrompt(l, l, 0, 3)).toContain("one image, holding only listing B's photos");
    expect(buildSameFlatPrompt(l, l, 6, 6, 2)).toContain("The first 2 photos of A and of B are in the same order");
  });

  it("shows the most alike photos first, side by side, and fills up with the rest of the gallery", async () => {
    const h = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 9].map(async (s) => hashOf(await photo(s))));
    const p = (name: string, hash: PhotoHash | null) => ({ name, hash });
    // A's gallery: own rooms first, the shared kitchen (7) and bathroom (8) later; B starts with the bathroom.
    const a = [p("a1", h[0]!), p("a2", h[1]!), p("a2-again", h[1]!), p("a-kitchen", h[6]!), p("a-bath", h[7]!), p("a-blank", null)];
    const b = [p("b-bath", h[7]!), p("b1", h[2]!), p("b2", h[3]!), p("b-kitchen", h[6]!), p("b3", h[4]!), p("b4", h[5]!), p("b5", h[8]!)];
    const r = pickPhotos(a, b, 4);
    expect(r.pairs).toBe(2);
    expect(r.a.slice(0, 2).map((x) => x.hash)).toEqual(r.b.slice(0, 2).map((x) => x.hash)); // aligned pairs
    expect(r.a.map((x) => x.name)).toEqual([...r.a.slice(0, 2).map((x) => x.name), "a1", "a2"]); // the repeated a2 is left out
    expect(r.b).toHaveLength(4);
    expect(pickPhotos(a.slice(0, 2), b.slice(1, 3), 6)).toMatchObject({ pairs: 0 });
  });
});

describe("compareFlats with missing details", () => {
  let photos: PhotoHash[] = [];
  let others: PhotoHash[] = [];
  it("prepares photos", async () => {
    photos = await Promise.all([1, 2, 3].map(async (s) => hashOf(await photo(s))));
    others = await Promise.all([4, 5, 6].map(async (s) => hashOf(await photo(s))));
    expect(sharedPhotos(photos, others)).toBe(0);
  });

  it("matches by photos when a portal gives only a postcode and an approximate point (Bazoš)", () => {
    const sreality = flat("sreality", "1", { disposition: "3+kk", areaM2: 107, rentCzk: 20000, address: "Hlína", gps: { lat: 49.1136, lng: 16.4262 } });
    const bazos = flat("bazos", "2", { disposition: "3+kk", areaM2: 107, rentCzk: 20000, address: "664 91 Brno venkov", gps: { lat: 49.1051, lng: 16.3724 } });
    expect(compareFlats(sreality, bazos, photos, photos.slice(0, 2)).same).toBe("yes");
    expect(compareFlats(sreality, bazos, photos, others).same).toBe("maybe");
  });

  it("matches an e-mail alert without address by its photo and numbers", () => {
    const portal = flat("sreality", "1", { address: "Skácelova, Brno - Královo Pole", gps: { lat: 49.2222, lng: 16.5877 } });
    const mail = flat("email", "2", { address: null });
    expect(compareFlats(portal, mail, photos, [photos[0]!]).same).toBe("yes");
  });

  it("lets the AI decide when only street and price agree and the area differs a little", () => {
    const a = flat("realitify", "1", { disposition: "2+1", areaM2: 62, rentCzk: 15000, address: "Galandauerova, Brno – Královo Pole" });
    const b = flat("realitymix", "2", { disposition: "2+1", areaM2: 66, rentCzk: 15000, address: "Galandauerova, Brno-Královo Pole, Brno" });
    expect(compareFlats(a, b).same).toBe("maybe");
    expect(compareFlats(a, b, photos, photos).same).toBe("yes");
  });

  it("never merges clear contradictions, even with the same photos (new-build projects reuse them)", () => {
    expect(compareFlats(flat("x", "1"), flat("y", "2", { disposition: "3+kk" }), photos, photos).same).toBe("no");
    expect(compareFlats(flat("x", "1"), flat("y", "2", { areaM2: 60 }), photos, photos).same).toBe("no");
    expect(compareFlats(flat("x", "1"), flat("y", "2", { rentCzk: 23000 }), photos, photos).same).toBe("no");
    expect(compareFlats(flat("x", "1", { gps: { lat: 49.2, lng: 16.6 } }), flat("y", "2", { gps: { lat: 49.23, lng: 16.6 } }), photos, photos).same).toBe("no");
  });

  it("keeps flats on different streets apart even with a shared photo (one landlord, one kitchen photo)", () => {
    const masova = flat("realitify", "1", { disposition: "2+1", areaM2: 54, rentCzk: 20000, address: "Mášova, Brno - Veveří" });
    const tisnovska = flat("realitify", "2", { disposition: "2+1", areaM2: 56, rentCzk: 20000, address: "Tišnovská, Brno - Černá Pole" });
    expect(compareFlats(masova, tisnovska, [photos[0]!], [photos[0]!])).toMatchObject({ same: "no", hard: true });
    expect(compareFlats(masova, { ...tisnovska, address: "Mášova 3, Brno" }, photos, photos).same).toBe("yes");
  });

  it("does not chain two different flats together through a copy that resembles both", () => {
    const db = new Db(":memory:");
    const now = new Date().toISOString();
    const add = (l: Listing, h: PhotoHash[]) => {
      const id = db.insertListing(l, { verdict: "maybe", reasons: [], notifyStatus: "sent", hasDetail: true, now, aiStatus: "done" });
      db.savePhotoHashes(id, h, now);
      return id;
    };
    const a = add(flat("realitify", "1", { disposition: "2+1", areaM2: 54, rentCzk: 20000, address: "Mášova, Brno - Veveří" }), [photos[0]!, photos[1]!]);
    const b = add(flat("realitify", "2", { disposition: "2+1", areaM2: 56, rentCzk: 20000, address: "Tišnovská, Brno - Černá Pole" }), [photos[0]!, photos[1]!]);
    const mail = flat("email", "3", { disposition: "2+1", areaM2: 55, rentCzk: 20000, address: null });
    const found = findCopies(db, mail, new Date(), { hashes: [photos[0]!, photos[1]!] }).match!;
    expect(found.groupIds).toHaveLength(1);
    expect([a, b]).toContain(found.groupId);
  });

  it("matches the same description pasted on two portals", () => {
    const text = "Nabízíme k pronájmu světlý byt 2+kk po kompletní rekonstrukci v klidné části Králova Pole. Byt se nachází ve třetím patře cihlového domu s výtahem, má novou kuchyňskou linku s myčkou, koupelnu se sprchovým koutem a prostornou ložnici s vestavěnou skříní. K bytu náleží sklep. V blízkosti zastávka tramvaje, obchody i park. Volné ihned, vhodné pro pár.";
    expect(textSimilarity(text, `${text} Kontaktujte naši kancelář.`)).toBeGreaterThan(0.8);
    expect(textSimilarity(text, "Krátký text")).toBe(0);
    const a = flat("sreality", "1", { description: text, address: null });
    const b = flat("idnes", "2", { description: text, address: null });
    expect(compareFlats(a, b).same).toBe("yes");
  });
});

describe("AI check before judging", () => {
  const provider = (same: boolean, calls: { n: number }): AiProvider => ({
    name: "fake",
    run: async () => {
      calls.n++;
      return { json: { same_flat: same, confidence: 90, reason_cs: "Stejné fotky kuchyně" }, model: "fake", ms: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 };
    },
  });
  const store = (db: Db, l: Listing, status: "sent" | "pending") =>
    db.insertListing(l, { verdict: "maybe", reasons: [], notifyStatus: status, hasDetail: true, now: new Date().toISOString(), aiStatus: status === "pending" ? "pending" : "done" });

  it("marks a copy the AI recognises as a duplicate, and asks only once per pair", async () => {
    const db = new Db(":memory:");
    const sentId = store(db, flat("idnes", "1", { disposition: "2+1", areaM2: 50, rentCzk: 13000, address: "Sportovní, Zbýšov", gps: { lat: 49.1615, lng: 16.345 } }), "sent");
    const id = store(db, flat("bazos", "2", { disposition: "2+1", areaM2: 50, rentCzk: 13000, address: "664 11 Brno venkov", gps: { lat: 49.1561, lng: 16.3492 } }), "pending");
    const calls = { n: 0 };
    expect(await settleCopies({ db, provider: provider(true, calls), log }, db.getPending(id)!)).toBe(true);
    expect(db.getListing("bazos", "2")!.notify_status).toBe("duplicate");
    expect(db.getStored(id)!.groupId).toBe(db.getStored(sentId)!.groupId);
    expect(db.getDupeCheck(sentId, id)).toMatchObject({ same: true, confidence: 90 });
    expect(calls.n).toBe(1);
  });

  it("keeps the listing when the AI says they differ", async () => {
    const db = new Db(":memory:");
    store(db, flat("idnes", "1", { disposition: "2+1", areaM2: 50, rentCzk: 13000, address: "Sportovní, Zbýšov", gps: { lat: 49.1615, lng: 16.345 } }), "sent");
    const id = store(db, flat("bazos", "2", { disposition: "2+1", areaM2: 50, rentCzk: 13000, address: "664 11 Brno venkov", gps: { lat: 49.1561, lng: 16.3492 } }), "pending");
    const calls = { n: 0 };
    expect(await settleCopies({ db, provider: provider(false, calls), log }, db.getPending(id)!)).toBe(false);
    expect(await settleCopies({ db, provider: provider(false, calls), log }, db.getPending(id)!)).toBe(false);
    expect(calls.n).toBe(1);
    expect(db.getListing("bazos", "2")!.notify_status).toBe("pending");
  });

  it("holds back the second of two copies grouped while both waited, once the first was sent", async () => {
    // Merhautova on iDNES and ulovdomov, picked up 10 s apart: grouped at intake, both waiting for the AI.
    const db = new Db(":memory:");
    const now = new Date().toISOString();
    const opts = { verdict: "maybe" as const, reasons: [], notifyStatus: "pending" as const, hasDetail: true, now, aiStatus: "pending" as const };
    const a = db.insertListing(flat("ulovdomov", "1", { address: "Merhautova, Brno - Černá Pole" }), opts);
    const b = db.insertListing(flat("idnes", "2", { address: "Merhautova, Brno - Černá Pole" }), { ...opts, groupId: a });
    const calls = { n: 0 };
    // The first one judged goes ahead: its copy hasn't been sent and is still waiting.
    expect(await settleCopies({ db, provider: provider(true, calls), log }, db.getPending(b)!)).toBe(false);
    db.saveAi(b, { status: "done" });
    db.setNotifyStatus(b, "sent", now);
    // The other one is now a duplicate, though findCopies skips copies already in its own group.
    expect(await settleCopies({ db, provider: provider(true, calls), log }, db.getPending(a)!)).toBe(true);
    expect(db.getListing("ulovdomov", "1")!.notify_status).toBe("duplicate");
    expect(calls.n).toBe(0);
  });

  it("does not hold back a listing because of a copy still waiting for the AI", async () => {
    const db = new Db(":memory:");
    const first = store(db, flat("sreality", "1", { address: "Skácelova, Brno - Královo Pole" }), "pending");
    store(db, flat("ulovdomov", "2", { address: "Skácelova, Brno - Královo Pole" }), "pending");
    expect(await settleCopies({ db, provider: provider(true, { n: 0 }), log }, db.getPending(first)!)).toBe(false);
  });
});
