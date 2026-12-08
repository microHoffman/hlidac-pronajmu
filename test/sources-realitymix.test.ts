import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as rm from "../src/sources/realitymix.ts";
import { SourceError, type HttpClient } from "../src/http/client.ts";
import { log, testProfile } from "./helpers.ts";

const html = (name: string) => readFileSync(new URL(`./fixtures/realitymix/${name}`, import.meta.url), "utf8");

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

const EMPTY = `<div class="advert-list-sorting"><span class="advert-list-sorting__count">Nalezeno 0 záznamů</span></div>`;

describe("realitymix", () => {
  it("parses both district list pages", async () => {
    const http = fakeHttp({ "/jihomoravsky/brno-mesto": html("list.html"), "/jihomoravsky/brno-venkov": EMPTY });
    const list = await rm.realitymix.fetchLatest(ctx(http));
    expect(http.calls).toEqual([
      "https://realitymix.cz/reality/byty/pronajem/jihomoravsky/brno-mesto",
      "https://realitymix.cz/reality/byty/pronajem/jihomoravsky/brno-venkov",
    ]);
    expect(list.length).toBe(8);
    expect(list[0]).toMatchObject({
      source: "realitymix",
      sourceId: "8778883",
      url: "https://realitymix.cz/detail/brno/pronajem-prostorneho-bytu-1-1-ulice-slovakova-brno-veveri-zarizeny-vytah-komora-sklep-stred-8778883.html",
      title: "Pronájem bytu, 1+1, 53 m²",
      disposition: "1+1",
      areaM2: 53,
      rentCzk: 15500,
      address: "Slovákova, Brno-střed, Brno",
      city: "Brno",
    });
    expect(list[0]!.images[0]).toMatch(/^https:\/\/st\.realitymix\.cz\/.+\.jpg$/);
    const zebetin = list.find((x) => x.sourceId === "8740979")!;
    expect(zebetin).toMatchObject({ disposition: "1+kk", areaM2: 33, rentCzk: 13900, district: "Žebětín", floor: 2 });
    expect(zebetin.contact).toMatchObject({ agency: "Broker Consulting, a.s.", kind: "agency" });
  });

  it("merges the detail page", () => {
    const base = rm.parseList(html("list.html"))[0]!;
    const d = rm.mergeDetail(base, html("detail.html"));
    expect(d).toMatchObject({
      rentCzk: 15500,
      disposition: "1+1",
      areaM2: 53,
      floor: 3,
      furnished: "yes",
      availableFrom: "2026-12-04",
      city: "Brno",
      district: "Veveří",
      gps: { lat: 49.200552777778, lng: 16.602181111111 },
      contact: { name: "Petra Testová", phone: "+420 777 123 456", email: "makler@example.com", agency: "BRAVIS REALITY s.r.o.", kind: "agency" },
    });
    expect(d.fees.note).toMatch(/^služby fixně 4\.100,- Kč/);
    expect(d.depositCzk).toBeNull();
    expect(d.description).toMatch(/^V zastoupení majitele/);
    expect(d.description).toContain("\n");
    expect(d.images.length).toBe(9);
    expect(d.images.every((u) => /^https:\/\/st\.realitymix\.cz\/i\/.+\/nab_\d+\.jpg$/.test(u))).toBe(true);
  });

  it("throws schema_changed when the layout changes", async () => {
    const http = fakeHttp({ "/reality/byty/pronajem/": "<html><body><div class='results-v2'></div></body></html>" });
    await expect(rm.realitymix.fetchLatest(ctx(http))).rejects.toMatchObject({ outcome: "schema_changed" });
    const noCards = html("list.html").replaceAll("data-advert-id", "data-offer-id");
    expect(() => rm.parseList(noCards)).toThrow(SourceError);
    const base = rm.parseList(html("list.html"))[0]!;
    expect(() => rm.mergeDetail(base, "<html><body><main>nový detail</main></body></html>")).toThrow(SourceError);
  });
});
