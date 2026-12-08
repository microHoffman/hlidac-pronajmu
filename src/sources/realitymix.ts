import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { clean, parseArea, parseCzDate, parseCzk, parseFurnished, textWithBreaks } from "./idnes.ts";
import { parseOrThrow, type Source, type SourceContext, portalConfig } from "./types.ts";

const BASE = "https://realitymix.cz";
/** District listings (profile portals.realitymix.paths, e.g. "jihomoravsky/brno-mesto"); default order is newest first. */
const listUrls = (ctx: SourceContext) => portalConfig(ctx, "realitymix").paths.map((p) => `${BASE}/reality/byty/pronajem/${p.replace(/^\/|\/$/g, "")}`);

/** JSON in each card's data-meta-listing attribute. */
const CardMeta = z
  .object({
    content_ids: z.array(z.string()).nullish(),
    mesto: z.string().nullish(),
    okres: z.string().nullish(),
  })
  .passthrough();

const Breadcrumbs = z
  .object({
    "@type": z.literal("BreadcrumbList"),
    itemListElement: z.array(z.object({ item: z.object({ "@id": z.string(), name: z.string() }).passthrough() }).passthrough()),
  })
  .passthrough();

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function canonicalUrl(href: string): string {
  const u = new URL(href, BASE);
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** "Brno-Žebětín" with city "Brno" → "Žebětín"; "Brno-střed" stays as is (a municipal district, not a quarter). */
function districtFrom(part: string | undefined, city: string | null): string | null {
  if (!part) return null;
  if (city && part.startsWith(`${city}-`)) {
    const rest = part.slice(city.length + 1);
    return /^\p{Lu}/u.test(rest) ? rest : part;
  }
  return part;
}

/** Parse one search result page. Throws schema_changed when the result list is missing. */
export function parseList(html: string): Listing[] {
  const $ = load(html);
  const countText = clean($(".advert-list-sorting__count").text());
  const total = /\d/.test(countText) ? Number(countText.replace(/\D/g, "")) : null;
  const container = $("ul[data-list-container]");
  if (container.length === 0) {
    if (total === 0) return [];
    throw new SourceError("schema_changed", "RealityMix list: ul[data-list-container] not found", { sample: html.slice(0, 5000) });
  }
  const out: Listing[] = [];
  container.find("li.advert-item[data-advert-id]").each((_, el) => {
    const item = $(el);
    const id = item.attr("data-advert-id") ?? "";
    const link = item.find("h2 a").first();
    const href = link.attr("href");
    if (!/^\d+$/.test(id) || !href) {
      throw new SourceError("schema_changed", `RealityMix list: card without id or title link (id=${id})`, { sample: clean(item.text()).slice(0, 2000) });
    }
    const l = emptyListing("realitymix", id);
    l.url = canonicalUrl(href);
    l.title = clean(link.text());
    l.disposition = normalizeDisposition(/byt[ua]?,?\s*(.*)$/i.exec(l.title)?.[1] ?? l.title);
    l.areaM2 = parseArea(l.title);
    l.rentCzk = parseCzk(item.find(".text-xl.font-extrabold span").first().text());

    const metaAttr = item.find("[data-meta-listing]").attr("data-meta-listing");
    const meta = metaAttr ? parseOrThrow(CardMeta, parseJson(metaAttr), "RealityMix card meta") : null;
    const addr = clean(link.closest("h2").next("p").text());
    l.address = addr || null;
    const parts = addr.split(",").map((p) => p.trim()).filter((p) => p && !/^okr(?:es|\.)\s/i.test(p));
    l.city = meta?.mesto ?? parts.at(-1) ?? null;
    l.district = parts.length >= 3 ? districtFrom(parts.at(-2), l.city) : null;

    const floorIcon = item.find('img[alt="Podlaží"]').first().next("span").text();
    const floor = /^\s*(-?\d+)/.exec(floorIcon)?.[1];
    l.floor = floor != null ? Number(floor) : null;
    l.images = [
      ...new Set(
        item
          .find(".swiper-slide img")
          .map((_, img) => $(img).attr("src") ?? "")
          .get()
          .filter((u) => /^https?:\/\//.test(u)),
      ),
    ];
    const agency = clean(item.find(".advert-item__content-data-company-logo img").attr("alt")) || null;
    const agent = clean(item.find("img.advert-item__content-data-agent").attr("alt")) || null;
    const phone = clean(item.find('[data-tippy-content-for^="phone-"] a').first().text()) || null;
    l.contact = agency || agent || phone ? { name: agent, phone, agency, kind: agency ? "agency" : null } : null;
    l.raw = { id, href, title: l.title, address: addr, meta };
    out.push(l);
  });
  if (out.length === 0 && total !== 0) {
    throw new SourceError("schema_changed", "RealityMix list: result container present but no listing cards found", { sample: html.slice(0, 5000) });
  }
  return out;
}

/** Label → value pairs from the price table and the parameter list. */
function properties($: CheerioAPI): Map<string, string> {
  const map = new Map<string, string>();
  $(".advert-description__short-props tr").each((_, tr) => {
    const tds = $(tr).find("td");
    if (tds.length < 2) return;
    const key = clean(tds.eq(0).text()).replace(/:$/, "").toLowerCase();
    const val = tds.eq(1).clone();
    val.find("button").remove();
    if (key) map.set(key, clean(val.text()));
  });
  $(".detail-information__data-item").each((_, li) => {
    const spans = $(li).children("span");
    if (spans.length < 2) return;
    const key = clean(spans.eq(0).text()).replace(/:$/, "").toLowerCase();
    if (key) map.set(key, clean(spans.eq(1).text()));
  });
  return map;
}

function pick(props: Map<string, string>, re: RegExp): string | null {
  for (const [k, v] of props) if (re.test(k)) return v;
  return null;
}

function breadcrumbLocality($: CheerioAPI): { city: string | null; district: string | null } {
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    const r = Breadcrumbs.safeParse(parseJson($(script).text()));
    if (!r.success) continue;
    // …/pronajem/<kraj>/<okres>, …/<okres>/<obec>, …/<obec>/<cast>
    const local = r.data.itemListElement.filter((e) => /\/pronajem\/[^/]+\/[^/]+/.test(e.item["@id"]));
    return { city: local[1]?.item.name ?? null, district: local[2]?.item.name ?? null };
  }
  return { city: null, district: null };
}

/** Complete a list listing with the detail page HTML. */
export function mergeDetail(base: Listing, html: string): Listing {
  const $ = load(html);
  if ($(".advert-description").length === 0) {
    throw new SourceError("schema_changed", "RealityMix detail: .advert-description not found", { sample: html.slice(0, 5000) });
  }
  const props = properties($);
  const l: Listing = { ...base, raw: { list: base.raw, detail: Object.fromEntries(props) } };

  // The list title ("Pronájem bytu, 2+kk, 46 m²") is uniform; the description heading is free text.
  if (!l.title) l.title = clean($(".advert-description__text h2").first().text());
  l.description = textWithBreaks($, ".advert-description__text-inner-inner");
  l.rentCzk = parseCzk(pick(props, /^cena$/)) ?? l.rentCzk;
  l.fees = { ...l.fees, note: pick(props, /^poznámka/) || null };
  const feesText = pick(props, /poplatk|služby|zálohy/);
  if (feesText) l.fees.total = parseCzk(feesText);
  const deposit = pick(props, /kauce|jistota/);
  if (deposit != null) l.depositCzk = parseCzk(deposit);
  const commission = pick(props, /provize/);
  if (commission != null) l.commissionCzk = /bez provize|^ne$|^0\s*kč/i.test(commission) ? 0 : parseCzk(commission);
  l.availableFrom = parseCzDate(pick(props, /nastěhování|k dispozici od/)) ?? l.availableFrom;
  l.disposition = normalizeDisposition(pick(props, /^dispozice bytu$/)) ?? l.disposition;
  l.areaM2 = parseArea(pick(props, /užitná plocha|podlahová plocha/)) ?? l.areaM2;
  const floor = /^\s*(-?\d+)/.exec(pick(props, /číslo podlaží|^podlaží$/) ?? "")?.[1];
  if (floor != null) l.floor = Number(floor);
  l.furnished = parseFurnished(pick(props, /^vybaveno$|^vybavení$/));

  const map = $("#map[data-gps-lat], #print-map[data-gps-lat]").first();
  const lat = Number(map.attr("data-gps-lat"));
  const lng = Number(map.attr("data-gps-lon"));
  if (map.length > 0 && Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) l.gps = { lat, lng };

  const loc = breadcrumbLocality($);
  l.city = loc.city ?? l.city;
  l.district = loc.district ?? l.district;

  const images = $(".gallery [data-gallery]")
    .map((_, a) => $(a).attr("data-src") ?? $(a).attr("href") ?? "")
    .get()
    .filter((u) => /^https?:\/\/.+\.(jpe?g|png|webp)$/i.test(u));
  if (images.length > 0) l.images = [...new Set(images)];

  const side = $(".offer-detail-sidebar").first();
  const agent = side.find(".offer-detail-sidebar__agent").first();
  const name =
    clean(agent.find('a[href*="/profil-realitniho-maklere/"]').first().text()) ||
    clean(agent.find(".offer-detail-sidebar__agent-name").first().text()) ||
    null;
  const phone =
    clean(agent.find('a[href^="/trackredir/"], a[href^="tel:"]').first().text()) ||
    clean(agent.find(".offer-detail-sidebar__agent-phone").first().text()) ||
    null;
  const mailHref = agent.find('a[href^="mailto:"]').first().attr("href");
  const email = mailHref ? decodeURIComponent(mailHref.replace(/^mailto:/, "").split("?")[0] ?? "") || null : null;
  const company = side.find(".offer-detail-sidebar__company").first();
  const agency = clean(company.find("p a").first().text()) || clean(company.find("img").attr("alt")) || base.contact?.agency || null;
  if (name || phone || email || agency) {
    l.contact = { name, phone, email, agency, kind: company.length > 0 ? "agency" : (base.contact?.kind ?? null) };
  }
  return l;
}

export const realitymix: Source = {
  id: "realitymix",
  label: "RealityMix",
  schedule: { day: [55, 65], night: [170, 190] },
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
