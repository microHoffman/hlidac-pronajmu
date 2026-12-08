import { load } from "cheerio";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type GeoPoint, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { cleanText, feesFromNote, parseCzDate, parseCzk, parsePriceNote, textWithBreaks } from "./bravis.ts";
import { type Source, type SourceContext, portalConfig } from "./types.ts";

const BASE = "https://www.remax-czech.cz";
/** Page 1 of each district (profile portals.remax.paths, e.g. "jihomoravsky-kraj/brno"); default order is newest first. */
const listUrls = (ctx: SourceContext) => portalConfig(ctx, "remax").paths.map((p) => `${BASE}/reality/byty/pronajem/${p.replace(/^\/|\/$/g, "")}/`);

/** `49°13'01.2"N,16°34'09.2"E` → decimal degrees. */
export function parseDms(text: string | null | undefined): GeoPoint | null {
  if (!text) return null;
  const m = /(\d+)°\s*(\d+)'\s*([\d.]+)"\s*([NS])\s*,\s*(\d+)°\s*(\d+)'\s*([\d.]+)"\s*([EW])/.exec(text);
  if (!m) return null;
  const deg = (d: string, mi: string, s: string, h: string) => (Number(d) + Number(mi) / 60 + Number(s) / 3600) * (h === "S" || h === "W" ? -1 : 1);
  const lat = deg(m[1]!, m[2]!, m[3]!, m[4]!);
  const lng = deg(m[5]!, m[6]!, m[7]!, m[8]!);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat: round6(lat), lng: round6(lng) } : null;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** "ulice Střední, Brno – městská část Brno-Královo Pole" / "Mělčany, okres Brno-venkov" → address parts. */
export function parseAddress(text: string): Pick<Listing, "address" | "city" | "district"> {
  const parts = cleanText(text)
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^okres\b/i.test(p));
  let street: string | null = null;
  if (parts[0]?.toLowerCase().startsWith("ulice ")) street = parts.shift()!.slice(6).trim();
  const place = parts[0] ?? "";
  const [cityRaw, partRaw] = place.split(/\s*[–-]\s*městská část\s*/i);
  const city = cityRaw?.trim() || null;
  let district = partRaw?.trim() || null;
  // "Brno-Královo Pole" → "Královo Pole"; keep administrative names like "Brno-střed".
  if (district && city && district.startsWith(`${city}-`) && /^\p{Lu}/u.test(district.slice(city.length + 1))) {
    district = district.slice(city.length + 1);
  }
  const address = [street, district ? `${city} - ${district}` : city].filter(Boolean).join(", ") || null;
  return { address, city, district };
}

function idFromUrl(u: string): string | null {
  return /\/reality\/detail\/(\d+)\//.exec(u)?.[1] ?? null;
}

function areaFromText(text: string): number | null {
  const m = /(\d+(?:[.,]\d+)?)\s*m²/.exec(text);
  return m?.[1] ? Number(m[1].replace(",", ".")) : null;
}

export function parseList(html: string): Listing[] {
  const $ = load(html);
  const all = $("div.pl-items__item[data-url]");
  // Already rented offers ("Pronajato") stay listed for a while; skip them.
  const items = all.not(".pl-items__item--sold");
  if (!all.length) {
    if (/z\s+celkem\s+0\s+nalezen/i.test(cleanText($("body").text()))) return [];
    throw new SourceError("schema_changed", "RE/MAX list: no listing items found", { sample: html.slice(0, 5000) });
  }
  const out: Listing[] = [];
  items.each((_, el) => {
    const it = $(el);
    const path = it.attr("data-url") ?? "";
    const id = idFromUrl(path);
    const title = cleanText(it.attr("data-title"));
    if (!id || !title) {
      throw new SourceError("schema_changed", `RE/MAX list: item without id/title (${path})`, { sample: $.html(el).slice(0, 3000) });
    }
    const l = emptyListing("remax", id);
    l.url = new URL(path, BASE).toString();
    l.title = title;
    l.disposition = normalizeDisposition(title);
    l.areaM2 = areaFromText(title);
    l.rentCzk = parseCzk(cleanText(it.find(".pl-items__item-price").first().text()) || cleanText(it.attr("data-price")));
    Object.assign(l, parseAddress(it.find(".pl-items__item-info p").first().text()));
    l.gps = parseDms(it.attr("data-gps"));
    l.images = it
      .find(".pl-items__images img")
      .map((_, img) => $(img).attr("data-src") ?? $(img).attr("src"))
      .get()
      .filter((s): s is string => !!s);
    l.contact = { kind: "agency" };
    l.raw = { title, gps: it.attr("data-gps") ?? null, displayAddress: cleanText(it.attr("data-display-address")) };
    out.push(l);
  });
  return out;
}

/** Číslo podlaží counts the ground floor as 1; the app stores "patro" (ground floor = 0). */
function floorFromPodlazi(text: string | undefined): number | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (t.startsWith("přízemí")) return 0;
  const n = Number(/-?\d+/.exec(t)?.[0]);
  if (!Number.isFinite(n) || !/\d/.test(t)) return null;
  return n >= 1 ? n - 1 : n;
}

function mapFurnished(text: string | undefined): Listing["furnished"] {
  const t = (text ?? "").toLowerCase();
  if (t.startsWith("částečně")) return "partly";
  if (t.startsWith("ano")) return "yes";
  if (t.startsWith("ne")) return "no";
  return null;
}

function officeName(raw: string): string | null {
  const name = cleanText(raw).replace(/^RE\/?MAX\s*/i, "");
  return name ? `RE/MAX ${name}` : null;
}

export function mergeDetail(base: Listing, html: string): Listing {
  const $ = load(html);
  const header = $(".pd-header__title").first();
  if (!header.length || !$(".pd-detail-info").length) {
    throw new SourceError("schema_changed", `RE/MAX detail ${base.sourceId}: detail blocks missing`, { sample: html.slice(0, 5000) });
  }
  const l: Listing = { ...base };
  const title = cleanText(header.clone().children("span").remove().end().text());
  if (title) l.title = title;
  const rent = parseCzk(cleanText($(".pd-header__price").first().clone().children("div").remove().end().text()));
  if (rent != null) l.rentCzk = rent;

  const info: Record<string, string> = {};
  $(".pd-detail-info__row").each((_, row) => {
    const label = cleanText($(row).find(".pd-detail-info__label").text()).replace(/:$/, "").toLowerCase();
    if (label) info[label] = cleanText($(row).find(".pd-detail-info__value").text());
  });
  let note: string | null = null;
  $(".pd-table__row").each((_, row) => {
    if (/poznámka k ceně/i.test($(row).find(".pd-table__label").text())) note = cleanText($(row).find(".pd-table__value").text()) || null;
  });

  if (info["dispozice"]) l.disposition = normalizeDisposition(info["dispozice"]);
  const area = areaFromText(info["užitná plocha"] ?? "") ?? areaFromText(info["celková plocha"] ?? "");
  if (area != null) l.areaM2 = area;
  if (info["číslo podlaží"] != null) l.floor = floorFromPodlazi(info["číslo podlaží"]);
  if (info["vybaveno"] != null) l.furnished = mapFurnished(info["vybaveno"]);
  if (info["k nastěhování"]) l.availableFrom = parseCzDate(info["k nastěhování"]) ?? l.availableFrom;

  l.description = textWithBreaks($, '[ref="content-inner"]') ?? l.description;
  l.fees = feesFromNote(note);
  const pn = parsePriceNote(note, l.rentCzk);
  l.depositCzk = pn.depositCzk;
  l.commissionCzk = pn.commissionCzk;
  // Agents usually spell the deposit and commission out in the description ("Vratná kauce: 21.500,- Kč").
  for (const line of (l.description ?? "").split("\n")) {
    const lower = line.toLowerCase();
    if (l.depositCzk == null && /^(vratná\s+)?(kauce|jistota|jistina|depozit)\b/.test(lower)) l.depositCzk = parsePriceNote(line, l.rentCzk).depositCzk;
    if (l.commissionCzk == null && /^provize\b/.test(lower)) l.commissionCzk = /provize\s*:\s*ne\b/.test(lower) ? 0 : parsePriceNote(line, l.rentCzk).commissionCzk;
  }
  if (l.commissionCzk == null && /bez\s+provize/i.test(`${l.title}\n${l.description ?? ""}`)) l.commissionCzk = 0;

  const photos = $('.gallery a[data-fancybox="images"]')
    .map((_, a) => $(a).attr("href"))
    .get()
    .filter((h): h is string => !!h && /^https?:/.test(h));
  if (photos.length) l.images = [...new Set(photos)];

  const agent = $(".pd-sidebar__agent-info").first();
  const name = cleanText(agent.find("p.mb-3 strong").first().text());
  const phone = cleanText(agent.find('a[href^="tel:"]').first().text());
  const email = (agent.find('a[href^="mailto:"]').first().attr("href") ?? "").replace(/^mailto:/i, "").trim();
  const office = officeName(agent.children("p.text-center").find("strong").first().text());
  l.contact = { kind: "agency", agency: office, name: name || null, phone: phone || null, email: email || null };

  l.raw = { list: base.raw, detail: { info, note } };
  return l;
}

export const remax: Source = {
  id: "remax",
  label: "RE/MAX",
  schedule: { day: [55, 65], night: [170, 190] },
  async fetchLatest(ctx: SourceContext) {
    const out: Listing[] = [];
    for (const url of listUrls(ctx)) out.push(...parseList(await ctx.http.text(url)));
    return out;
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.text(listing.url));
  },
};
