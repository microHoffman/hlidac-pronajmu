import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as idn from "../src/sources/idnes.ts";
import { SourceError, type HttpClient } from "../src/http/client.ts";
import { log, testProfile } from "./helpers.ts";

const html = (name: string) => readFileSync(new URL(`./fixtures/idnes/${name}`, import.meta.url), "utf8");

function fakeHttp(responses: Record<string, string>): HttpClient & { calls: string[] } {
  const calls: string[] = [];
  const pick = (url: string) => {
    calls.push(url);
    const key = Object.keys(responses).find((k) => url.includes(k));
    if (!key) throw new Error(`no fake response for ${url}`);
    return responses[key]!;
  };
  return {
    calls,
    async text(url) {
      return pick(url);
    },
    async json<T>(url: string) {
      return JSON.parse(pick(url)) as T;
    },
  };
}

const ctx = (http: HttpClient) => ({ http, profile: testProfile(), log });

describe("idnes", () => {
  it("parses both district list pages and skips ads / promo tiles", async () => {
    const http = fakeHttp({ "/s/pronajem/byty/brno-mesto/": html("list.html"), "/s/pronajem/byty/brno-venkov/": "<main><p>Nenašli jsme žádné inzeráty</p></main>" });
    const list = await idn.idnes.fetchLatest(ctx(http));
    expect(http.calls).toEqual(["https://reality.idnes.cz/s/pronajem/byty/brno-mesto/", "https://reality.idnes.cz/s/pronajem/byty/brno-venkov/"]);
    expect(list.length).toBe(12);
    const l = list[0]!;
    expect(l).toMatchObject({
      source: "idnes",
      sourceId: "6b1688a4d589d11eae0bad32",
      url: "https://reality.idnes.cz/detail/pronajem/byt/brno-svazna/6b1688a4d589d11eae0bad32/",
      title: "Pronájem bytu 4+1 78 m²",
      disposition: "4+1",
      areaM2: 78,
      rentCzk: 24990,
      address: "Svážná, Brno - Nový Lískovec",
      city: "Brno",
      district: "Nový Lískovec",
      contact: { agency: "REALYX - realitní kancelář" },
    });
    expect(list.every((x) => x.images.length === 1 && x.images[0]!.startsWith("https://"))).toBe(true);
    expect(new Set(list.map((x) => x.sourceId)).size).toBe(12);
  });

  it("merges the detail page", () => {
    const base = idn.parseList(html("list.html")).find((x) => x.sourceId === "6b1681edcc99494d30043457")!;
    const d = idn.mergeDetail(base, html("detail.html"));
    expect(d).toMatchObject({
      title: "Pronájem bytu 1+kk 31 m²",
      disposition: "1+kk",
      areaM2: 31,
      rentCzk: 18000,
      depositCzk: 21500,
      commissionCzk: 21500,
      floor: 0,
      furnished: "no",
      city: "Brno",
      district: "Komín",
      gps: { lat: 49.22175929, lng: 16.5560003 },
      contact: { name: "Petra Testová", phone: "+420 777 123 456", email: "makler@example.com", agency: "Testovací Reality", kind: "agency" },
    });
    expect(d.fees.note).toContain("3.500 Kč");
    expect(d.description).toMatch(/^Nabízíme Vám k pronájmu útulný byt 1\+kk/);
    expect(d.description).not.toContain("<");
    expect(d.images.length).toBe(7);
    expect(d.images.every((u) => /^https:\/\/.+\.jpg\?gt=r$/.test(u))).toBe(true);
    expect(d.availableFrom).toBeNull();
  });

  it("throws schema_changed when the layout changes", async () => {
    const http = fakeHttp({ "/s/pronajem/byty/": "<html><body><div class='new-results'>…</div></body></html>" });
    await expect(idn.idnes.fetchLatest(ctx(http))).rejects.toMatchObject({ outcome: "schema_changed" });
    const noCards = html("list.html").replaceAll("c-products__link", "c-products__anchor");
    expect(() => idn.parseList(noCards)).toThrow(SourceError);
    const base = idn.parseList(html("list.html"))[0]!;
    expect(() => idn.mergeDetail(base, "<html><body><h1>Nový vzhled</h1></body></html>")).toThrow(SourceError);
  });

  it("parses Czech values", () => {
    expect(idn.parseCzk("24\u200d\u00a0990\u200d\u00a0Kč/měsíc")).toBe(24990);
    expect(idn.parseCzk("4.100,- Kč")).toBe(4100);
    expect(idn.parseCzk("Cena na vyžádání")).toBeNull();
    expect(idn.parseCzDate("11.09.2026")).toBe("2026-09-11");
    expect(idn.parseCzDate("ihned")).toBeNull();
    expect(idn.parseFloor("přízemí (1. NP = nadzemní podlaží)")).toBe(0);
    expect(idn.parseFloor("3. patro (4. NP)")).toBe(3);
    expect(idn.parseFloor("4. NP")).toBe(3);
    expect(idn.parseFurnished("částečně zařízený")).toBe("partly");
    expect(idn.parseFurnished("nezařízený")).toBe("no");
    expect(idn.parseFurnished("zařízený")).toBe("yes");
  });
});
