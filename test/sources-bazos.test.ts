import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as bz from "../src/sources/bazos.ts";
import type { HttpClient } from "../src/http/client.ts";
import { log, testProfile } from "./helpers.ts";

const read = (name: string) => readFileSync(new URL(`./fixtures/bazos/${name}`, import.meta.url), "utf8");

function fakeHttp(pages: Record<string, string>, seen: string[] = []): HttpClient {
  return {
    async text(url) {
      seen.push(url);
      const key = Object.keys(pages).find((k) => url.includes(k));
      if (!key) throw new Error(`no fake response for ${url}`);
      return pages[key]!;
    },
    async json() {
      throw new Error("Bazoš has no JSON endpoints");
    },
  };
}

const ctx = (pages: Record<string, string>, seen?: string[]) => ({ http: fakeHttp(pages, seen), profile: testProfile(), log });

describe("bazos", () => {
  it("parses the RSS feed", async () => {
    const seen: string[] = [];
    const list = await bz.bazos.fetchLatest(ctx({ "rss.php": read("list.xml") }, seen));
    expect(seen).toEqual([bz.rssUrl({ postcode: "60200", radiusKm: 25 })]);
    expect(list.length).toBe(6);
    const l = list[0]!;
    expect(l).toMatchObject({
      source: "bazos",
      sourceId: "227443193",
      url: "https://reality.bazos.cz/inzerat/227443193/pronajem-bytu-11-31-m-brno-lesna-evc-02321.php",
      title: "Pronájem bytu 1+1 31 m², Brno - Lesná, ev.č. 02321",
      disposition: "1+1",
      areaM2: 31,
      rentCzk: 11000,
      postedAt: "2026-12-07T09:21:20.000Z",
      contact: null,
    });
    expect(l.images).toEqual(["https://www.bazos.cz/img/1/193/227443193.jpg"]);
    expect(l.description).toMatch(/^Ev\.č\. 02321\nHledáte/);

    const byId = (id: string) => list.find((x) => x.sourceId === id)!;
    expect(byId("227428739")).toMatchObject({ disposition: "4+kk", areaM2: 84, rentCzk: 26000 });
    expect(byId("227412879").disposition).toBe("room");
    // "3,5+1" is not a disposition we can map; the AI reads the text.
    expect(byId("227394992")).toMatchObject({ disposition: null, areaM2: 95, rentCzk: 17900 });
    expect(byId("227354864")).toMatchObject({ disposition: "2+kk", areaM2: 59 });
    expect(byId("227079449")).toMatchObject({ disposition: null, areaM2: null, rentCzk: null });
  });

  it("merges the ad page", async () => {
    const c = ctx({ "rss.php": read("list.xml"), "/inzerat/227443193/": read("detail.html") });
    const [first] = await bz.bazos.fetchLatest(c);
    const d = await bz.bazos.fetchDetail!(first!, c);
    expect(d.title).toBe("Pronájem bytu 1+1 31 m², Brno - Lesná, ev.č. 02321");
    expect(d.description).toContain("Podmínky pronájmu:\n- Dlouhodobý pronájem");
    expect(d.description).not.toMatch(/\n{3,}/);
    expect(d.images.length).toBeGreaterThan(1);
    expect(d.images[0]).toBe("https://www.bazos.cz/img/1/193/227443193.jpg");
    expect(d).toMatchObject({ gps: { lat: 49.227295, lng: 16.625233 }, city: "Brno", address: "638 00 Brno", rentCzk: 11000 });
    // Bazoš forbids automated contacting: name only, never a phone.
    expect(d.contact).toEqual({ name: "Petra Testová (Test reality)", phone: null, email: null });
  });

  it("returns [] for an empty feed and throws schema_changed on other formats", async () => {
    const empty = read("list.xml").replace(/<item>[\s\S]*<\/item>\s*/, "");
    expect(await bz.bazos.fetchLatest(ctx({ "rss.php": empty }))).toEqual([]);
    await expect(bz.bazos.fetchLatest(ctx({ "rss.php": "<html><body>Bazoš</body></html>" }))).rejects.toMatchObject({ outcome: "schema_changed" });
    const badLink = read("list.xml").replace(/inzerat\/227443193\//g, "x/");
    await expect(bz.bazos.fetchLatest(ctx({ "rss.php": badLink }))).rejects.toMatchObject({ outcome: "schema_changed" });
    const [first] = await bz.bazos.fetchLatest(ctx({ "rss.php": read("list.xml") }));
    expect(() => bz.mergeDetail(first!, "<html><body><p>nic</p></body></html>")).toThrow(/no title or description/);
  });

  it("reads disposition and area only when clearly stated", () => {
    expect(bz.dispositionFromText("Pronájem bytu 2 + kk, Brno")).toBe("2+kk");
    expect(bz.dispositionFromText("Pronájem garsoniéry Brno")).toBe("1+kk");
    expect(bz.dispositionFromText("Pronájem pokoje v bytě 3+1")).toBe("room");
    expect(bz.dispositionFromText("Pronájem dvoupokojového bytu")).toBeNull();
    expect(bz.dispositionFromText("Byt k pronájmu, 1 ložnice")).toBeNull();
    expect(bz.areaFromText("byt 52 m2, sklep")).toBe(52);
    expect(bz.areaFromText("byt 52,5 m² a terasa 12 m²")).toBeNull();
    expect(bz.priceFromText(" 15 500 Kč")).toBe(15500);
    expect(bz.priceFromText("Dohodou")).toBeNull();
  });
});
