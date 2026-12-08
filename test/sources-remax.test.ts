import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as remax from "../src/sources/remax.ts";
import { SourceError, type HttpClient } from "../src/http/client.ts";
import { log, testProfile } from "./helpers.ts";

const html = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");

function fakeHttp(responses: Record<string, string>): HttpClient {
  const pick = (url: string) => {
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

const ctx = (responses: Record<string, string>) => ({ http: fakeHttp(responses), profile: testProfile(), log });
const EMPTY = "<html><body><p>Zobrazujeme výsledky 1-0 z celkem 0 nalezených</p></body></html>";

describe("remax", () => {
  it("parses the list and skips rented offers", async () => {
    const list = await remax.remax.fetchLatest(ctx({ "/brno/": html("remax/list.html"), "/brno-venkov/": EMPTY }));
    expect(list.length).toBe(18); // 21 items, 3 already rented
    expect(list.every((l) => l.rentCzk != null)).toBe(true);
    const l = list.find((x) => x.sourceId === "454554")!;
    expect(l).toMatchObject({
      source: "remax",
      url: "https://www.remax-czech.cz/reality/detail/454554/pronajem-bytu-2-kk-v-osobnim-vlastnictvi-46-m2-brno",
      title: "Pronájem bytu 2+kk v osobním vlastnictví 46 m², Brno",
      disposition: "2+kk",
      areaM2: 46,
      rentCzk: 18500,
      city: "Brno",
      district: "Jundrov",
      address: "Nálepkova, Brno - Jundrov",
      contact: { kind: "agency" },
    });
    expect(l.gps!.lat).toBeCloseTo(49.2084, 4);
    expect(l.gps!.lng).toBeCloseTo(16.5527, 4);
    expect(l.images[0]).toMatch(/^https:\/\/mlsf\.remax-czech\.cz\//);
    expect(list.find((x) => x.sourceId === "454331")!.district).toBe("Brno-střed");
  });

  it("merges the detail", async () => {
    const c = ctx({ "/reality/detail/454554/": html("remax/detail.html"), "/brno/": html("remax/list.html"), "/brno-venkov/": EMPTY });
    const list = await remax.remax.fetchLatest(c);
    const d = await remax.remax.fetchDetail!(list.find((x) => x.sourceId === "454554")!, c);
    expect(d).toMatchObject({
      rentCzk: 18500,
      depositCzk: 21500,
      commissionCzk: 21500,
      floor: 0, // "Číslo podlaží: 1" = ground floor
      furnished: "yes",
      availableFrom: "2027-02-01",
      fees: { utilities: 3000, total: 3000, note: "+ 3.000,- energie, + provize RK" },
    });
    expect(d.description).toMatch(/^K dispozici od 1\. 2\. 2027\.\nExkluzivně/);
    expect(d.images.length).toBe(17);
    expect(d.images[0]).toBe("https://mlsf.remax-czech.cz/data//zs/454554/3697054.jpg");
    expect(d.contact).toEqual({ kind: "agency", agency: "RE/MAX Delux", name: "Petra Testová", phone: "+420 777 123 456", email: "makler@example.com" });
    expect(d.gps).toEqual(list.find((x) => x.sourceId === "454554")!.gps);
  });

  it("parses helpers", () => {
    expect(remax.parseDms(`49°11'51"N,16°36'0.36"E`)).toEqual({ lat: 49.1975, lng: 16.6001 });
    expect(remax.parseAddress("Mělčany, okres Brno-venkov")).toEqual({ address: "Mělčany", city: "Mělčany", district: null });
    expect(remax.parseAddress("ulice Pazourková, Kuřim")).toEqual({ address: "Pazourková, Kuřim", city: "Kuřim", district: null });
  });

  it("returns [] for an empty district and throws schema_changed on a changed page", async () => {
    expect(remax.parseList(EMPTY)).toEqual([]);
    const c = ctx({ "/brno/": "<html><body><div class='new-layout'></div></body></html>" });
    await expect(remax.remax.fetchLatest(c)).rejects.toMatchObject({ outcome: "schema_changed" });
    const base = remax.parseList(html("remax/list.html"))[0]!;
    expect(() => remax.mergeDetail(base, "<html><body></body></html>")).toThrow(SourceError);
  });
});
