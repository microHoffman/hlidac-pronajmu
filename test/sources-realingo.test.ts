import { describe, expect, it } from "vitest";
import * as rg from "../src/sources/realingo.ts";
import type { HttpClient } from "../src/http/client.ts";
import { fixture, log, testProfile } from "./helpers.ts";

interface Body {
  operationName?: string;
  query?: string;
  variables?: Record<string, unknown>;
}

function fakeHttp(responses: Record<string, unknown>, bodies: Body[] = []): HttpClient {
  return {
    async text() {
      throw new Error("Realingo uses JSON only");
    },
    async json<T>(url: string, o?: { json?: unknown }) {
      const body = o?.json as Body;
      bodies.push(body);
      const r = responses[`${url}#${body.operationName}`];
      if (r === undefined) throw new Error(`no fake response for ${url}#${body.operationName}`);
      return r as T;
    },
  };
}

const API = "https://www.realingo.cz/graphql";
const ctx = (responses: Record<string, unknown>, bodies?: Body[]) => ({ http: fakeHttp(responses, bodies), profile: testProfile(), log });

describe("realingo", () => {
  it("searches newest flat rentals in the profile area and maps them", async () => {
    const bodies: Body[] = [];
    const list = await rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: fixture("realingo/list.json") }, bodies));
    const vars = bodies[0]!.variables!;
    expect(vars).toMatchObject({ purpose: "RENT", property: "FLAT", sort: "NEWEST", first: 40, skip: 0 });
    const bounds = vars.bounds as { northEast: { latitude: number }; southWest: { latitude: number } };
    expect(bounds.northEast.latitude).toBeGreaterThan(49.1951);
    expect(bounds.southWest.latitude).toBeLessThan(49.1951);
    expect(bodies[0]!.query).not.toMatch(/__schema|__type/);

    expect(list.length).toBe(6);
    const l = list[0]!;
    expect(l).toMatchObject({
      source: "realingo",
      sourceId: "24818537",
      url: "https://www.realingo.cz/pronajem/byt-2+kk-komarovska-brno-komarov/24818537",
      title: "Pronájem bytu 2+kk, 54 m², Komárovská, Brno - Komárov",
      disposition: "2+kk",
      areaM2: 54,
      rentCzk: 21500,
      address: "Komárovská, Brno - Komárov",
      city: "Brno",
      district: "Komárov",
      postedAt: "2026-12-05T09:02:36.740Z",
    });
    expect(l.gps?.lat).toBeCloseTo(49.1804, 3);
    expect(l.images[0]).toBe("https://www.realingo.cz/static/images/offer/cve/cvetqx1nup-1333x1000xd0b090.jpg");
    expect(l.images.length).toBe(10);

    const byId = (id: string) => list.find((x) => x.sourceId === id)!;
    expect(byId("24818286").disposition).toBe("1+1");
    expect(byId("24818181")).toMatchObject({ city: "Brno", district: "Židenice" });
    expect(byId("24817752")).toMatchObject({ disposition: "other", areaM2: null, city: "Břeclav" });
    expect(byId("24817619")).toMatchObject({ city: "Telnice", district: null });
    expect(byId("24817375").disposition).toBe("3+1");
  });

  it("merges the offer detail", async () => {
    const c = ctx({ [`${API}#SearchOffer`]: fixture("realingo/list.json"), [`${API}#OfferDetail`]: fixture("realingo/detail.json") });
    const [first] = await rg.realingo.fetchLatest(c);
    const d = await rg.realingo.fetchDetail!(first!, c);
    expect(d.description).toContain("Zálohy na energie a služby jsou ve výši 2.600 Kč");
    expect(d).toMatchObject({ furnished: "partly", floor: 2, availableFrom: "2027-02-01", rentCzk: 21500 });
    expect(d.fees).toEqual({ service: null, utilities: null, total: null, note: null });
    // Imported offer: the contact is on the original portal.
    expect(d.contact).toBeNull();
    expect((d.raw as { detail: { detail: { externalUrl: string } } }).detail.detail.externalUrl).toMatch(/^https:\/\/reality\.idnes\.cz\//);
  });

  it("maps fees and a native contact", async () => {
    const [first] = await rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: fixture("realingo/list.json") }));
    const detail = fixture("realingo/detail.json") as { data: { offer: { offer: { price: Record<string, unknown> }; detail: Record<string, unknown> } } };
    Object.assign(detail.data.offer.offer.price, { charges: 2600, energyCharges: 1500, energyChargesPerPerson: true, note: "+ elektřina" });
    detail.data.offer.detail.contact = { type: "PRIVATE", person: { name: "Petra Testová", phone: "+420 777 123 456" }, company: null };
    const d = rg.mergeDetail(first!, detail);
    expect(d.fees).toEqual({ service: 2600, utilities: 1500, total: null, note: "+ elektřina (energie za osobu)" });
    expect(d.contact).toEqual({ name: "Petra Testová", phone: "+420 777 123 456", email: null, agency: null, kind: "private" });
  });

  it("throws schema_changed on GraphQL errors or an unexpected shape", async () => {
    const errors = { errors: [{ message: 'Cannot query field "items" on type "OfferList".' }], data: null };
    await expect(rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: errors }))).rejects.toMatchObject({ outcome: "schema_changed" });
    await expect(rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: { data: { searchOffer: { list: [] } } } }))).rejects.toMatchObject({
      outcome: "schema_changed",
    });
  });

  it("returns [] for an empty result and skips locked offers", async () => {
    expect(await rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: { data: { searchOffer: { total: 0, items: [] } } } }))).toEqual([]);
    const locked = fixture("realingo/list.json") as { data: { searchOffer: { items: Array<{ isLocked: boolean }> } } };
    locked.data.searchOffer.items[0]!.isLocked = true;
    expect((await rg.realingo.fetchLatest(ctx({ [`${API}#SearchOffer`]: locked }))).length).toBe(5);
  });

  it("maps categories", () => {
    expect(rg.categoryToDisposition("FLAT1_KK")).toBe("1+kk");
    expect(rg.categoryToDisposition("FLAT41")).toBe("4+1");
    expect(rg.categoryToDisposition("FLAT6_AND_MORE")).toBe("6+");
    expect(rg.categoryToDisposition("HOUSE_FAMILY")).toBeNull();
  });
});
