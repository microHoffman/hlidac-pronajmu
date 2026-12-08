import { load, type CheerioAPI } from "cheerio";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Fees, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import type { Source, SourceContext } from "./types.ts";

const BASE = "https://www.bravis.cz";
/** Rental flats in Brno and surroundings; `s=1-order-0` is page 1, newest first (the site default). */
const LIST_URL = `${BASE}/pronajem-bytu?s=1-order-0`;

// ---------------------------------------------------------------------------
// Czech price-text helpers (also used by the RE/MAX source).
// ---------------------------------------------------------------------------

/** "18 500 Kč/měsíc", "4.100 ,- Kč", "5000,-" → number; null when there is no amount. */
export function parseCzk(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = /(\d{1,3}(?:[.\s]\d{3})+|\d+)\s*(?:,\s*-\s*(?:Kč)?|Kč|CZK)/i.exec(text);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/\D/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** "01. 02. 2027" / "1. 2. 2027" / "01.01.2028" → "2027-02-01". */
export function parseCzDate(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = /(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(text);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

export interface PriceNote {
  service: number | null;
  utilities: number | null;
  total: number | null;
  depositCzk: number | null;
  commissionCzk: number | null;
}

/**
 * Read amounts from a free-text price note such as
 * "+ 3.000,- Kč zálohy na služby + elektřina přepis + 35 000 Kč depozit + provize RK".
 * Only amounts written next to a recognisable label are taken; optional extras (garage, parking) are ignored.
 */
export function parsePriceNote(text: string | null | undefined, rentCzk: number | null = null): PriceNote {
  const out: PriceNote = { service: null, utilities: null, total: null, depositCzk: null, commissionCzk: null };
  if (!text) return out;
  for (const raw of text.split("+")) {
    const seg = raw.toLowerCase();
    if (/bez\s+provize/.test(seg)) {
      out.commissionCzk = 0;
      continue;
    }
    // "provize ve výši jednoho nájmu" / "kauce ve výši 1 nájmu": one month's rent.
    const oneRent = rentCzk != null && /ve\s+výši\s+(jednoho|1)\s+(měsíčního\s+)?nájm/.test(seg) ? rentCzk : null;
    const amount = parseCzk(raw) ?? oneRent;
    if (amount == null) continue;
    if (/kauc|depozit|jistot|jistin/.test(seg)) out.depositCzk ??= amount;
    else if (/provize/.test(seg)) out.commissionCzk ??= amount;
    else if (/garáž|parkov|stání/.test(seg)) continue;
    else {
      const service = /služb|poplat|paušál|fond oprav/.test(seg);
      const utilities = /energi|elektř|plyn|náklady na/.test(seg);
      if (service && utilities) out.total = (out.total ?? 0) + amount;
      else if (utilities) out.utilities = (out.utilities ?? 0) + amount;
      else if (service || /záloh/.test(seg)) out.service = (out.service ?? 0) + amount;
    }
  }
  return out;
}

/** Fees from a price note; `total` is the sum of every known part. */
export function feesFromNote(note: string | null): Fees {
  const p = parsePriceNote(note);
  const parts = [p.service, p.utilities, p.total].filter((n): n is number => n != null);
  return {
    service: p.service,
    utilities: p.utilities,
    total: parts.length ? parts.reduce((a, b) => a + b, 0) : null,
    note: note || null,
  };
}

export function cleanText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function parseArea(text: string): number | null {
  const m = /(\d+(?:[.,]\d+)?)\s*m(?:²|2|\s*$)/i.exec(text);
  return m?.[1] ? Number(m[1].replace(",", ".")) : null;
}

/** "Hrozňatova, Brno - Židenice" → street, city, district. */
function parseLocation(text: string): Pick<Listing, "address" | "city" | "district"> {
  const loc = cleanText(text);
  if (!loc) return { address: null, city: null, district: null };
  const parts = loc.split(",").map((p) => p.trim());
  const place = parts.length > 1 ? parts[parts.length - 1]! : parts[0]!;
  const [city, district] = place.split(/\s+-\s+/).map((p) => p.trim());
  return { address: loc, city: city || null, district: district && district !== city ? district : null };
}

function idFromHref(href: string): string | null {
  return /-(\d{4,})\/?$/.exec(href)?.[1] ?? null;
}

function mapFurnished(text: string): Listing["furnished"] {
  const t = text.toLowerCase();
  if (!t || t.includes(" nebo ")) return null; // "ne nebo částečně" says nothing definite
  if (t.startsWith("částečně")) return "partly";
  if (t.startsWith("ano")) return "yes";
  if (t.startsWith("ne")) return "no";
  return null;
}

function parseFloor(text: string): number | null {
  const t = text.toLowerCase();
  if (t.startsWith("přízemí")) return 0;
  const m = /(-?\d+)\.\s*patro/.exec(t);
  return m?.[1] ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------

export function parseList(html: string): Listing[] {
  const $ = load(html);
  const items = $(".itemslist .initemslist > .item");
  const countText = cleanText($(".controls .count strong").first().text());
  if (!items.length) {
    if (countText === "0") return [];
    throw new SourceError("schema_changed", "Bravis list: no listing items found", { sample: html.slice(0, 5000) });
  }
  const out: Listing[] = [];
  items.each((_, el) => {
    const a = $(el).children("a").first();
    const href = a.attr("href") ?? "";
    const id = idFromHref(href);
    const title = cleanText(a.find(".desc h1").first().text());
    if (!id || !title) {
      throw new SourceError("schema_changed", `Bravis list: item without id/title (${href})`, { sample: $.html(el).slice(0, 3000) });
    }
    const l = emptyListing("bravis", id);
    l.url = new URL(href, BASE).toString();
    l.title = title;
    const price = a.find(".price").first();
    const note = cleanText(price.find("small").text());
    l.rentCzk = parseCzk(cleanText(price.clone().children("small").remove().end().text()));
    l.fees = feesFromNote(note);
    const pn = parsePriceNote(note, l.rentCzk);
    l.depositCzk = pn.depositCzk;
    l.commissionCzk = pn.commissionCzk;
    const params = a.find("ul.params li").map((_, li) => cleanText($(li).text())).get();
    l.disposition = normalizeDisposition(params[0] ?? title);
    l.areaM2 = params.map(parseArea).find((n) => n != null) ?? null;
    Object.assign(l, parseLocation(a.find(".location").first().text()));
    l.availableFrom = parseCzDate(a.find(".pict .state").first().text());
    const img = a.find("picture img").attr("src");
    l.images = img ? [new URL(img, BASE).toString()] : [];
    l.contact = { kind: "agency", agency: "Bravis" };
    l.raw = { title, note, params, state: cleanText(a.find(".pict .state").text()) };
    out.push(l);
  });
  return out;
}

/** Text of the first element matching `selector`, keeping <br> line breaks. */
export function textWithBreaks($: CheerioAPI, selector: string): string | null {
  const html = $(selector).first().html();
  if (html == null) return null;
  const withBreaks = html.replace(/\s+/g, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n");
  const text = load(withBreaks)
    .root()
    .text()
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || null;
}

export function mergeDetail(base: Listing, html: string): Listing {
  const $ = load(html);
  const main = $("main#property");
  if (!main.length || !$(".pdetail").length) {
    throw new SourceError("schema_changed", `Bravis detail ${base.sourceId}: property block missing`, { sample: html.slice(0, 5000) });
  }
  const l: Listing = { ...base };
  const title = cleanText($(".pdetail .content .main h1").first().text());
  if (title) l.title = title;

  const price = $(".pdetail .content .main .price").first();
  const note = cleanText(price.find("small").text());
  const rent = parseCzk(cleanText(price.clone().children("small").remove().end().text()));
  if (rent != null) l.rentCzk = rent;
  if (note) {
    l.fees = feesFromNote(note);
    const pn = parsePriceNote(note, l.rentCzk);
    l.depositCzk = pn.depositCzk ?? l.depositCzk;
    l.commissionCzk = pn.commissionCzk ?? l.commissionCzk;
  }

  const params: Record<string, string> = {};
  $(".info .params li").each((_, li) => {
    const label = cleanText($(li).find("small").first().text()).replace(/:$/, "").toLowerCase();
    if (label) params[label] = cleanText($(li).find("strong").first().text());
  });
  if (params["adresa"]) Object.assign(l, parseLocation(params["adresa"]));
  const area = parseArea(params["plocha"] ?? "");
  if (area != null) l.areaM2 = area;
  if (params["typ"]) l.disposition = normalizeDisposition(params["typ"]);
  if (params["patro"]) l.floor = parseFloor(params["patro"]);
  if (params["vybavenost"] != null) l.furnished = mapFurnished(params["vybavenost"]);

  const state = cleanText($(".pdetail .gallery .state").first().text());
  if (state) l.availableFrom = parseCzDate(state);
  l.description = textWithBreaks($, ".pdetail .desc") ?? l.description;

  const map = $("#map");
  const lat = Number(map.attr("data-gpslat"));
  const lng = Number(map.attr("data-gpslng"));
  if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) l.gps = { lat, lng };

  const photos = $(".pdetail a.gitem.photo")
    .map((_, a) => $(a).attr("href"))
    .get()
    .filter((h): h is string => !!h)
    .map((h) => new URL(h, BASE).toString());
  if (photos.length) l.images = photos;

  const profile = $("#profile p").first();
  const nameEl = profile.find("strong").first().clone();
  nameEl.find("br").replaceWith(" ");
  const name = cleanText(nameEl.text());
  const phone = cleanText(profile.find("a.phone").first().text());
  const email = (profile.find("a.mailto").attr("href") ?? "").replace(/^mailto:/i, "").trim();
  l.contact = { kind: "agency", agency: "Bravis", name: name || null, phone: phone || null, email: email || null };

  l.raw = { list: base.raw, detail: { params, note, state } };
  return l;
}

export const bravis: Source = {
  id: "bravis",
  label: "Bravis",
  schedule: { day: [30, 60], night: [110, 130] },
  async fetchLatest(ctx: SourceContext) {
    return parseList(await ctx.http.text(LIST_URL));
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.text(listing.url));
  },
};
