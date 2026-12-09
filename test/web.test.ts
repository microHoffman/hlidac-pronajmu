import { describe, expect, it } from "vitest";
import { buildPrompt, feedbackSummary } from "../src/ai/judge.ts";
import { Db } from "../src/db/db.ts";
import { emptyListing, type Listing } from "../src/domain/listing.ts";
import { setTransit } from "../src/geo/timetables.ts";
import { createApp, waUrl } from "../src/web/server.ts";
import { aiResult, testProfile } from "./helpers.ts";

const profile = { ...testProfile(), sender: { name: "Jan Novák", phone: "+420 600 000 000", gender: "male" as const } };

function seed() {
  const db = new Db(":memory:");
  const l: Listing = {
    ...emptyListing("sreality", "1"),
    url: "https://www.sreality.cz/detail/1",
    title: "Pronájem bytu 2+kk 52 m²",
    disposition: "2+kk",
    areaM2: 52,
    rentCzk: 19000,
    fees: { total: 3000 },
    district: "Veveří",
    city: "Brno",
    address: "Kounicova, Brno - Veveří",
    gps: { lat: 49.2, lng: 16.6 },
    images: ["https://img.example/1.jpg"],
    description: "<script>alert(1)</script> Pěkný byt",
    contact: { phone: "777 123 456", kind: "agency" },
  };
  const id = db.insertListing(l, { verdict: "candidate", reasons: [], notifyStatus: "sent", hasDetail: true, now: new Date().toISOString(), aiStatus: "done" });
  db.saveAi(id, { status: "done", result: aiResult() });
  db.updateSourceState("sreality", { status: "ok", last_ok_at: new Date().toISOString() });
  return { db, id };
}

describe("dashboard", () => {
  it("lists, shows details, map and sources", async () => {
    const { db, id } = seed();
    const app = createApp(db, profile);
    const list = await (await app.request("/")).text();
    expect(list).toContain(`href="/l/${id}"`);
    expect(list).toContain("22");
    const rows = await (await app.request("/rows?status=all&q=Kounicova")).text();
    expect(rows).toContain("2+kk · 52 m²");
    const detail = await (await app.request(`/l/${id}`)).text();
    expect(detail).toContain('<div class="photos"><img loading="lazy" src="https://img.example/1.jpg"');
    expect(detail).toContain('id="gal"'); // photo viewer
    expect(detail).toContain("ArrowRight");
    expect(detail).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(detail).toContain("S pozdravem\nJan Novák\n+420 600 000 000");
    expect((await app.request("/l/999")).status).toBe(404);
    expect(await (await app.request("/map")).text()).toContain('"id":' + id);
    expect(await (await app.request("/sources")).text()).toContain("Sreality");
  });
  it("tracks your own progress: interest, contact, viewing, and filters on it", async () => {
    const { db, id } = seed();
    const app = createApp(db, profile);
    const post = (path: string, body: Record<string, string>) => app.request(path, { method: "POST", body: new URLSearchParams(body), headers: { "content-type": "application/x-www-form-urlencoded" } });
    const inbox = async () => (await app.request("/rows?status=sent")).text();
    expect(await inbox()).toContain(`href="/l/${id}"`);
    expect((await post(`/l/${id}/interest`, { v: "down" })).status).toBe(303);
    expect(await inbox()).not.toContain(`href="/l/${id}"`); // moved out of "Poslané"
    expect(await (await app.request("/rows?status=notinterested")).text()).toContain(`href="/l/${id}"`);
    await post(`/l/${id}/interest`, { v: "clear" });
    await post(`/l/${id}/contacted`, { v: "1" });
    expect(await (await app.request("/rows?status=interesting")).text()).toContain(`href="/l/${id}"`); // contacting implies interest
    await post(`/l/${id}/viewing`, { v: "save", at: "2026-12-11T17:30", note: "zazvonit u Nováků" });
    const viewing = await (await app.request("/rows?status=viewing")).text();
    expect(viewing).toContain("prohlídka pá 11. 12. 17:30");
    expect(viewing).toContain("kontaktováno");
    const detail = await (await app.request(`/l/${id}`)).text();
    expect(detail).toContain('value="2026-12-11T17:30"');
    expect(detail).toContain("zazvonit u Nováků");
    expect((await post(`/l/${id}/viewing`, { v: "save", at: "zítra" })).status).toBe(400);
    await post(`/l/${id}/viewing`, { v: "clear" });
    expect(await (await app.request("/rows?status=viewing")).text()).not.toContain(`href="/l/${id}"`);
    expect((await app.request(`/l/${id}/interest`, { method: "POST", headers: { origin: "https://evil.example", host: "localhost" } })).status).toBe(403);
  });
  it("shows the travel time to the centre in the list", async () => {
    const { db } = seed();
    const app = createApp(db, profile);
    const night = { weekday: [], weekend: [] };
    try {
      setTransit({ builtAt: "", dates: { weekday: "", weekend: "" }, stops: [{ name: "Hrnčířská", lat: 49.2009, lng: 16.6, toCentre: 9, toCentreLines: ["12"], night }] });
      const list = await (await app.request("/rows?status=sent")).text();
      expect(list).toMatch(/class="trip" title="Do centra MHD ráno ve všední den, vč. \d+ min pěšky na zastávku Hrnčířská">.*?\d+ min<\/span>/s);
      setTransit(null); // no timetables: the distance instead
      expect(await (await app.request("/rows?status=sent")).text()).toMatch(/class="trip" title="Vzdušně od centra">[\d.]+ km/);
    } finally {
      setTransit(null);
    }
  });
  it("sorts cheapest by the all-in monthly price, not the bare rent", async () => {
    const { db, id } = seed(); // 19 000 + 3 000 fees = 22 000
    const now = new Date().toISOString();
    const opts = { verdict: "candidate" as const, reasons: [], notifyStatus: "sent" as const, hasDetail: true, now, aiStatus: "done" as const };
    const base = emptyListing("bazos", "x");
    const split = db.insertListing({ ...base, sourceId: "2", url: "https://x/2", rentCzk: 18000, fees: { service: 4500, utilities: 1000 } }, opts); // 23 500
    const viaAi = db.insertListing({ ...base, sourceId: "3", url: "https://x/3", rentCzk: 17000, fees: {} }, opts);
    db.saveAi(viaAi, { status: "done", result: aiResult({ monthly_costs: { ...aiResult().monthly_costs, total_czk: 21000 } }) });
    const app = createApp(db, profile);
    const html = await (await app.request("/rows?status=all&sort=price")).text();
    const order = [viaAi, id, split].map((n) => html.indexOf(`href="/l/${n}"`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
  it("shows only active listings unless you untick \"jen aktivní\"", async () => {
    const { db, id } = seed();
    db.sql.prepare("UPDATE listings SET removed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    const app = createApp(db, profile);
    const page = await (await app.request("/")).text();
    expect(page).not.toContain(`href="/l/${id}"`);
    expect(page).toMatch(/name="active" value="1" checked/);
    expect(await (await app.request("/rows?status=sent&active=0&active=1")).text()).not.toContain(`href="/l/${id}"`);
    const all = await (await app.request("/rows?status=sent&active=0")).text();
    expect(all).toContain(`href="/l/${id}"`);
    expect(await (await app.request("/?active=0")).text()).not.toMatch(/value="1" checked/);
  });
  it("redirects to SMS and WhatsApp with the signed draft", async () => {
    const { db, id } = seed();
    const app = createApp(db, profile);
    const sms = await app.request(`/go/sms/${id}`);
    expect(sms.status).toBe(302);
    expect(sms.headers.get("location")).toMatch(/^sms:777123456\?body=Dobr%C3%BD%20den/);
    const wa = await app.request(`/go/wa/${id}`);
    expect(wa.headers.get("location")).toMatch(/^https:\/\/wa\.me\/420777123456\?text=/);
    expect(decodeURIComponent(wa.headers.get("location")!)).toContain("Jan Novák");
    expect(waUrl("+420 777 123 456", "x")).toBe("https://wa.me/420777123456?text=x");
  });
});

describe("feedback in the prompt", () => {
  it("includes recent ratings as calibration examples", () => {
    const { db, id } = seed();
    db.setFeedback(id, "down");
    const fb = db.recentFeedback().map((f) => ({ value: f.value, summary: feedbackSummary(f.listing, f.ai) }));
    expect(fb[0]!.summary).toContain("2+kk, 52 m², Veveří, 21500 CZK/month");
    const prompt = buildPrompt(emptyListing("x", "2"), profile, [], 0, new Date(), fb);
    expect(prompt).toContain("👎 disliked: 2+kk, 52 m²");
    expect(buildPrompt(emptyListing("x", "2"), profile, [], 0, new Date(), [])).not.toContain("recent ratings");
  });

  it("leaves out ratings you said the AI shouldn't learn from", async () => {
    const { db, id } = seed();
    const app = createApp(db, profile);
    const post = (path: string, body: Record<string, string>) => app.request(path, { method: "POST", body: new URLSearchParams(body), headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(await (await app.request(`/l/${id}`)).text()).toContain('name="teach" value="1" form="interest" checked');
    await post(`/l/${id}/interest`, { v: "down", teach_shown: "1" }); // checkbox unticked
    expect(db.recentFeedback()).toHaveLength(0);
    expect(await (await app.request("/rows?status=notinterested")).text()).toContain(`href="/l/${id}"`); // still filed as not interesting
    expect(await (await app.request(`/l/${id}`)).text()).toContain("Učit AI");
    await post(`/l/${id}/teach`, { v: "1" });
    expect(db.recentFeedback()).toHaveLength(1);
    await post(`/l/${id}/teach`, { v: "0" });
    await post(`/l/${id}/interest`, { v: "up" }); // switching keeps the choice
    expect(db.recentFeedback()).toHaveLength(0);
    await post(`/l/${id}/interest`, { v: "clear" });
    db.setFeedback(id, "up"); // Telegram 👍 on a fresh rating teaches
    expect(db.recentFeedback()).toHaveLength(1);
  });
});

describe("telegram texts", async () => {
  const { newText, profileText, dailySummaryText } = await import("../src/notify/telegram.ts");
  const { parseProfile } = await import("../src/config/profile.ts");
  const { readFileSync } = await import("node:fs");
  const { Db } = await import("../src/db/db.ts");
  it("lists recent alerts, the profile and the daily summary", () => {
    const db = new Db(":memory:");
    expect(newText(db)).toContain("žádná");
    const p = parseProfile(readFileSync("config/profile.example.yaml", "utf8"));
    expect(profileText(p)).toContain("Vana v koupelně");
    expect(dailySummaryText(db)).toContain("0 nových inzerátů");
  });
});

describe("eval page", async () => {
  const { outcome, summarize } = await import("../src/ai/eval.ts");
  it("scores labels against AI verdicts", () => {
    expect(outcome("good", "no")).toBe("missed");
    expect(outcome("bad", "maybe")).toBe("noise");
    expect(outcome("maybe", "no")).toBe("ok");
    expect(summarize([{ label: "good", verdict: "match" }, { label: "good", verdict: "no" }, { label: "bad", verdict: null }])).toMatchObject({ total: 2, ok: 1, missed: 1, goodAsMatch: 1, good: 2 });
  });

  it("serves a listing to label, stores the label and shows the AI verdict afterwards", async () => {
    const db = new Db(":memory:");
    const l: Listing = { ...emptyListing("sreality", "e1"), url: "https://x.cz/e1", title: "Byt e1", disposition: "2+kk", areaM2: 50, rentCzk: 18000 };
    db.insertListing(l, { verdict: "maybe", reasons: ["Poplatky neuvedeny"], notifyStatus: "sent", hasDetail: true, now: new Date().toISOString(), aiStatus: "done" });
    const id = db.getListing("sreality", "e1")!.id;
    db.saveAi(id, { status: "done", result: aiResult({ verdict: "maybe" }), verdict: "maybe", reasons: ["Poplatky neuvedeny"] });
    const app = createApp(db, testProfile());
    const page = await (await app.request("/eval")).text();
    expect(page).toContain("1 / 1");
    expect(page).not.toContain("Poplatky neuvedeny"); // the AI's view stays hidden until you label
    const res = await app.request(`/eval/${id}`, { method: "POST", body: new URLSearchParams({ label: "bad", note: "moc daleko" }) });
    expect(res.status).toBe(303);
    const after = await (await app.request(`/eval?last=${id}`)).text();
    expect(after).toContain("zbytečné upozornění");
    expect(after).toContain("moc daleko");
    expect((await app.request(`/eval/${id}`, { method: "POST", headers: { origin: "http://evil.example", host: "localhost" }, body: new URLSearchParams({ label: "good" }) })).status).toBe(403);
  });
});
