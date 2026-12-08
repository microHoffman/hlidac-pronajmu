import { describe, expect, it } from "vitest";
import type { HttpClient } from "../src/http/client.ts";
import { facebookSource, groupUrl, mapPost, runBudget } from "../src/sources/facebook.ts";
import { fixture, log, testProfile } from "./helpers.ts";

const posts = fixture("facebook/posts.json") as Array<Record<string, unknown>>;

function http(limits: unknown, items: unknown, calls: Array<{ url: string; body?: unknown }>): HttpClient {
  return {
    async text() {
      return "";
    },
    async json<T>(url: string, o?: { json?: unknown }) {
      calls.push({ url, body: o?.json });
      return (url.includes("/limits") ? limits : items) as T;
    },
  };
}
const limits = (used: number) => ({ data: { monthlyUsageCycle: { startAt: "2026-12-01T00:00:00Z", endAt: "2027-01-01T00:00:00Z" }, current: { monthlyUsageUsd: used } } });

describe("facebook", () => {
  it("maps a group post", () => {
    const l = mapPost(posts[0] as never)!;
    expect(l.source).toBe("facebook");
    expect(l.url).toMatch(/^https:\/\/www\.facebook\.com\/groups\/\d+\/posts\/\d+\/$/);
    expect(l.title).toBe("NABÍZÍM POKOJ pro jednu osobu");
    expect(l.description).toContain("[Skupina: ");
    expect(l.rentCzk).toBeNull(); // "CZK1" placeholder
    expect(l.images.length).toBeGreaterThan(0);
    expect(l.contact?.name).toBe("Petra Testová");
    const sale = mapPost(posts[1] as never)!;
    expect(sale.disposition).toBe("3+1");
    expect(sale.areaM2).toBe(71);
  });

  it("does not read the end of a bigger number as the floor area", () => {
    const area = (text: string) => mapPost({ ...(posts[0] as object), text } as never)!.areaM2;
    expect(area("Prodej pozemku 1000 m2")).toBeNull();
    expect(area("Pozemek 1 000 m2, k tomu byt 2+kk 54 m2")).toBe(54);
    expect(area("Pronájem 2+kk, 62m²")).toBe(62);
  });

  it("lets one run spend a day's share of what is left in the cycle", () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const b = runBudget(4.5, 0.3, new Date("2027-01-01T00:00:00Z"), now, 9)!;
    expect(b.usd).toBeCloseTo(4.2 / 24.5, 3);
    expect(b.perGroup).toBe(2);
    expect(runBudget(2.3, 0, new Date("2027-01-06T00:00:00Z"), now, 2)!.perGroup).toBe(5);
    expect(runBudget(4.5, 4.49, new Date("2027-01-01T00:00:00Z"), now, 9)).toBeNull();
    expect(runBudget(30, 0, new Date("2027-01-01T00:00:00Z"), now, 9)!.perGroup).toBeGreaterThan(1);
  });

  it("asks only for new posts and remembers where it stopped", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const store = new Map<string, string | null>([["facebook:since", "2026-12-07T08:00:00.000Z"]]);
    const state = { get: (k: string) => store.get(k) ?? null, set: (k: string, v: string | null) => void store.set(k, v) };
    const src = facebookSource({ token: "t", groups: ["123", "https://www.facebook.com/groups/abc/"], monthlyBudgetUsd: 4.5 });
    const out = await src.fetchLatest({ http: http(limits(0.5), posts, calls), profile: testProfile(), log, state });
    expect(out).toHaveLength(2); // the private-group error item is skipped
    const body = calls[1]!.body as { startUrls: Array<{ url: string }>; onlyPostsNewerThan: string; viewOption: string };
    expect(body.startUrls.map((u) => u.url)).toEqual(["https://www.facebook.com/groups/123/", "https://www.facebook.com/groups/abc/"]);
    expect(body.onlyPostsNewerThan).toBe("2026-12-07T08:00:00.000Z");
    expect(body.viewOption).toBe("CHRONOLOGICAL");
    expect(calls[1]!.url).toMatch(/maxTotalChargeUsd=0\.\d+/);
    expect(store.get("facebook:since")).not.toBe("2026-12-07T08:00:00.000Z");
  });

  it("reports a used-up budget as rate limited", async () => {
    const src = facebookSource({ token: "t", groups: ["123"], monthlyBudgetUsd: 4.5 });
    await expect(src.fetchLatest({ http: http(limits(4.6), [], []), profile: testProfile(), log })).rejects.toMatchObject({ outcome: "rate_limited" });
    expect(groupUrl("bytyvBrne")).toBe("https://www.facebook.com/groups/bytyvBrne/");
  });
});
