import { serve, type ServerType } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { draftWithSignature } from "../ai/judge.ts";
import type { AiResult } from "../ai/schema.ts";
import type { Profile } from "../config/profile.ts";
import type { Db, Label } from "../db/db.ts";
import { outcome, summarize } from "../ai/eval.ts";
import { knownMonthlyTotal, type Listing } from "../domain/listing.ts";
import type { Logger } from "../log.ts";
import { formatDateTime, sourceLabel } from "../notify/format.ts";
import { GALLERY_CSS, GALLERY_HTML, GALLERY_JS } from "./gallery.ts";
import { CSS } from "./style.ts";
import { alertContext } from "../pipeline/context.ts";
import { linesText } from "../geo/stops.ts";
import { nightText, toCentreFor } from "../geo/transit.ts";
import { placeOf } from "../geo/geocode.ts";
import { currentTransit } from "../geo/timetables.ts";
import type { Geo } from "../domain/listing.ts";
import { mailtoUrl, replySubject } from "../mail/forward.ts";
import { distanceKm } from "../pipeline/geo.ts";

type H = HtmlEscapedString | Promise<HtmlEscapedString>;

const czk = (n: number | null | undefined) => (n == null ? "–" : `${Math.round(n).toLocaleString("cs-CZ")} Kč`);
const STATUS_LABEL: Record<string, string> = {
  sent: "poslána",
  pending: "čeká",
  skipped: "zamítnuta",
  seeded: "první načtení",
  duplicate: "duplicita",
  failed: "neodeslána",
};
const VERDICT_TEXT: Record<string, string> = { match: "vhodná", maybe: "možná", no: "zamítla" };
const verdictCls = (v: string | null | undefined) => (v === "match" ? "ok" : v === "maybe" ? "warn" : v === "no" ? "bad" : "neu");

const svg = (d: string, extra = "") =>
  raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`);
const ICON = {
  ext: svg('<path d="M7 17 17 7"/><path d="M8 7h9v9"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  back: svg('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>', 'class="ico"'),
  photo: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>'),
  pin: svg('<path d="M12 21s-7-6.2-7-12a7 7 0 0 1 14 0c0 5.8-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>'),
  msg: svg('<path d="M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12z"/>'),
  mail: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  x: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  tram: svg('<rect x="5" y="6" width="14" height="12" rx="3"/><path d="M5 12h14"/><path d="M8 21l2-3"/><path d="M16 21l-2-3"/><path d="M9 3h6"/><path d="M12 3v3"/>'),
  list: svg('<path d="M9 6h11"/><path d="M9 12h11"/><path d="M9 18h11"/><path d="M4 6h.01"/><path d="M4 12h.01"/><path d="M4 18h.01"/>'),
  map: svg('<path d="m9 4-6 2.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5z"/><path d="M9 4v13.5"/><path d="M15 6.5V20"/>'),
  sources: svg('<ellipse cx="12" cy="5.5" rx="8" ry="2.5"/><path d="M4 5.5v6c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-6"/><path d="M4 11.5v6c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-6"/>'),
  ai: svg('<path d="M12 3.5 13.9 9a2 2 0 0 0 1.2 1.2l5.4 1.8-5.4 1.8a2 2 0 0 0-1.2 1.2L12 20.5 10.1 15a2 2 0 0 0-1.2-1.2L3.5 12l5.4-1.8A2 2 0 0 0 10.1 9z"/>'),
};
/** The logo: a watching eye with a house for a pupil ("hlídač" = watcher). Fixed colours, also the favicon. */
const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#2f5d50"/><path d="M4.5 16C7.5 10.6 11.5 8 16 8s8.5 2.6 11.5 8c-3 5.4-7 8-11.5 8s-8.5-2.6-11.5-8z" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><path d="M11.6 16.3 16 12.4l4.4 3.9v4.1a.8.8 0 0 1-.8.8h-2.3v-2.7h-2.6v2.7h-2.3a.8.8 0 0 1-.8-.8z" fill="#f2b53a"/></svg>';
const BRAND = raw(LOGO_SVG.replace("<svg ", '<svg aria-hidden="true" '));
const FAVICON = `data:image/svg+xml,${encodeURIComponent(LOGO_SVG)}`;
const APP_NAME = "Hlídač pronájmů";

interface Row {
  id: number;
  source: string;
  url: string;
  title: string;
  disposition: string | null;
  area_m2: number | null;
  rent_czk: number | null;
  fees_json: string;
  district: string | null;
  city: string | null;
  images_json: string;
  first_seen_at: string;
  notify_status: string;
  verdict: string;
  verdict_reasons_json: string;
  ai_json: string | null;
  removed_at: string | null;
  lat: number | null;
  lng: number | null;
  geo_json: string | null;
  /** Other stored copies of the same flat (other portals). */
  copies?: number;
  feedback: string | null;
  contacted_at: string | null;
  viewing_at: string | null;
  viewing_note: string | null;
}

const DAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];
/** "2026-12-12T17:00" (Prague local time, as entered) → "pá 12. 12. 17:00". */
export function viewingText(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(at);
  if (!m) return at;
  const day = DAYS[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()];
  return `${day} ${Number(m[3])}. ${Number(m[2])}. ${m[4]}:${m[5]}`;
}

/** Travel time to the centre for a list row: by public transport when a stop is in reach, else the distance. */
function tripChip(r: Pick<Row, "source" | "lat" | "lng" | "geo_json">, centre: { lat: number; lng: number }): H | "" {
  const place = placeOf({ gps: r.lat != null && r.lng != null ? { lat: r.lat, lng: r.lng } : null, geo: r.geo_json ? (JSON.parse(r.geo_json) as Geo) : null });
  if (!place) return "";
  // Bazoš gives only a point in the postcode area.
  const approx = place.precision === "area" || (place.precision === "exact" && r.source === "bazos");
  const rough = approx ? " (orientačně, poloha jen přibližná)" : place.precision === "street" ? " (poloha podle ulice)" : "";
  const t = toCentreFor(currentTransit(), place.point);
  if (t) return html`<span class="trip" title="${`Do centra MHD ráno ve všední den, vč. ${t.walkMin} min pěšky na zastávku ${t.stop}${rough}`}">${ICON.tram}${approx ? "~" : ""}${t.min} min</span>`;
  return html`<span class="trip" title="${`Vzdušně od centra${rough}`}">${distanceKm(place.point, centre).toFixed(1)} km</span>`;
}

/** Your own markers on a listing: interest, contact, viewing. */
function mine(r: Pick<Row, "feedback" | "contacted_at" | "viewing_at">): H {
  return html`${r.feedback === "up" ? html`<span class="chip ok">zajímavý</span>` : r.feedback === "down" ? html`<span class="chip bad">nezajímavý</span>` : ""}${r.contacted_at ? html`<span class="chip plain">✉️ kontaktováno</span>` : ""}${r.viewing_at ? html`<span class="chip plain warn">🗓 prohlídka ${viewingText(r.viewing_at)}</span>` : ""}`;
}

/** Monthly all-in cost: the portal's figure when it lists any fees, otherwise the AI's total. */
function monthlyTotal(l: Pick<Listing, "rentCzk" | "fees">, ai: AiResult | null): number | null {
  const t = knownMonthlyTotal(l);
  const f = l.fees;
  if (t != null && (f.total != null || f.service != null || f.utilities != null)) return t;
  return ai?.monthly_costs.total_czk ?? t;
}

/** monthlyTotal in SQL, so "Nejlevnější" sorts by the price the list shows. Keep the two in step. */
const TOTAL_SQL = `CASE
  WHEN rent_czk IS NOT NULL AND (json_extract(fees_json, '$.service') IS NOT NULL OR json_extract(fees_json, '$.utilities') IS NOT NULL)
    THEN rent_czk + COALESCE(json_extract(fees_json, '$.service'), 0) + COALESCE(json_extract(fees_json, '$.utilities'), 0)
  WHEN rent_czk IS NOT NULL AND json_extract(fees_json, '$.total') IS NOT NULL THEN rent_czk + json_extract(fees_json, '$.total')
  ELSE COALESCE(json_extract(ai_json, '$.monthly_costs.total_czk'), rent_czk)
END`;

function total(r: Row): number | null {
  const fees = JSON.parse(r.fees_json) as Listing["fees"];
  return monthlyTotal({ rentCzk: r.rent_czk, fees }, r.ai_json ? (JSON.parse(r.ai_json) as AiResult) : null);
}

/**
 * List filters on your own markers. "Poslané" is the inbox: alerts you haven't marked interesting or not yet.
 */
const MINE_FILTERS: Record<string, string> = {
  sent: "notify_status = 'sent' AND feedback IS NULL",
  interesting: "feedback = 'up'",
  contacted: "contacted_at IS NOT NULL",
  viewing: "viewing_at IS NOT NULL",
  notinterested: "feedback = 'down'",
};

/** The watched city, under the name in the header (set from the profile in createApp). */
let city = "";

function layout(title: string, active: string, body: H): H {
  const link = ([href, label, icon]: readonly [string, string, H]) =>
    html`<a href="${href}" class="${active === href ? "on" : ""}" ${active === href ? raw('aria-current="page"') : ""}>${icon}<span>${label}</span></a>`;
  // Everyday pages in the header; the bot's own pages (sources' health, AI accuracy check) in the footer.
  const nav = ([["/", "Nabídky", ICON.list], ["/map", "Mapa", ICON.map]] as const).map(link);
  const more = ([["/sources", "Zdroje", ICON.sources], ["/eval", "Hodnocení AI", ICON.ai]] as const).map(link);
  return html`<!doctype html>
<html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f6f6f3" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#141413" media="(prefers-color-scheme: dark)">
<title>${title} · ${APP_NAME}</title><link rel="icon" href="${FAVICON}">
<script src="https://unpkg.com/htmx.org@2.0.4"></script>
<style>${raw(CSS)}${raw(GALLERY_CSS)}</style></head><body>
<header class="top"><div class="in"><a class="brand" href="/" aria-label="${APP_NAME}, úvod">${BRAND}<span class="name"><b>${APP_NAME}</b>${city ? html`<small>${city}</small>` : ""}</span></a><nav aria-label="Hlavní menu">${nav}</nav></div></header>
<main>${body}</main>
<footer class="foot"><div class="in"><span class="mut">${APP_NAME}${city ? ` · ${city}` : ""}</span><nav aria-label="Další stránky">${more}</nav></div></footer>${raw(GALLERY_HTML)}<script>${raw(GALLERY_JS)}</script></body></html>`;
}

function badge(r: Pick<Row, "notify_status" | "verdict" | "removed_at">): H {
  if (r.removed_at) return html`<span class="chip">staženo</span>`;
  const cls = r.notify_status === "sent" ? (r.verdict === "maybe" ? "warn" : "ok") : r.notify_status === "skipped" ? "bad" : "neu";
  return html`<span class="chip ${cls}">${STATUS_LABEL[r.notify_status] ?? r.notify_status}</span>`;
}

const scorePill = (ai: AiResult | null, title = true): H =>
  ai ? html`<span class="score ${verdictCls(ai.verdict)}" ${title ? html`title="AI: ${VERDICT_TEXT[ai.verdict] ?? ai.verdict}, ${ai.fit_score}/100"` : ""}>${ai.fit_score}</span>` : html`<span class="score" title="Bez AI">–</span>`;

const ext = (url: string, label = "Otevřít inzerát") => html`<a class="ext" href="${url}" target="_blank" rel="noopener" aria-label="${label}" title="${label}">${ICON.ext}</a>`;

/**
 * The list filters from the URL. "jen aktivní" is on unless switched off: the form sends a hidden
 * active=0 and, when ticked, also active=1, so a missing value (first visit) means on.
 */
function listQuery(c: Context): Record<string, string | undefined> {
  const q: Record<string, string | undefined> = c.req.query();
  const active = c.req.queries("active");
  return { ...q, active: !active || active.includes("1") ? "1" : "0" };
}

export function createApp(db: Db, profile: Profile): Hono {
  city = profile.area.city;
  const app = new Hono();

  const rows = (q: Record<string, string | undefined>) => {
    const where: string[] = [];
    const args: Array<string | number> = [];
    const status = q.status ?? "sent";
    const mineWhere = MINE_FILTERS[status];
    if (mineWhere) where.push(mineWhere);
    else if (status !== "all") {
      where.push("notify_status = ?");
      args.push(status);
    }
    if (q.source) {
      where.push("source = ?");
      args.push(q.source);
    }
    if (q.q) {
      where.push("(title LIKE ? OR address LIKE ? OR description LIKE ?)");
      args.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`);
    }
    if (q.active !== "0") where.push("removed_at IS NULL");
    const order = status === "viewing" && !q.sort ? "viewing_at" : q.sort === "score" ? "CAST(json_extract(ai_json, '$.fit_score') AS INTEGER) DESC NULLS LAST, id DESC" : q.sort === "price" ? `(${TOTAL_SQL}) IS NULL, ${TOTAL_SQL}, id DESC` : "id DESC";
    const offset = Number(q.offset ?? 0) || 0;
    const sql = `SELECT *, (SELECT COUNT(*) - 1 FROM listings c WHERE c.group_id = listings.group_id) AS copies FROM listings ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT 101 OFFSET ${offset}`;
    return { list: db.sql.prepare(sql).all(...args) as unknown as Row[], offset };
  };

  const listItems = (list: Row[], q: Record<string, string | undefined>, offset: number): H => {
    if (!list.length && offset === 0) return html`<div class="empty">Žádné nabídky neodpovídají filtru.</div>`;
    const more = list.length > 100;
    const next = new URLSearchParams({ ...(q as Record<string, string>), offset: String(offset + 100) }).toString();
    return html`${list.slice(0, 100).map((r) => {
      const ai = r.ai_json ? (JSON.parse(r.ai_json) as AiResult) : null;
      const img = (JSON.parse(r.images_json) as string[])[0];
      const head = [r.disposition, r.area_m2 ? `${r.area_m2} m²` : null].filter(Boolean).join(" · ") || r.title || "Bez názvu";
      const sum = total(r);
      return html`<article class="item${r.removed_at ? " gone" : ""}">
        <div class="thumb">${img ? html`<img loading="lazy" src="${img}" alt="" onerror="this.replaceWith(this.nextElementSibling.content.cloneNode(true))"><template>${ICON.photo}</template>` : ICON.photo}</div>
        <div class="body">
          <div class="t"><a href="/l/${r.id}">${head}</a><span class="loc">${r.district ?? r.city ?? ""}</span>${tripChip(r, profile.area.center)}</div>
          ${ai?.headline_cs ? html`<div class="hl">${ai.headline_cs}</div>` : html`<div class="hl faint">${r.title}</div>`}
          <div class="meta">${badge(r)}${mine(r)}<span>${sourceLabel(r.source)}${r.copies ? html` <span class="faint" title="Stejný byt na dalších portálech">+${r.copies}</span>` : ""}</span><span>${formatDateTime(r.first_seen_at)}</span></div>
        </div>
        <div class="side">
          <div><div class="price">${sum != null ? czk(sum) : html`<span class="faint">cena neuvedena</span>`}</div>
            ${r.rent_czk != null && sum !== r.rent_czk ? html`<div class="sub">nájem ${czk(r.rent_czk)}</div>` : sum != null ? html`<div class="sub">měsíčně</div>` : ""}</div>
          ${scorePill(ai)}${ext(r.url)}
        </div>
      </article>`;
    })}${more ? html`<div class="more"><button class="btn" hx-get="/rows?${next}" hx-target="closest .more" hx-swap="outerHTML">Načíst další</button></div>` : ""}`;
  };

  app.get("/", (c) => {
    const q = listQuery(c);
    const { list, offset } = rows(q);
    const sources = (db.sql.prepare("SELECT DISTINCT source FROM listings ORDER BY source").all() as Array<{ source: string }>).map((s) => s.source);
    const opt = (v: string, label: string, cur: string | undefined) => html`<option value="${v}" ${cur === v ? "selected" : ""}>${label}</option>`;
    const counts = db.sql.prepare("SELECT notify_status AS s, COUNT(*) AS n FROM listings GROUP BY 1").all() as Array<{ s: string; n: number }>;
    const n = (s: string) => counts.find((x) => x.s === s)?.n ?? 0;
    const m = (s: string) => (db.sql.prepare(`SELECT COUNT(*) AS n FROM listings WHERE ${MINE_FILTERS[s]}`).get() as { n: number }).n;
    const status = q.status ?? "sent";
    const HINT: Record<string, string> = {
      sent: "Upozornění poslaná do Telegramu, která ještě nejsou označená",
      pending: "Prošly základními pravidly a čekají na AI a odeslání (obvykle jen pár minut)",
      skipped: "Zamítnuté pravidly nebo AI",
      duplicate: "Další kopie bytu, který už máš (z jiného portálu nebo znovu vložený)",
      seeded: "Nabídky z prvního načtení zdroje, bez upozornění",
    };
    const seg = (v: string, label: string, count: number | null) =>
      html`<label ${HINT[v] ? raw(`title="${HINT[v]}"`) : ""}><input type="radio" name="status" value="${v}" ${status === v ? "checked" : ""}><span>${label}${count != null ? html`<em>${count.toLocaleString("cs-CZ")}</em>` : ""}</span></label>`;
    return c.html(
      layout("Nabídky", "/", html`
        <div class="ph"><div><h1>Nabídky</h1><p>Nové pronájmy z ${sources.length} zdrojů, ohodnocené AI.</p></div></div>
        <form class="filters" hx-get="/rows" hx-target="#rows" hx-trigger="change, input delay:400ms from:input[name=q]" hx-push-url="false" onsubmit="return false">
          <div class="seg" role="radiogroup" aria-label="Stav">${seg("sent", "Poslané", m("sent"))}${seg("interesting", "Zajímavé", m("interesting"))}${seg("contacted", "Kontaktované", m("contacted"))}${seg("viewing", "Prohlídky", m("viewing"))}${seg("notinterested", "Nezajímavé", m("notinterested"))}${seg("pending", "Čekající", n("pending"))}${seg("skipped", "Zamítnuté", n("skipped"))}${seg("duplicate", "Duplicity", n("duplicate"))}${seg("seeded", "První načtení", n("seeded"))}${seg("all", "Vše", null)}</div>
          <div class="br"></div>
          <div class="field grow">${ICON.search}<input type="search" name="q" placeholder="Hledat ulici, text…" value="${q.q ?? ""}" aria-label="Hledat"></div>
          <select name="source" aria-label="Zdroj"><option value="">Všechny zdroje</option>${sources.map((s) => opt(s, sourceLabel(s), q.source))}</select>
          <select name="sort" aria-label="Řazení">${opt("new", "Nejnovější", q.sort)}${opt("score", "Nejlepší skóre", q.sort)}${opt("price", "Nejlevnější", q.sort)}</select>
          <label class="check"><input type="hidden" name="active" value="0"><input type="checkbox" name="active" value="1" ${q.active !== "0" ? "checked" : ""}>jen aktivní</label>
        </form>
        <div class="list" id="rows">${listItems(list, q, offset)}</div>`),
    );
  });

  app.get("/rows", (c) => {
    const q = listQuery(c);
    const { list, offset } = rows(q);
    return c.html(listItems(list, q, offset));
  });

  app.get("/l/:id", (c) => {
    const id = Number(c.req.param("id"));
    const p = db.getPending(id);
    const s = db.getStored(id);
    if (!p || !s) return c.notFound();
    const l = p.listing;
    const ai = p.ai;
    const ctx = alertContext(db, p);
    const history = db.priceHistory(id);
    const members = p.groupId != null ? db.groupMembers(p.groupId).filter((m) => m.id !== id) : [];
    const row = (k: string, v: unknown) => (v == null || v === "" ? "" : html`<dt>${k}</dt><dd>${String(v)}</dd>`);
    const portal = knownMonthlyTotal(l);
    const sum = monthlyTotal(l, ai);
    const portalFees = l.fees.total ?? (l.fees.service != null || l.fees.utilities != null ? (l.fees.service ?? 0) + (l.fees.utilities ?? 0) : null);
    const maps = l.gps ? `https://www.google.com/maps/search/?api=1&query=${l.gps.lat},${l.gps.lng}` : l.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.address)}` : null;
    const deposit = l.depositCzk ?? ai?.deposit_czk ?? null;
    const commission = l.commissionCzk ?? ai?.commission_czk ?? null;
    const furnished = { yes: "vybavený", partly: "částečně vybavený", no: "nevybavený" }[(l.furnished ?? ai?.furnished ?? "") as "yes"];
    const tag = (label: string, v: boolean | null | undefined) =>
      v == null ? html`<span class="tag" title="Neuvedeno">${label} ?</span>` : v ? html`<span class="tag yes">${ICON.check}${label}</span>` : html`<span class="tag no" title="Ne">${label}</span>`;
    const contact = [l.contact?.kind === "private" ? "soukromník" : l.contact?.agency, l.contact?.name].filter(Boolean).join(" · ");
    const long = (l.description?.length ?? 0) > 900;
    const my = db.sql.prepare("SELECT feedback, feedback_teach, contacted_at, viewing_at, viewing_note FROM listings WHERE id = ?").get(id) as Pick<Row, "feedback" | "contacted_at" | "viewing_at" | "viewing_note"> & { feedback_teach: number };
    const act = (path: string, name: string, value: string, label: H | string, cls = "") =>
      html`<form method="post" action="/l/${id}/${path}" style="display:inline"><button class="btn ${cls}" name="${name}" value="${value}">${label}</button></form>`;
    const myCard = html`<section class="card"><h2>Můj stav</h2>
      <div class="btns">
        <form method="post" action="/l/${id}/interest" id="interest" style="display:inline">
          ${my.feedback === "up" ? html`<button class="btn ok" name="v" value="clear">${ICON.check}Zajímavý</button>` : html`<button class="btn" name="v" value="up">Zajímavý</button>`}
          ${my.feedback === "down" ? html`<button class="btn bad" name="v" value="clear">${ICON.x}Nezajímavý</button>` : html`<button class="btn" name="v" value="down">Nezajímavý</button>`}
          ${my.feedback ? "" : html`<input type="hidden" name="teach_shown" value="1">`}
        </form>
        ${my.contacted_at ? act("contacted", "v", "0", html`${ICON.check}Kontaktováno ${formatDateTime(my.contacted_at)}`, "ok") : act("contacted", "v", "1", html`${ICON.mail}Kontaktoval jsem`)}
      </div>
      ${
        my.feedback
          ? html`<form method="post" action="/l/${id}/teach" class="mut" style="margin-top:8px;font-size:13px">${my.feedback_teach ? "🧠 AI se z tohoto hodnocení učí." : "AI se z tohoto hodnocení neučí (jiný důvod než vkus)."}
              <button class="btn" style="margin-left:6px" name="v" value="${my.feedback_teach ? "0" : "1"}">${my.feedback_teach ? "Neučit AI" : "Učit AI"}</button></form>`
          : html`<label class="check" style="display:flex;margin-top:10px;font-size:13px"><input type="checkbox" name="teach" value="1" form="interest" checked>Ať se z hodnocení učí AI (odškrtni, když jde o jiný důvod, např. termín nebo už pronajato)</label>`
      }
      <form method="post" action="/l/${id}/viewing" style="margin-top:14px">
        <h3>Prohlídka</h3>
        <div class="btns" style="margin-top:6px"><input type="datetime-local" name="at" value="${my.viewing_at ?? ""}" aria-label="Datum a čas prohlídky" required>
          <button class="btn pri" name="v" value="save">${my.viewing_at ? "Změnit" : "Uložit"}</button>${my.viewing_at ? html`<button class="btn" name="v" value="clear" formnovalidate>Zrušit</button>` : ""}</div>
        <input name="note" class="full" style="margin-top:8px" placeholder="Poznámka (adresa, s kým, co se zeptat…)" value="${my.viewing_note ?? ""}" maxlength="500">
      </form></section>`;

    const stats = html`<div class="stats">
      <div class="stat"><span>Měsíčně celkem</span><b>${czk(sum)}</b><small>${sum == null ? "neuvedeno" : sum === portal ? "dle portálu" : ai?.monthly_costs.fees_estimated ? "odhad AI" : "dle AI"}</small></div>
      <div class="stat"><span>Nájem</span><b>${czk(l.rentCzk)}</b><small>${portalFees != null ? `+ ${czk(portalFees)} poplatky` : ctx.market ? `${Math.round(ctx.market.perM2)} Kč/m² (medián ${Math.round(ctx.market.median)})` : l.areaM2 && l.rentCzk ? `${Math.round(l.rentCzk / l.areaM2)} Kč/m²` : ""}</small></div>
      ${l.areaM2 || l.disposition ? html`<div class="stat"><span>Byt</span><b>${l.disposition ?? "?"}</b><small>${l.areaM2 ? `${l.areaM2} m²` : "plocha neuvedena"}${l.floor ?? ai?.floor ? ` · ${l.floor ?? ai?.floor}. patro` : ""}</small></div>` : ""}
      ${ctx.transit ? html`<div class="stat"><span>Do centra MHD</span><b>~${ctx.transit.toCentreMin} min</b><small>ráno ve všední den</small></div>` : l.gps ? html`<div class="stat"><span>Od centra</span><b>${distanceKm(l.gps, profile.area.center).toFixed(1)} km</b><small>vzdušně</small></div>` : ""}
    </div>`;

    const aiCard = ai
      ? html`<section class="card">
          <div class="ai-head">${scorePill(ai, false)}<div><h2>Hodnocení AI</h2><div class="mut">${VERDICT_TEXT[ai.verdict] ?? ai.verdict}</div></div></div>
          <p class="quote">${ai.headline_cs}</p>
          ${ai.warnings_cs.length ? html`<div class="note bad"><b>Pozor</b><span>${ai.warnings_cs.join(" · ")}</span></div>` : ""}
          ${ai.verdict_reasons.length ? html`<div class="note neu"><b>Proč</b><span>${ai.verdict_reasons.join(" · ")}</span></div>` : ""}
          <div class="pc">
            <div class="ok"><h3>Klady</h3><ul class="list-plain">${ai.pros_cs.map((x) => html`<li>${x}</li>`)}</ul></div>
            <div class="bad"><h3>Zápory</h3><ul class="list-plain">${ai.cons_cs.map((x) => html`<li>${x}</li>`)}</ul></div>
          </div>
          ${ai.photo_notes_cs ? html`<h3 style="margin-top:16px">Z fotek</h3><p class="mut" style="margin:4px 0 0">${ai.photo_notes_cs}</p>` : ""}
        </section>
        <section class="card"><h2>Návrh zprávy</h2><pre class="draft">${draftWithSignature(ai.message_draft_cs, profile)}</pre>
          <div class="btns">
            ${l.contact?.phone ? html`<a class="btn" href="/go/sms/${id}">${ICON.msg}SMS</a><a class="btn" href="/go/wa/${id}" target="_blank" rel="noopener">${ICON.msg}WhatsApp</a>` : ""}
            ${l.contact?.email ? html`<a class="btn" href="/go/mail/${id}">${ICON.mail}E-mail</a>` : ""}
            ${!l.contact?.phone && !l.contact?.email ? html`<span class="mut">Kontakt v inzerátu chybí – odpověz přes portál.</span>` : ""}
          </div></section>`
      : "";

    return c.html(
      layout(l.title || "Nabídka", "", html`
        <a class="back" href="/">${ICON.back}Nabídky</a>
        <div class="hero"><div>
          <h1>${[l.disposition, l.areaM2 ? `${l.areaM2} m²` : null, l.district ?? l.city].filter(Boolean).join(" · ") || l.title || "Nabídka"}</h1>
          <div class="sub">${badge({ notify_status: s.notifyStatus, verdict: p.verdict, removed_at: s.removedAt })}${mine(my)}<span class="sep"></span>${sourceLabel(l.source)}<span class="sep">·</span>nalezeno ${formatDateTime(s.firstSeenAt)}</div>
          <div class="orig-t">${l.title}</div>
        </div><div class="btns">
          ${maps ? html`<a class="btn" href="${maps}" target="_blank" rel="noopener">${ICON.pin}Mapa</a>` : ""}
          <a class="btn pri" href="${l.url}" target="_blank" rel="noopener">Otevřít inzerát${ICON.ext}</a>
        </div></div>
        ${l.images.length ? html`<div class="photos">${l.images.slice(0, 60).map((u) => html`<img loading="lazy" src="${u}" alt="" onerror="this.remove()">`)}</div>` : html`<p class="mut">Inzerát je bez fotek.</p>`}
        ${stats}
        <div class="cols">
          <div class="stack">
            ${aiCard}
            ${l.description ? html`<section class="card"><h2>Popis</h2><div class="${long ? "clip" : ""}"><p class="desc">${l.description}</p></div>
              ${long ? html`<button class="btn" style="margin-top:10px" onclick="this.previousElementSibling.classList.remove('clip');this.remove()">Zobrazit celý popis</button>` : ""}</section>` : ""}
            ${p.reasons.length ? html`<div class="reasons">Pre-filtr / AI: ${p.reasons.join(", ")}</div>` : ""}
          </div>
          <aside class="stack">
            ${myCard}
            <section class="card"><h2>Cena</h2><dl class="kv">
              ${row("Nájem", czk(l.rentCzk))}${row("Poplatky", portalFees != null ? czk(portalFees) : null)}
              ${row("Celkem (portál)", portal != null && portal !== l.rentCzk ? czk(portal) : null)}${row("Celkem (AI)", ai?.monthly_costs.total_czk != null ? `${czk(ai.monthly_costs.total_czk)}${ai.monthly_costs.fees_estimated ? " (odhad)" : ""}` : null)}
              ${row("Rozpis", ai?.monthly_costs.fees_breakdown_cs ?? l.fees.note)}${row("Kauce", deposit != null ? czk(deposit) : null)}${row("Provize", commission != null ? czk(commission) : null)}
              ${ctx.market ? row("Kč/m²", `${Math.round(ctx.market.perM2)} (medián ${ctx.market.area} ${Math.round(ctx.market.median)}, ${ctx.market.samples} nabídek)`) : ""}
            </dl>${history.length > 1 ? html`<h3>Vývoj ceny</h3><dl class="kv">${history.map((h) => row(formatDateTime(h.seen_at), `${czk(h.rent_czk)}${h.fees_total_czk != null ? ` + ${czk(h.fees_total_czk)}` : ""}`))}</dl>` : ""}</section>
            <section class="card"><h2>Byt</h2><dl class="kv">
              ${row("Adresa", l.address)}${row("Patro", l.floor ?? ai?.floor)}${row("Vybavení", furnished)}${row("Volné od", l.availableFrom ?? ai?.available_from)}${row("Min. nájem", ai?.min_lease_months ? `${ai.min_lease_months} měs.` : null)}
              ${row("Kontakt", contact)}${row("Telefon", l.contact?.phone)}${row("E-mail", l.contact?.email)}
            </dl>${ai ? html`<div class="tags">${tag("Výtah", ai.has_lift)}${tag("Balkon", ai.balcony)}${tag("Parkování", ai.parking)}${tag("Sklep", ai.cellar)}${tag("Vana", ai.bathtub)}${tag("Zvířata", l.petsAllowed ?? ai.pets_allowed)}${tag("Trvalý pobyt", ai.permanent_residence)}</div>` : ""}</section>
            ${ctx.transit || ctx.stops.length || l.gps ? html`<section class="card"><h2>Doprava</h2><dl class="kv">
              ${row("Od centra", l.gps ? `${distanceKm(l.gps, profile.area.center).toFixed(1)} km vzdušně` : null)}
              ${ctx.transit ? html`${row("Do centra", `~${ctx.transit.toCentreMin} min ráno (vč. ${ctx.transit.walkMin} min pěšky na ${ctx.transit.stop}${ctx.transit.lines.length ? `, ${ctx.transit.lines.join(", ")}` : ""})${ctx.placeNote ? ` – ${ctx.placeNote}` : ""}`)}${row("V noci", nightText(ctx.transit.night))}` : ""}
            </dl>${ctx.stops.length ? html`<h3>Zastávky</h3><ul class="stops">${ctx.stops.map((st) => html`<li><b>${st.name}</b> <span class="mut">· ${st.walkMin} min pěšky</span><div>${linesText(st.lines, 8)}</div></li>`)}</ul>` : ""}</section>` : ""}
            ${members.length ? html`<section class="card"><h2>Stejný byt jinde</h2><ul class="stops">${members.map((m) => html`<li><a href="/l/${m.id}">${sourceLabel(m.listing.source)}</a> <span class="mut">· ${czk(m.listing.rentCzk)} · ${formatDateTime(m.firstSeenAt)}</span></li>`)}</ul></section>` : ""}
          </aside>
        </div>`),
    );
  });

  app.get("/map", (c) => {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const pts = db.sql
      .prepare("SELECT * FROM listings WHERE lat IS NOT NULL AND notify_status IN ('sent','pending') AND removed_at IS NULL AND first_seen_at >= ? ORDER BY id DESC LIMIT 500")
      .all(since) as unknown as Row[];
    const data = pts.map((r) => {
      const ai = r.ai_json ? (JSON.parse(r.ai_json) as AiResult) : null;
      return { id: r.id, lat: r.lat, lng: r.lng, v: r.verdict, s: ai?.fit_score ?? null, t: [r.disposition, r.area_m2 ? `${r.area_m2} m²` : null, r.district].filter(Boolean).join(" · "), p: czk(total(r)) };
    });
    return c.html(
      layout("Mapa", "/map", html`
        <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
        <div class="ph"><div><h1>Mapa</h1><p>Poslané a čekající nabídky za posledních 30 dní · ${data.length}</p></div>
          <div class="legend"><span><i style="background:#2f7a4a"></i>vhodná</span><span><i style="background:#c9921a"></i>možná</span></div></div>
        <div id="map"></div>
        <script>
          const pts = ${raw(JSON.stringify(data).replace(/</g, "\\u003c"))};
          const map = L.map("map").setView([${profile.area.center.lat}, ${profile.area.center.lng}], 12);
          L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(map);
          const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
          for (const p of pts) {
            const color = p.v === "maybe" ? "#c9921a" : "#2f7a4a";
            L.circleMarker([p.lat, p.lng], { radius: 8, weight: 2, color: "#fff", fillColor: color, fillOpacity: 0.95 }).addTo(map)
              .bindPopup('<a href="/l/' + p.id + '"><b>' + esc(p.t) + '</b></a><br>' + esc(p.p) + (p.s != null ? ' · AI ' + p.s : ''));
          }
        </script>`),
    );
  });

  app.get("/sources", (c) => {
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const counts = new Map(db.countsSince(since).map((x) => [x.source, x]));
    const runs = db.sql.prepare("SELECT source, started_at, outcome, detail FROM source_runs ORDER BY id DESC LIMIT 40").all() as Array<{ source: string; started_at: string; outcome: string; detail: string }>;
    const ai24 = db.aiUsageSince(since);
    const ai7 = db.aiUsageSince(new Date(Date.now() - 7 * 86_400_000).toISOString());
    const okCls = (s: string) => (s === "ok" ? "ok" : s === "empty" ? "warn" : "bad");
    const states = db.allSourceStates();
    const healthy = states.filter((s) => s.status === "ok").length;
    const new24 = [...counts.values()].reduce((a, x) => a + (x.new_items ?? 0), 0);
    const fail24 = [...counts.values()].reduce((a, x) => a + (x.failures ?? 0), 0);
    const aiFailing = db.getMeta("ai_failing");
    const k = (n: number) => `${Math.round(n / 1000).toLocaleString("cs-CZ")}k`;
    const numCell = (v: number, hot = false) => html`<td class="n ${v === 0 ? "zero" : hot ? "hot" : ""}">${v}</td>`;
    return c.html(
      layout("Zdroje", "/sources", html`
        <div class="ph"><div><h1>Zdroje</h1><p>Stav stahování a AI za posledních 24 hodin.</p></div></div>
        <div class="stats">
          <div class="stat"><span>Zdroje v pořádku</span><b>${healthy} / ${states.length}</b><small>${healthy === states.length ? "vše běží" : "některé mají potíže"}</small></div>
          <div class="stat"><span>Nové inzeráty</span><b>${new24}</b><small>za 24 h</small></div>
          <div class="stat"><span>Chyby stahování</span><b style="${fail24 ? "color:var(--bad)" : ""}">${fail24}</b><small>za 24 h</small></div>
          <div class="stat"><span>AI hodnocení</span><b>${ai24.calls}</b><small>Ø ${Math.round(ai24.avgMs / 1000)} s · ${ai24.failures} chyb</small></div>
        </div>
        <div class="tbl"><table><thead><tr><th>Zdroj</th><th>Stav</th><th class="n">Běhy</th><th class="n">Nové</th><th class="n">Chyby</th><th class="hide-s">Naposledy OK</th><th class="hide-s">Detail</th></tr></thead><tbody>
        ${states.map((s) => {
          const x = counts.get(s.source);
          return html`<tr><td><b>${sourceLabel(s.source)}</b></td><td><span class="chip ${okCls(s.status)}">${s.status}</span></td>${numCell(x?.runs ?? 0)}${numCell(x?.new_items ?? 0)}${numCell(x?.failures ?? 0, true)}
            <td class="mut hide-s">${s.last_ok_at ? formatDateTime(s.last_ok_at) : "–"}</td><td class="mut hide-s wrap">${s.status_detail ?? ""}${s.backoff_until ? html` · další pokus ${formatDateTime(s.backoff_until)}` : ""}</td></tr>`;
        })}</tbody></table></div>
        <div class="section-t"><h2>AI</h2>${aiFailing ? html`<span class="chip bad">${aiFailing}</span>` : html`<span class="chip ok">v pořádku</span>`}</div>
        <div class="tbl"><table><thead><tr><th>Období</th><th class="n">Hodnocení</th><th class="n">Chyby</th><th class="n">Vstup</th><th class="n hide-s">z cache</th><th class="n">Výstup</th></tr></thead><tbody>
          <tr><td>24 hodin</td><td class="n">${ai24.calls}</td>${numCell(ai24.failures, true)}<td class="n">${k(ai24.input)}</td><td class="n hide-s">${k(ai24.cached)}</td><td class="n">${k(ai24.output)}</td></tr>
          <tr><td>7 dní</td><td class="n">${ai7.calls}</td>${numCell(ai7.failures, true)}<td class="n">${k(ai7.input)}</td><td class="n hide-s">${k(ai7.cached)}</td><td class="n">${k(ai7.output)}</td></tr>
        </tbody></table></div>
        <div class="section-t"><h2>Poslední běhy</h2></div>
        <div class="tbl"><table><thead><tr><th>Čas</th><th>Zdroj</th><th>Výsledek</th><th>Detail</th></tr></thead><tbody>${runs.map((r) => html`<tr><td class="mut num" style="white-space:nowrap">${formatDateTime(r.started_at)}</td><td>${sourceLabel(r.source)}</td><td><span class="chip ${okCls(r.outcome)}">${r.outcome}</span></td><td class="mut wrap">${r.detail}</td></tr>`)}</tbody></table></div>`),
    );
  });

  // Telegram buttons only allow http(s) links: the SMS button points here and is redirected to the phone's SMS app.
  app.get("/go/sms/:id", (c) => {
    const p = db.getPending(Number(c.req.param("id")));
    const phone = p?.listing.contact?.phone?.replace(/[^\d+]/g, "");
    if (!p || !phone) return c.text("Telefon není k dispozici.", 404);
    const body = p.ai?.message_draft_cs ? draftWithSignature(p.ai.message_draft_cs, profile) : "";
    return c.redirect(`sms:${phone}${body ? `?body=${encodeURIComponent(body)}` : ""}`, 302);
  });

  app.get("/go/wa/:id", (c) => {
    const p = db.getPending(Number(c.req.param("id")));
    const phone = p?.listing.contact?.phone;
    if (!p || !phone) return c.text("Telefon není k dispozici.", 404);
    return c.redirect(waUrl(phone, p.ai?.message_draft_cs ? draftWithSignature(p.ai.message_draft_cs, profile) : ""), 302);
  });

  // E-mail to the landlord: opens your phone's mail app with the AI draft filled in.
  app.get("/go/mail/:id", (c) => {
    const p = db.getPending(Number(c.req.param("id")));
    const to = p?.listing.contact?.email;
    if (!p || !to) return c.text("E-mail není k dispozici.", 404);
    const body = p.ai?.message_draft_cs ? draftWithSignature(p.ai.message_draft_cs, profile) : "";
    return c.redirect(mailtoUrl(to, `Dotaz k inzerátu: ${p.listing.title}`.slice(0, 150), body), 302);
  });

  // Reply to a forwarded e-mail.
  app.get("/go/reply", (c) => {
    const to = c.req.query("to") ?? "";
    if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(to)) return c.text("Neplatná adresa.", 400);
    return c.redirect(mailtoUrl(to, replySubject(c.req.query("subject") ?? "")), 302);
  });

  app.get("/health", (c) => c.text("ok"));
  // ---- Eval set: you label listings, the page shows how often the AI agreed. --------------------------------
  const LABEL_TEXT: Record<Label, string> = { good: "chci", maybe: "možná", bad: "nechci" };
  const LABEL_CLS: Record<Label, string> = { good: "ok", maybe: "warn", bad: "bad" };
  const OUTCOME: Record<string, H> = {
    ok: html`<span class="chip ok">shoda</span>`,
    missed: html`<span class="chip bad">AI by ji zahodila</span>`,
    noise: html`<span class="chip warn">zbytečné upozornění</span>`,
    unjudged: html`<span class="chip">bez AI</span>`,
  };
  const labelChip = (l: Label) => html`<span class="chip plain ${LABEL_CLS[l]}">${LABEL_TEXT[l]}</span>`;
  const aiChip = (v: string | null, score: number | null) =>
    v ? html`<span class="chip plain ${verdictCls(v)}">${VERDICT_TEXT[v] ?? v}${score != null ? ` · ${score}` : ""}</span>` : html`<span class="faint">–</span>`;

  app.get("/eval", (c) => {
    const target = Number(db.getMeta("eval_target") ?? 30);
    const ids = db.evalIds(target);
    const labelled = db.labelled();
    const done = new Set(labelled.map((l) => l.id));
    const wanted = c.req.query("id");
    const nextId = wanted ? Number(wanted) : ids.find((id) => !done.has(id));
    const p = nextId ? db.getPending(nextId) : undefined;
    const last = labelled.find((l) => String(l.id) === c.req.query("last"));
    const sum = summarize(labelled.map((l) => ({ label: l.label, verdict: l.aiVerdict })));
    const inSample = labelled.filter((l) => ids.includes(l.id)).length;
    const pct = ids.length ? Math.round((inSample / ids.length) * 100) : 0;

    let card: H = html`<section class="card" style="text-align:center;padding:32px 20px"><h2>Hotovo</h2><p class="mut">Ohodnoceno všech ${ids.length} nabídek.</p>
      <form method="post" action="/eval/more"><button class="btn pri">Přidat dalších 10</button></form></section>`;
    if (p) {
      const l = p.listing;
      const ctx = alertContext(db, p);
      const t = knownMonthlyTotal(l);
      card = html`<section class="card">
        <div class="ph" style="margin-bottom:12px"><div>
          <div class="mut">${inSample + (done.has(p.id) ? 0 : 1)} / ${ids.length}<span class="sep">·</span>${sourceLabel(l.source)}</div>
          <h1 style="margin-top:4px">${[l.disposition ?? "?", l.areaM2 ? `${l.areaM2} m²` : null].filter(Boolean).join(" · ")} · ${czk(l.rentCzk)}</h1>
          ${t != null && t !== l.rentCzk ? html`<div class="mut">celkem dle portálu ${czk(t)}</div>` : ""}
        </div><div class="btns"><a class="btn" href="/l/${p.id}">Detail</a><a class="btn" href="${l.url}" target="_blank" rel="noopener">Inzerát${ICON.ext}</a></div></div>
        <div style="font-weight:550">${l.title}</div>
        <div class="mut">${l.address ?? l.district ?? l.city ?? ""}${l.gps ? ` · ${distanceKm(l.gps, profile.area.center).toFixed(1)} km od centra` : ""}</div>
        ${ctx.stops.length ? html`<ul class="stops" style="margin-top:10px">${ctx.stops.map((s) => html`<li><b>${s.name}</b> <span class="mut">· ${s.walkMin} min pěšky</span><div>${linesText(s.lines)}</div></li>`)}</ul>` : ""}
        ${l.images.length ? html`<div class="photos" style="margin-top:14px">${l.images.slice(0, 60).map((u) => html`<img loading="lazy" src="${u}" alt="" onerror="this.remove()">`)}</div>` : ""}
        ${l.description ? html`<div class="clip" style="max-height:340px"><p class="desc">${l.description.slice(0, 4000)}</p></div>
          <button type="button" class="btn" style="margin-top:8px" onclick="this.previousElementSibling.classList.remove('clip');this.previousElementSibling.style.maxHeight='none';this.remove()">Zobrazit celý popis</button>` : ""}
        <form method="post" action="/eval/${p.id}" style="margin-top:20px;padding-top:18px;border-top:1px solid var(--bd)">
          <h2>Chtěl bys o tomhle bytu dostat upozornění?</h2><div class="mut">Co řekla AI, uvidíš až potom.</div>
          <input name="note" class="full" placeholder="Poznámka (nepovinné), např. proč ne" style="margin-top:12px">
          <div class="vote"><button class="btn ok" name="label" value="good">Ano, chci</button><button class="btn" name="label" value="maybe">Možná</button><button class="btn bad" name="label" value="bad">Ne</button>
          <button class="btn skip" name="label" value="skip" formaction="/eval/${p.id}?skip=1">Přeskočit</button></div>
        </form></section>`;
    }

    return c.html(
      layout("Hodnocení AI", "/eval", html`
        <div class="ph"><div><h1>Jak dobře AI vybírá?</h1><p>Ohodnoť nabídky, jako bys je viděl poprvé. Pak uvidíš, kde se AI s tebou shodla a kde ne.</p></div></div>
        <div class="stats">
          <div class="stat"><span>Ohodnoceno</span><b>${inSample} / ${ids.length}</b><div class="progress"><i style="width:${pct}%"></i></div></div>
          <div class="stat"><span>Shoda s AI</span><b>${sum.ok}</b><small>${sum.total ? `${Math.round((sum.ok / sum.total) * 100)} %` : "–"}</small></div>
          <div class="stat"><span>AI by zahodila chtěnou</span><b style="${sum.missed ? "color:var(--bad)" : ""}">${sum.missed}</b><small>nejhorší chyba</small></div>
          <div class="stat"><span>Zbytečná upozornění</span><b>${sum.noise}</b><small>${sum.good ? `z ${sum.good} chtěných ${sum.goodAsMatch}× „vhodná“` : ""}</small></div>
        </div>
        ${last ? html`<section class="card" style="margin-bottom:16px"><div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center"><span class="mut">Předchozí:</span> ty ${labelChip(last.label)} AI ${aiChip(last.aiVerdict, last.aiScore)} ${OUTCOME[outcome(last.label, last.aiVerdict)]} <a href="/eval?id=${last.id}" style="margin-left:auto">změnit</a></div>
          ${last.reasons.length ? html`<div class="reasons" style="margin-top:6px">${last.reasons.join(" · ")}</div>` : ""}</section>` : ""}
        ${card}
        ${labelled.length ? html`<div class="section-t"><h2>Ohodnocené</h2><span class="mut">${labelled.length}</span></div><div class="tbl"><table><thead><tr><th style="width:32%">Byt</th><th>Ty</th><th>AI</th><th>Výsledek</th><th></th></tr></thead><tbody>
          ${[...labelled].reverse().map((r) => html`<tr><td class="wrap"><a href="/l/${r.id}">${r.title}</a>${r.note ? html`<div class="mut">${r.note}</div>` : ""}</td><td>${labelChip(r.label)}</td>
            <td>${aiChip(r.aiVerdict, r.aiScore)}${r.reasons.length ? html`<div class="reasons">${r.reasons.join(" · ")}</div>` : ""}</td><td>${OUTCOME[outcome(r.label, r.aiVerdict)]}</td><td class="n"><a href="/eval?id=${r.id}">změnit</a></td></tr>`)}
        </tbody></table></div>` : ""}`),
    );
  });

  // Same-origin check for the dashboard's few write endpoints (it's on Tailscale only, but cheap to have).
  const sameOrigin = (c: { req: { header: (n: string) => string | undefined } }) => {
    const origin = c.req.header("origin");
    return !origin || new URL(origin).host === c.req.header("host");
  };

  app.post("/l/:id/interest", async (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    const id = Number(c.req.param("id"));
    const body = await c.req.parseBody();
    const v = String(body.v ?? "");
    if (v !== "up" && v !== "down" && v !== "clear") return c.text("bad value", 400);
    // The "learn from it" checkbox is on the form only before the first rating; later the choice is kept.
    db.setFeedback(id, v === "clear" ? null : v, body.teach_shown ? body.teach === "1" : undefined);
    return c.redirect(`/l/${id}`, 303);
  });

  app.post("/l/:id/teach", async (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    const id = Number(c.req.param("id"));
    db.setFeedbackTeach(id, String((await c.req.parseBody()).v ?? "") === "1");
    return c.redirect(`/l/${id}`, 303);
  });

  app.post("/l/:id/contacted", async (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    const id = Number(c.req.param("id"));
    db.setContacted(id, String((await c.req.parseBody()).v ?? "") === "1");
    return c.redirect(`/l/${id}`, 303);
  });

  app.post("/l/:id/viewing", async (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    const id = Number(c.req.param("id"));
    const body = await c.req.parseBody();
    const at = String(body.at ?? "");
    if (body.v === "clear") db.setViewing(id, null, null);
    else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at)) db.setViewing(id, at, String(body.note ?? "").trim().slice(0, 500) || null);
    else return c.text("Neplatné datum.", 400);
    return c.redirect(`/l/${id}`, 303);
  });

  app.post("/eval/more", (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    db.setMeta("eval_target", String(Number(db.getMeta("eval_target") ?? 30) + 10));
    return c.redirect("/eval", 303);
  });

  app.post("/eval/:id", async (c) => {
    if (!sameOrigin(c)) return c.text("forbidden", 403);
    const id = Number(c.req.param("id"));
    const body = await c.req.parseBody();
    const label = String(body.label ?? "");
    if (label === "skip" || c.req.query("skip")) {
      // Move it to the end of the sample.
      const ids = db.evalIds(0).filter((x) => x !== id);
      db.setMeta("eval_ids", JSON.stringify([...ids, id]));
      return c.redirect("/eval", 303);
    }
    if (label !== "good" && label !== "maybe" && label !== "bad") return c.text("bad label", 400);
    db.setLabel(id, label, String(body.note ?? "").trim().slice(0, 500) || null);
    return c.redirect(`/eval?last=${id}`, 303);
  });

  return app;
}

/** wa.me link with the draft pre-filled (Czech numbers without a prefix get +420). */
export function waUrl(phone: string, text: string): string {
  let d = phone.replace(/\D/g, "");
  if (d.length === 9) d = `420${d}`;
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
}

export function startWeb(db: Db, profile: Profile, log: Logger, port: number): ServerType {
  const app = createApp(db, profile);
  return serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => log.info({ port: info.port }, "dashboard listening"));
}
