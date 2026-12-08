import { describe, expect, it } from "vitest";
import { Db } from "../src/db/db.ts";
import { emptyListing, type Listing } from "../src/domain/listing.ts";
import { recordRun } from "../src/health/health.ts";
import { SourceError } from "../src/http/client.ts";
import { formatHealthChange, formatListing } from "../src/notify/format.ts";
import { flushNotifications } from "../src/notify/flush.ts";
import type { Notifier } from "../src/notify/notifier.ts";
import { ingest, runSource } from "../src/pipeline/ingest.ts";
import { prefilter } from "../src/pipeline/prefilter.ts";
import { firstDelayMs, isNight, nextDelayMs } from "../src/scheduler.ts";
import type { Source } from "../src/sources/types.ts";
import { log, testProfile } from "./helpers.ts";

const profile = testProfile();
const center = profile.area.center;

function listing(id: string, patch: Partial<Listing> = {}): Listing {
  return { ...emptyListing("fake", id), url: `https://x.cz/${id}`, title: `Byt ${id}`, disposition: "2+kk", areaM2: 45 + (id.charCodeAt(0) % 10) * 4, rentCzk: 18000, fees: { total: 3000 }, gps: center, ...patch };
}

describe("prefilter", () => {
  it("accepts a clear match", () => {
    expect(prefilter(listing("1"), profile)).toEqual({ verdict: "candidate", reasons: [] });
  });
  it("rejects only clear misses", () => {
    expect(prefilter(listing("1", { disposition: "1+kk" }), profile).verdict).toBe("rejected");
    expect(prefilter(listing("1", { areaM2: 30 }), profile).verdict).toBe("rejected");
    expect(prefilter(listing("1", { areaM2: 38 }), profile).verdict).toBe("candidate"); // within tolerance
    expect(prefilter(listing("1", { rentCzk: 26000, fees: { total: 4000 } }), profile).verdict).toBe("rejected");
    expect(prefilter(listing("1", { rentCzk: 25000, fees: { total: 3000 } }), profile).verdict).toBe("candidate"); // 28 000 ≤ 28 750
    expect(prefilter(listing("1", { gps: { lat: 50.08, lng: 14.43 } }), profile).verdict).toBe("rejected"); // Prague
  });
  it("keeps unknowns as maybe", () => {
    const r = prefilter(listing("1", { rentCzk: null, disposition: "atypical" }), profile);
    expect(r.verdict).toBe("maybe");
    expect(r.reasons.length).toBe(2);
  });
});

function fakeSource(pages: Listing[][], detail?: (l: Listing) => Listing): Source {
  let call = 0;
  return {
    id: "fake",
    label: "Fake",
    schedule: { day: [5, 8], night: [20, 30] },
    async fetchLatest() {
      return pages[Math.min(call++, pages.length - 1)] ?? [];
    },
    fetchDetail: detail ? async (l) => detail(l) : undefined,
  };
}

describe("ingest", () => {
  const ctx = { http: { text: async () => "", json: async () => ({}) as never }, profile, log };

  it("seeds silently on the first run, then alerts only new candidates", async () => {
    const db = new Db(":memory:");
    const src = fakeSource(
      [[listing("a"), listing("b")], [listing("a"), listing("b"), listing("c"), listing("d", { disposition: "1+1" })]],
      (l) => ({ ...l, description: "detail" }),
    );
    const first = await ingest(src, ctx, db);
    expect(first).toMatchObject({ seeded: true, newItems: 2, alerts: 0 });
    const second = await ingest(src, ctx, db);
    expect(second).toMatchObject({ seeded: false, newItems: 2, alerts: 1 });
    const pending = db.pendingNotifications();
    expect(pending.map((p) => p.listing.sourceId)).toEqual(["c"]);
    expect(pending[0]!.listing.description).toBe("detail");
  });

  it("marks alerts sent only after the notifier succeeds", async () => {
    const db = new Db(":memory:");
    db.updateSourceState("fake", { seeded_at: new Date().toISOString() });
    await ingest(fakeSource([[listing("x")]]), ctx, db);
    let fail = true;
    const sent: string[] = [];
    const notifier: Notifier = {
      async sendListing(p) {
        if (fail) throw new Error("telegram down");
        sent.push(p.listing.sourceId);
      },
      async sendOps() {},
      async sendInfo() {},
    };
    expect(await flushNotifications(db, notifier, log)).toBe(0);
    expect(db.pendingNotifications().length).toBe(1);
    fail = false;
    expect(await flushNotifications(db, notifier, log)).toBe(1);
    expect(sent).toEqual(["x"]);
    expect(db.pendingNotifications().length).toBe(0);
  });

  it("turns a block into a health change and back-off", async () => {
    const db = new Db(":memory:");
    const blocked: Source = {
      ...fakeSource([[]]),
      async fetchLatest() {
        throw new SourceError("blocked", "Cloudflare challenge (HTTP 403) for https://x.cz");
      },
    };
    const r = await runSource(blocked, ctx, db);
    expect(r.result.outcome).toBe("blocked");
    expect(r.change).toMatchObject({ from: "ok", to: "blocked" });
    expect(db.sourceState("fake").backoff_until).not.toBeNull();
    expect(formatHealthChange(r.change!)).toContain("blokuje přístup");
    const again = await runSource(blocked, ctx, db);
    expect(again.change).toBeNull(); // already reported
    const ok = await runSource(fakeSource([[listing("z")]]), ctx, db);
    expect(ok.change).toMatchObject({ from: "blocked", to: "ok" });
  });

  it("reports transient errors only after 3 in a row", () => {
    const db = new Db(":memory:");
    const fail = { outcome: "timeout" as const, detail: "timeout", items: 0, newItems: 0 };
    expect(recordRun(db, "s", new Date(), fail)).toBeNull();
    expect(recordRun(db, "s", new Date(), fail)).toBeNull();
    expect(recordRun(db, "s", new Date(), fail)).toMatchObject({ to: "timeout" });
  });
});

describe("format", () => {
  it("shows the total monthly cost with breakdown", () => {
    const text = formatListing(listing("1", { fees: { service: 1000, utilities: 2500 }, depositCzk: 30000, commissionCzk: 0, address: "Střední, Brno - Ponava", district: "Ponava" }), "candidate", [], center).replace(/\u00a0/g, " ");
    expect(text).toContain("18 000 Kč + poplatky 3 500 Kč = <b>21 500 Kč/měs.</b>");
    expect(text).toContain("služby 1 000 Kč · energie 2 500 Kč");
    expect(text).toContain("kauce 30 000 Kč · bez provize");
    expect(text.length).toBeLessThan(1024);
  });
  it("escapes HTML", () => {
    expect(formatListing(listing("1", { address: "<b>x</b>" }), "maybe", ["a<b"], center)).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("scheduler timing", () => {
  it("keeps the rhythm after a restart", () => {
    const s = { day: [160, 200] as [number, number], night: [340, 400] as [number, number] };
    const now = new Date("2026-12-07T10:00:00Z");
    expect(firstDelayMs(s, null, now, () => 0.5)).toBe(30_000);
    expect(firstDelayMs(s, "2026-12-07T09:55:00Z", now, () => 0)).toBe(155 * 60_000); // ran 5 min ago → wait for 160 min
    expect(firstDelayMs(s, "2026-12-07T05:00:00Z", now, () => 0)).toBe(0); // long overdue → now
  });

  it("uses slower intervals at night", () => {
    const day = new Date("2026-12-07T10:00:00Z");
    const night = new Date("2026-12-07T01:00:00Z");
    expect(isNight(day)).toBe(false);
    expect(isNight(night)).toBe(true);
    const s = { day: [5, 8] as [number, number], night: [20, 30] as [number, number] };
    for (const r of [0, 0.5, 0.999]) {
      const d = nextDelayMs(s, day, () => r) / 60000;
      expect(d).toBeGreaterThanOrEqual(4.5);
      expect(d).toBeLessThanOrEqual(8.8);
      const n = nextDelayMs(s, night, () => r) / 60000;
      expect(n).toBeGreaterThanOrEqual(18);
      expect(n).toBeLessThanOrEqual(33);
    }
  });
});
