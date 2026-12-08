import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as bravis from "../src/sources/bravis.ts";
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

describe("bravis", () => {
  it("parses the newest-first list", async () => {
    const list = await bravis.bravis.fetchLatest(ctx({ "/pronajem-bytu?s=1-order-0": html("bravis/list.html") }));
    expect(list.length).toBe(21);
    const l = list.find((x) => x.sourceId === "08141")!;
    expect(l).toMatchObject({
      source: "bravis",
      url: "https://www.bravis.cz/pronajem-bytu-2kk-brno-zidenice-ul-hroznatova-terasa-sklep-08141",
      disposition: "2+kk",
      areaM2: 86,
      rentCzk: 25500,
      city: "Brno",
      district: "Židenice",
      availableFrom: "2027-02-01",
      contact: { kind: "agency", agency: "Bravis" },
    });
    expect(l.fees).toMatchObject({ service: 3000, total: 3000 });
    expect(l.fees.note).toContain("zálohy na služby");
    expect(l.images[0]).toMatch(/^https:\/\/www\.bravis\.cz\/advimg\//);
    // Deposit and commission amounts are picked up when the note spells them out.
    expect(list.find((x) => x.sourceId === "08052")).toMatchObject({ depositCzk: 30000, commissionCzk: 27350, fees: { service: 5400 } });
    // "služby a energie" together go to the total only.
    expect(list.find((x) => x.sourceId === "08128")!.fees).toMatchObject({ service: null, utilities: null, total: 6297 });
  });

  it("merges the detail", async () => {
    const c = ctx({ "/pronajem-bytu?s=1-order-0": html("bravis/list.html"), "-08141": html("bravis/detail.html") });
    const list = await bravis.bravis.fetchLatest(c);
    const d = await bravis.bravis.fetchDetail!(list.find((x) => x.sourceId === "08141")!, c);
    expect(d).toMatchObject({ floor: 1, areaM2: 86, rentCzk: 25500, furnished: null, gps: null, availableFrom: "2027-02-01" });
    expect(d.description).toContain("Hrozňatova");
    expect(d.description).toContain("\n");
    expect(d.images.length).toBe(10);
    expect(d.images[0]).toMatch(/^https:\/\/www\.bravis\.cz\/advimg\/w1920\//);
    expect(d.contact).toEqual({ kind: "agency", agency: "Bravis", name: "Petra Testová", phone: "+420 777 123 456", email: "makler@example.com" });
  });

  it("parses price notes", () => {
    expect(bravis.parsePriceNote("+ 3.400 Kč paušál na služby + přepis elektřiny + 35 000 Kč depozit + provize RK")).toEqual({
      service: 3400, utilities: null, total: null, depositCzk: 35000, commissionCzk: null,
    });
    expect(bravis.parsePriceNote("+ 4.000Kč náklady na energie + kauce a provize RK").utilities).toBe(4000);
    expect(bravis.parsePriceNote("+ 4.500,- Kč zálohy na služby + 2.500,- Kč garážové stání").service).toBe(4500);
    expect(bravis.parsePriceNote("+ 3.000,- energie, + bez provize")).toMatchObject({ utilities: 3000, commissionCzk: 0 });
    expect(bravis.parseCzk("6 297 ,- Kč")).toBe(6297);
  });

  it("throws schema_changed on an unexpected page", async () => {
    const c = ctx({ "/pronajem-bytu": "<html><body><p>Nová stránka</p></body></html>" });
    await expect(bravis.bravis.fetchLatest(c)).rejects.toMatchObject({ outcome: "schema_changed" });
    await expect(bravis.bravis.fetchLatest(c)).rejects.toBeInstanceOf(SourceError);
    const base = (await bravis.bravis.fetchLatest(ctx({ "/pronajem-bytu": html("bravis/list.html") })))[0]!;
    expect(() => bravis.mergeDetail(base, "<html><body></body></html>")).toThrow(SourceError);
  });

  it("returns [] for an empty result", () => {
    expect(bravis.parseList('<div class="controls"><div class="count"><strong>0</strong> nemovitostí</div></div>')).toEqual([]);
  });
});

describe("bravis price-note helpers", () => {
  it("handles energy advances and one-month-rent amounts", () => {
    expect(bravis.parsePriceNote("+ provize ve výši jednoho nájmu + DPH, + zálohy na energie 2069 Kč", 16000)).toMatchObject({
      service: null, utilities: 2069, commissionCzk: 16000,
    });
    expect(bravis.parsePriceNote("Vratná kauce: 21.500,- Kč.").depositCzk).toBe(21500);
    expect(bravis.parsePriceNote("Provize RK: 21.500,- + DPH.").commissionCzk).toBe(21500);
  });
});
