import { describe, expect, it } from "vitest";
import * as bz from "../src/sources/bezrealitky.ts";
import * as sr from "../src/sources/sreality.ts";
import * as ud from "../src/sources/ulovdomov.ts";
import { SourceError, type HttpClient } from "../src/http/client.ts";
import { fixture, log, testProfile } from "./helpers.ts";

function fakeHttp(responses: Record<string, unknown>): HttpClient {
  const pick = (url: string) => {
    const key = Object.keys(responses).find((k) => url.includes(k));
    if (!key) throw new Error(`no fake response for ${url}`);
    return responses[key];
  };
  return {
    async text(url) {
      return String(pick(url));
    },
    async json<T>(url: string, o?: { json?: unknown }) {
      const body = o?.json as { operationName?: string } | undefined;
      return pick(body?.operationName ? `${url}#${body.operationName}` : url) as T;
    },
  };
}

const ctx = (responses: Record<string, unknown>) => ({ http: fakeHttp(responses), profile: testProfile(), log });

describe("sreality", () => {
  it("parses the search list", async () => {
    const list = await sr.sreality.fetchLatest(ctx({ "/search?": fixture("sreality/list.json") }));
    expect(list.length).toBe(10); // 5 per district × 2 districts (same fixture)
    const l = list[0]!;
    expect(l.source).toBe("sreality");
    expect(l.disposition).toBe("1+kk");
    expect(l.areaM2).toBe(43);
    expect(l.rentCzk).toBe(17500);
    expect(l.gps).not.toBeNull();
    expect(l.url).toMatch(/^https:\/\/www\.sreality\.cz\/detail\/pronajem\/byt\/1%2Bkk\/brno\/3752489036$/);
    expect(l.images[0]).toMatch(/^https:\/\/.*\?fl=res,/);
  });
  it("merges the detail", async () => {
    const [first] = await sr.sreality.fetchLatest(ctx({ "/search?": fixture("sreality/list.json") }));
    const l = sr.mergeDetail(first!, fixture("sreality/detail.json"));
    expect(l.fees.note).toContain("zálohy");
    expect(l.furnished).toBe("partly");
    expect(l.floor).toBe(4);
    expect(l.contact).toMatchObject({ kind: "agency", email: "makler@example.com", phone: "+420777123456" });
    expect(l.postedAt).toBe("2026-11-09");
    // all 13 photos from the detail, not just the 3 from the list
    expect(l.images).toHaveLength(13);
    expect(l.images[0]).toMatch(/^https:\/\/d18-a\.sdn\.cz\/.+\?fl=res,749,562/);
  });
  it("throws schema_changed on an unexpected format", async () => {
    await expect(sr.sreality.fetchLatest(ctx({ "/search?": { results: [{ foo: 1 }] } }))).rejects.toMatchObject({ outcome: "schema_changed" });
    await expect(sr.sreality.fetchLatest(ctx({ "/search?": { results: [{ foo: 1 }] } }))).rejects.toBeInstanceOf(SourceError);
  });
});

describe("bezrealitky", () => {
  it("parses the list and the detail", async () => {
    const c = ctx({ "graphql/#RentalList": fixture("bezrealitky/list.json"), "graphql/#RentalDetail": fixture("bezrealitky/detail.json") });
    const list = await bz.bezrealitky.fetchLatest(c);
    expect(list.length).toBe(5);
    const l = list.find((x) => x.sourceId === "1097108")!;
    expect(l).toMatchObject({ disposition: "1+1", areaM2: 29, rentCzk: 12500, fees: { total: 3500 } });
    expect(l.url).toBe("https://www.bezrealitky.cz/nemovitosti-byty-domy/1097108-nabidka-pronajem-bytu-halasovo-namesti-brno");
    expect(l.district).toBe("Lesná");
    const d = await bz.bezrealitky.fetchDetail!(l, c);
    expect(d.fees).toMatchObject({ service: 500, utilities: 3000, total: 3500 });
    expect(d).toMatchObject({ depositCzk: 12500, commissionCzk: 0, furnished: "partly", floor: 1 });
    expect(d.availableFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("ulovdomov", () => {
  it("parses the list and the detail", async () => {
    const c = ctx({ "/offer/find": fixture("ulovdomov/list.json"), "/offer/detail": fixture("ulovdomov/detail.json") });
    const list = await ud.ulovdomov.fetchLatest(c);
    expect(list.length).toBe(5);
    const l = list[0]!;
    expect(l).toMatchObject({ sourceId: "5689360", disposition: "2+kk", areaM2: 35, rentCzk: 16900, city: "Brno", district: "Veveří" });
    expect(l.postedAt).toBe("2026-12-01T17:56:22");
    const d = await ud.ulovdomov.fetchDetail!(l, c);
    expect(d.contact).toMatchObject({ email: "agent@example.com", phone: "+420 608 111 222", kind: "agency" });
  });
});
