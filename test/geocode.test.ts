import { describe, expect, it } from "vitest";
import type { Geo } from "../src/domain/listing.ts";
import { createGeocoder, placeNote, placeOf, queriesFor } from "../src/geo/geocode.ts";
import { log } from "./helpers.ts";

const centre = { lat: 49.1951, lng: 16.6084 };

describe("address queries", () => {
  it("builds street, neighbourhood and town queries", () => {
    expect(queriesFor({ street: "Kounicova 12", area: "Veveří", town: "Brno" }, "Brno").map((q) => q.q)).toEqual(["Kounicova 12, Veveří, Brno", "Kounicova 12, Brno", "Veveří, Brno"]);
    expect(queriesFor({ street: "Kounicova, Brno - Veveří" }, "Brno")).toEqual([
      { q: "Kounicova, Veveří, Brno", level: "street", label: "Kounicova, Veveří" },
      { q: "Kounicova, Brno", level: "street", label: "Kounicova, Veveří" },
      { q: "Veveří, Brno", level: "area", label: "Veveří" },
    ]);
    expect(queriesFor({ town: "Brno - Židenice" }, "Brno").map((q) => q.q)).toEqual(["Židenice, Brno"]);
    expect(queriesFor({ street: "ul. Nádražní", town: "Kuřim" }, "Brno").map((q) => q.q)).toEqual(["Nádražní, Kuřim", "Kuřim"]);
    expect(queriesFor({ street: "Nádražní", town: "Kuřim" }, "Brno")[0]?.label).toBe("Nádražní, Kuřim");
  });

  it("handles towns around Brno", () => {
    expect(queriesFor({ street: "Moravany, okr. Brno-venkov", town: "Moravany" }, "Brno").map((q) => q.q)).toEqual(["Moravany"]);
    expect(queriesFor({ street: "Mokrá, Mokrá-Horákov, okr. Brno-venkov", town: "Mokrá-Horákov" }, "Brno")).toEqual([
      { q: "Mokrá, Mokrá-Horákov", level: "street", label: "Mokrá, Mokrá-Horákov" },
      { q: "Mokrá-Horákov", level: "area", label: "Mokrá-Horákov" },
    ]);
    expect(queriesFor({ street: "Palackého 5, 664 34 Kuřim" }, "Brno").map((q) => q.q)).toEqual(["Palackého 5, Kuřim", "Kuřim"]);
  });

  it("asks nothing for just Brno or the centre", () => {
    expect(queriesFor({ town: "Brno" }, "Brno")).toEqual([]);
    expect(queriesFor({ area: "centrum", town: "Brno" }, "Brno")).toEqual([]);
    expect(queriesFor({ town: "Brno-venkov" }, "Brno")).toEqual([]);
  });
});

function fakeNominatim(answers: Record<string, unknown[] | number>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const q = new URL(String(url)).searchParams.get("q") ?? "";
    calls.push(q);
    expect((init?.headers as Record<string, string>)["User-Agent"]).toMatch(/hlidac-pronajmu/);
    const a = answers[q] ?? [];
    return typeof a === "number" ? new Response("no", { status: a }) : Response.json(a);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function memoryCache() {
  const m = new Map<string, Geo | null>();
  return { m, cache: { get: (q: string) => m.get(q), put: (q: string, r: Geo | null) => void m.set(q, r) } };
}

describe("geocoder", () => {
  it("finds a street, caches it and waits between requests", async () => {
    const { calls, fetchImpl } = fakeNominatim({ "Kounicova, Brno": [{ lat: "49.2060", lon: "16.6010", place_rank: 26 }] });
    const { cache } = memoryCache();
    const waits: number[] = [];
    const g = createGeocoder({ cache, centre, city: "Brno", log, fetchImpl, sleep: async (ms) => void waits.push(ms) });
    const a = await g.locate({ street: "Kounicova", town: "Brno" });
    expect(a).toEqual({ lat: 49.206, lng: 16.601, precision: "street", label: "Kounicova" });
    await g.locate({ street: "Kounicova", town: "Brno" });
    expect(calls).toEqual(["Kounicova, Brno"]); // second time from the cache
    await g.locate({ street: "Neznámá", area: "Líšeň" });
    expect(calls).toEqual(["Kounicova, Brno", "Neznámá, Líšeň, Brno", "Neznámá, Brno", "Líšeň, Brno"]);
    expect(waits.length).toBeGreaterThanOrEqual(2);
  });

  it("falls back to the neighbourhood and marks it approximate", async () => {
    const { fetchImpl } = fakeNominatim({ "Líšeň, Brno": [{ lat: "49.2100", lon: "16.6870", place_rank: 18 }] });
    const g = createGeocoder({ cache: memoryCache().cache, centre, city: "Brno", log, fetchImpl, sleep: async () => {} });
    const geo = await g.locate({ street: "Neznámá", area: "Líšeň" });
    expect(geo).toMatchObject({ precision: "area", label: "Líšeň" });
    const place = placeOf({ gps: null, geo });
    expect(placeNote(place)).toBe("orientačně, poloha jen podle místa Líšeň");
  });

  it("ignores places far away and stops asking when refused", async () => {
    const { calls, fetchImpl } = fakeNominatim({ "Masarykova, Brno": [{ lat: "50.08", lon: "14.42", place_rank: 26 }], "Hlavní, Bystrc, Brno": 429 });
    const { m, cache } = memoryCache();
    const g = createGeocoder({ cache, centre, city: "Brno", log, fetchImpl, sleep: async () => {} });
    expect(await g.locate({ street: "Masarykova" })).toBeNull();
    expect(await g.locate({ street: "Hlavní", area: "Bystrc" })).toBeNull();
    expect(await g.locate({ street: "Jiná" })).toBeNull();
    expect(calls).toEqual(["Masarykova, Brno", "Hlavní, Bystrc, Brno"]); // paused after the 429
    expect(m.has("hlavní, bystrc, brno")).toBe(false); // refused lookups are not cached
  });

  it("prefers the source's GPS", () => {
    expect(placeOf({ gps: centre, geo: { lat: 1, lng: 2, precision: "street", label: "x" } })).toEqual({ point: centre, precision: "exact", label: null });
    expect(placeOf({ gps: null, geo: null })).toBeNull();
  });
});
