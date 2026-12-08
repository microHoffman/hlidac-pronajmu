import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as flatio from "../src/sources/flatio.ts";
import { SourceError, type HttpClient } from "../src/http/client.ts";
import { log, testProfile } from "./helpers.ts";

const file = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");

function fakeHttp(responses: Record<string, string>, calls: string[] = []): HttpClient {
  const pick = (url: string) => {
    calls.push(url);
    const key = Object.keys(responses).find((k) => url.includes(k));
    if (key == null) throw new Error(`no fake response for ${url}`);
    return responses[key]!;
  };
  return {
    async text(url) {
      return pick(url);
    },
    async json<T>(url: string) {
      return JSON.parse(pick(url)) as T;
    },
  };
}

const ctx = (responses: Record<string, string>, calls?: string[]) => ({ http: fakeHttp(responses, calls), profile: testProfile(), log });
// Every search page (1..3) is served the same fixture; the source must dedupe.
const SEARCH = { "/api/search-offers": file("flatio/lazy.json"), "/s/Brno": file("flatio/search.html") };

describe("flatio", () => {
  it("reads every search page plus its lazy-loaded offers", async () => {
    const calls: string[] = [];
    const list = await flatio.flatio.fetchLatest(ctx(SEARCH, calls));
    expect(calls).toEqual([
      "https://www.flatio.cz/s/Brno",
      "https://www.flatio.cz/api/search-offers?location=Brno&offersCount=88",
      "https://www.flatio.cz/s/Brno?page=2",
      "https://www.flatio.cz/api/search-offers?location=Brno&offersCount=88",
      "https://www.flatio.cz/s/Brno?page=3",
      "https://www.flatio.cz/api/search-offers?location=Brno&offersCount=88",
    ]);
    expect(list.length).toBe(14); // 8 server-rendered + 6 lazy (trimmed fixture), deduped across pages
    expect(new Set(list.map((l) => l.sourceId)).size).toBe(14);
    expect(list.every((l) => l.gps && l.rentCzk && l.areaM2 && l.furnished === "yes")).toBe(true);

    const l = list.find((x) => x.sourceId === "312")!;
    expect(l).toMatchObject({
      source: "flatio",
      url: "https://www.flatio.cz/pronajem/bytu/312-zidenice",
      title: "Byt č. 5 - 3 + kk",
      disposition: "3+kk",
      areaM2: 85,
      rentCzk: 26100,
      depositCzk: 0,
      city: "Brno",
      availableFrom: "2028-01-01",
      gps: { lat: 49.1962101, lng: 16.647127899999987 },
    });
    expect(l.fees.total).toBe(0);
    expect(l.fees.note).toContain("Včetně všech služeb");
    expect(l.images[0]).toMatch(/^https:\/\/app\.flatio\.com\/cdn\/upload\//);

    const room = list.find((x) => x.sourceId === "27477")!;
    expect(room.disposition).toBe("room");
    const lazy = list.find((x) => x.sourceId === "118818")!;
    expect(lazy).toMatchObject({ areaM2: 27, rentCzk: 19285, availableFrom: "2026-12-23", disposition: null });
  });

  it("merges the detail JSON-LD", async () => {
    const c = ctx({ ...SEARCH, "/pronajem/bytu/312-": file("flatio/detail.html") });
    const list = await flatio.flatio.fetchLatest(c);
    const d = await flatio.flatio.fetchDetail!(list.find((x) => x.sourceId === "312")!, c);
    expect(d).toMatchObject({
      disposition: "3+kk",
      areaM2: 85,
      floor: 2, // "3. nadzemní podlaží (2. patro)"
      rentCzk: 26100,
      depositCzk: 0,
      petsAllowed: false,
      furnished: "yes",
      city: "Brno",
      district: "Židenice",
      availableFrom: "2028-01-01",
    });
    expect(d.fees.total).toBe(0);
    expect(d.fees.note).toContain("v ceně");
    expect(d.description).toContain("Vančurova");
    expect(d.images.length).toBe(25);
  });

  it("reads a pets note instead of true/false", async () => {
    const withNote = (note: string) => file("flatio/detail.html").replace('"petsAllowed":false', `"petsAllowed":${JSON.stringify(note)}`);
    for (const [note, expected] of [["Zvířata povolena pouze po předchozí dohodě", null], ["Zvířata nejsou povolena", false]] as const) {
      const c = ctx({ ...SEARCH, "/pronajem/bytu/312-": withNote(note) });
      const list = await flatio.flatio.fetchLatest(c);
      const d = await flatio.flatio.fetchDetail!(list.find((x) => x.sourceId === "312")!, c);
      expect(d.petsAllowed).toBe(expected);
    }
  });

  it("throws schema_changed when the layout changes", async () => {
    const c = ctx({ "/s/Brno": "<html><body><div id='app'></div></body></html>" });
    await expect(flatio.flatio.fetchLatest(c)).rejects.toMatchObject({ outcome: "schema_changed" });
    await expect(flatio.flatio.fetchLatest(c)).rejects.toBeInstanceOf(SourceError);
    expect(() => flatio.parseLazy({ html: "x" })).toThrow(SourceError);
    const base = flatio.parseSearchPage(file("flatio/search.html")).cards[0]!.listing;
    expect(() => flatio.mergeDetail(base, "<html><body></body></html>")).toThrow(SourceError);
  });

  it("returns [] for an empty search", async () => {
    const c = ctx({ "/s/Brno": '<html><body><div id="searchResults" data-filter-offers-count="0"></div></body></html>' });
    expect(await flatio.flatio.fetchLatest(c)).toEqual([]);
  });
});
