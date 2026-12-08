import { load, type CheerioAPI } from "cheerio";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { type Source, type SourceContext, portalConfig } from "./types.ts";

const BASE = "https://reality.idnes.cz";
/** District listings (profile portals.idnes.paths, e.g. "brno-mesto"); the default order is newest first. */
const listUrls = (ctx: SourceContext) => portalConfig(ctx, "idnes").paths.map((p) => `${BASE}/s/pronajem/byty/${p.replace(/^\/|\/$/g, "")}/`);
const ID_RE = /\/detail\/[^?#]*\/([0-9a-f]{24})\/?(?:[?#]|$)/;

/** Collapse whitespace, including the zero-width joiners and nbsp iDNES puts into prices. */
export function clean(s: string | null | undefined): string {
  return (s ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
}

/** "24 990 Kč/měsíc", "21.500 Kč", "4.100,- Kč" → number; null when no amount in CZK is present. */
export function parseCzk(text: string | null | undefined): number | null {
  const m = /(\d[\d\s.\u00a0]*)(?:,-+)?\s*Kč/i.exec(clean(text));
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/\D/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseArea(text: string | null | undefined): number | null {
  const m = /(\d+(?:[.,]\d+)?)\s*m(?:²|2)/i.exec(clean(text));
  return m?.[1] ? Number(m[1].replace(",", ".")) : null;
}

/** "11.09.2026" / "1. 2. 2027" → "2026-09-11"; anything else (e.g. "ihned") → null. */
export function parseCzDate(text: string | null | undefined): string | null {
  const m = /(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(clean(text));
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** "přízemí (1. NP …)" → 0, "3. patro (4. NP)" → 3, "4. NP" → 3. */
export function parseFloor(text: string | null | undefined): number | null {
  const t = clean(text).toLowerCase();
  if (!t) return null;
  if (t.startsWith("přízemí")) return 0;
  const patro = /(-?\d+)\.\s*patro/.exec(t);
  if (patro?.[1]) return Number(patro[1]);
  const np = /(-?\d+)\.\s*np/.exec(t);
  if (np?.[1]) return Number(np[1]) - 1;
  const pp = /(\d+)\.\s*pp/.exec(t);
  if (pp?.[1]) return -Number(pp[1]);
  return null;
}

export function parseFurnished(text: string | null | undefined): Listing["furnished"] {
  const t = clean(text).toLowerCase();
  if (!t) return null;
  if (t.includes("částečně")) return "partly";
  if (t.startsWith("ne") || t.startsWith("bez")) return "no";
  if (t.includes("zařízen") || t.includes("vybaven") || t === "ano") return "yes";
  return null;
}

/** "Svážná, Brno - Nový Lískovec" / "Dřínová, Tišnov, okres Brno-venkov" → city + district. */
function parseLocality(info: string): { city: string | null; district: string | null } {
  const parts = info.split(",").map((p) => p.trim()).filter((p) => p && !/^okres\s/i.test(p));
  const last = parts.at(-1);
  if (!last) return { city: null, district: null };
  const [city, ...rest] = last.split(" - ");
  return { city: city?.trim() || null, district: rest.join(" - ").trim() || null };
}

function listingId(href: string): string | null {
  return ID_RE.exec(href)?.[1] ?? null;
}

function canonicalUrl(href: string): string {
  const u = new URL(href, BASE);
  u.search = "";
  u.hash = "";
  return u.toString();
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** Parse one search result page. Throws schema_changed when the result list is missing. */
export function parseList(html: string): Listing[] {
  const $ = load(html);
  const total = Number(clean($(".c-products > .clearfix p").first().text()).replace(/\D/g, "") || NaN);
  const container = $(".c-products__list");
  if (container.length === 0) {
    if (total === 0 || /nenašli jsme|žádné inzeráty/i.test(clean($("main").text()))) return [];
    throw new SourceError("schema_changed", "iDNES list: result container .c-products__list not found", { sample: html.slice(0, 5000) });
  }
  const out: Listing[] = [];
  container.find(".c-products__item").each((_, el) => {
    const item = $(el);
    if (item.hasClass("c-products__item-advertisment")) return;
    const link = item.find("a.c-products__link").first();
    if (link.length === 0) return; // promo tiles, region specialist boxes
    const href = link.attr("href") ?? "";
    const id = listingId(href);
    if (!id) throw new SourceError("schema_changed", `iDNES list: unexpected detail link ${href}`, { sample: href });
    const l = emptyListing("idnes", id);
    l.url = canonicalUrl(href);
    l.title = capitalize(clean(item.find(".c-products__title").text()));
    const info = clean(item.find(".c-products__info").text());
    const price = clean(item.find(".c-products__price").text());
    l.disposition = normalizeDisposition(/byt[ua]?\s+(.*)$/i.exec(l.title)?.[1] ?? l.title);
    l.areaM2 = parseArea(l.title);
    l.rentCzk = parseCzk(price);
    l.address = info || null;
    Object.assign(l, parseLocality(info));
    const imgEl = item.find(".c-products__img img").first();
    const img = imgEl.attr("data-src") || imgEl.attr("src");
    l.images = img ? [img] : [];
    const brand = clean(link.attr("data-brand"));
    l.contact = brand ? { agency: brand } : null;
    l.raw = { id, href, title: l.title, info, price, brand: brand || null };
    out.push(l);
  });
  if (out.length === 0 && total !== 0) {
    throw new SourceError("schema_changed", "iDNES list: result container present but no listing cards found", { sample: html.slice(0, 5000) });
  }
  return out;
}

function definitions($: CheerioAPI): Map<string, string> {
  const map = new Map<string, string>();
  $(".b-definition-columns dt").each((_, el) => {
    const dt = $(el);
    const dd = dt.next("dd");
    if (dd.hasClass("advertisement")) return;
    const key = clean(dt.text()).toLowerCase();
    if (key) map.set(key, clean(dd.text()));
  });
  return map;
}

function pick(defs: Map<string, string>, re: RegExp): string | null {
  for (const [k, v] of defs) if (re.test(k)) return v;
  return null;
}

function dataLayerValue(html: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|-?\\d+(?:\\.\\d+)?|null)`).exec(html);
  if (!m?.[1] || m[1] === "null") return null;
  try {
    return String(JSON.parse(m[1]) as unknown);
  } catch {
    return null;
  }
}

/** Element text with <br> as line breaks and source-formatting newlines collapsed. */
export function textWithBreaks($: CheerioAPI, selector: string, drop = ""): string | null {
  const el = $(selector).first().clone();
  if (el.length === 0) return null;
  if (drop) el.find(drop).remove();
  el.find("br").replaceWith("\ue000");
  el.find("p").after("\ue000\ue000");
  const text = el
    .text()
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .replace(/ ?\ue000 ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || null;
}

/** Complete a list listing with the detail page HTML. */
export function mergeDetail(base: Listing, html: string): Listing {
  const $ = load(html);
  const header = $("header.b-detail");
  if (header.length === 0) {
    throw new SourceError("schema_changed", "iDNES detail: header.b-detail not found", { sample: html.slice(0, 5000) });
  }
  const defs = definitions($);
  const l: Listing = { ...base, raw: { list: base.raw, detail: Object.fromEntries(defs) } };

  const h1 = clean(header.find(".b-detail__title").text());
  if (h1) {
    l.title = h1;
    l.disposition = normalizeDisposition(/byt[ua]?\s+(.*)$/i.exec(h1)?.[1] ?? h1) ?? l.disposition;
    l.areaM2 = parseArea(h1) ?? l.areaM2;
  }
  l.rentCzk = parseCzk(header.find(".b-detail__price").text()) ?? l.rentCzk;
  const info = clean(header.find(".b-detail__info").text());
  if (info) l.address = info;

  const note = clean($(".wrapper-price-notes strong").text()) || null;
  l.fees = { ...l.fees, note };
  const feesText = pick(defs, /poplatk|služby|zálohy/);
  if (feesText) l.fees.total = parseCzk(feesText);

  const deposit = pick(defs, /kauce|jistota/);
  if (deposit != null) l.depositCzk = parseCzk(deposit);
  const commission = pick(defs, /provize/);
  if (commission != null) l.commissionCzk = /bez provize|^ne$|^0\s*kč/i.test(commission) ? 0 : parseCzk(commission);

  l.areaM2 = parseArea(pick(defs, /užitná plocha|podlahová plocha/)) ?? l.areaM2;
  l.floor = parseFloor(pick(defs, /^podlaží$/));
  l.furnished = parseFurnished(pick(defs, /^vybavení$/));
  l.availableFrom = parseCzDate(pick(defs, /nastěhování|k dispozici od/));
  l.description = textWithBreaks($, ".b-desc", "h2");

  const lat = Number(dataLayerValue(html, "listing_lat"));
  const lng = Number(dataLayerValue(html, "listing_lon"));
  if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0 && dataLayerValue(html, "listing_lat") != null) {
    l.gps = { lat, lng };
  }
  l.city = dataLayerValue(html, "listing_localityCity") ?? l.city;
  l.district = dataLayerValue(html, "listing_localityCityArea") ?? l.district;

  const images = $('a[data-fancybox="images"]')
    .map((_, a) => $(a).attr("href") ?? "")
    .get()
    .filter((u) => /^https?:\/\//.test(u) && /\.(jpe?g|png|webp)(\?|$)/i.test(u));
  if (images.length > 0) l.images = [...new Set(images)];

  const box = $(".b-detail-contact");
  const name = clean(box.find(".b-author__title").first().text()) || null;
  const tel = box.find('a[href^="tel:"]').first();
  const phone = clean(tel.text()) || clean(tel.attr("href")?.replace(/^tel:/, "")) || null;
  const mailHref = box.find('a[href^="mailto:"]').first().attr("href");
  const email = mailHref ? decodeURIComponent(mailHref.replace(/^mailto:/, "").split("?")[0] ?? "") || null : null;
  const agencyLink = box.find('a[href*="/rk/detail/"]').first();
  const agency = clean(agencyLink.text()) || dataLayerValue(html, "listing_brand") || base.contact?.agency || null;
  const isAgency = agencyLink.length > 0 || box.find('a[href*="/makler/detail/"]').length > 0;
  if (name || phone || email || agency) {
    l.contact = { name, phone, email, agency, kind: isAgency ? "agency" : null };
  }
  return l;
}

export const idnes: Source = {
  id: "idnes",
  label: "iDNES Reality",
  schedule: { day: [10, 15], night: [30, 45] },
  async fetchLatest(ctx: SourceContext) {
    const seen = new Set<string>();
    const out: Listing[] = [];
    for (const url of listUrls(ctx)) {
      for (const l of parseList(await ctx.http.text(url))) {
        if (seen.has(l.sourceId)) continue;
        seen.add(l.sourceId);
        out.push(l);
      }
    }
    return out;
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.text(listing.url));
  },
};
