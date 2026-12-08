import { load } from "cheerio";
import { z } from "zod";
import { normalizeDisposition, type Disposition } from "../domain/disposition.ts";
import { emptyListing, type GeoPoint, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { cleanText, parseCzDate, parseCzk } from "./bravis.ts";
import { parseOrThrow, type Source, type SourceContext, portalConfig } from "./types.ts";

const BASE = "https://www.flatio.cz";
/**
 * Flatio keeps the sort order in the session (URL parameters are redirected away), so the
 * default "recommended" order is all a plain request gets, and it changes between requests.
 * Brno has ~90 offers in ~3 pages of 34 (8 server-rendered + the rest from the lazy-load
 * endpoint); reading every page covers roughly three quarters of them per run, so a new offer
 * is usually seen within one or two runs.
 */
const MAX_PAGES = 4;

const Marker = z.object({ lat: z.number(), lng: z.number(), uniqId: z.union([z.number(), z.string()]) }).passthrough();
const Markers = z.array(Marker);
const LazyResponse = z.object({ offers: z.string(), mapMarkers: Markers.nullish() }).passthrough();
const OfferData = z
  .object({
    id: z.number(),
    type: z.string().nullish(),
    bedrooms_count: z.number().nullish(),
    location: z.object({ city_just_name: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const Prop = z.object({ propertyID: z.string().nullish(), name: z.string().nullish(), value: z.unknown() }).passthrough();
const Props = z.array(Prop).nullish();
const PriceSpec = z.object({ price: z.number().nullish(), description: z.string().nullish() }).passthrough();
const DetailItem = z
  .object({
    name: z.string(),
    description: z.string().nullish(),
    accommodationCategory: z.string().nullish(),
    numberOfBedrooms: z.number().nullish(),
    floorLevel: z.string().nullish(),
    floorSize: z.object({ value: z.number().nullish() }).passthrough().nullish(),
    // true/false, or a note such as "Zvířata povolena pouze po předchozí dohodě" (by agreement: unknown)
    petsAllowed: z.union([z.boolean(), z.string()]).nullish(),
    geo: z.object({ latitude: z.number(), longitude: z.number() }).passthrough().nullish(),
    image: z.union([z.string(), z.array(z.string())]).nullish(),
    additionalProperty: Props,
    url: z.string().nullish(),
    offers: z
      .object({
        price: z.number().nullish(),
        priceCurrency: z.string().nullish(),
        availabilityStarts: z.string().nullish(),
        priceSpecification: z.union([PriceSpec, z.array(PriceSpec)]).nullish(),
        additionalProperty: Props,
      })
      .passthrough(),
  })
  .passthrough();

type Card = { listing: Listing; offerId: string };

function markerMap(markers: z.infer<typeof Markers>): Map<string, GeoPoint> {
  return new Map(markers.map((m) => [String(m.uniqId), { lat: m.lat, lng: m.lng }]));
}

/** "2+kk" in the title or description; studios are 1+kk; otherwise unknown. */
function dispositionFrom(texts: Array<string | null | undefined>, category?: string | null): Disposition | null {
  for (const t of texts) {
    if (t && (/\d\s*\+\s*(kk|\d)\b/i.test(t) || /garsoni/i.test(t))) return normalizeDisposition(t);
  }
  if (category && /studio|garsoni/i.test(category)) return "1+kk";
  return null;
}

function feeNote(parts: Array<string | null | undefined>): string {
  return ["Flatio: cena za 30 dní (nejnižší nabízená, podle termínu se liší); Flatio účtuje navíc servisní poplatek", ...parts]
    .filter(Boolean)
    .join("; ");
}

/** Offer cards as rendered on the search page and by the lazy-load endpoint. */
export function parseCards(html: string, gps: Map<string, GeoPoint>): Card[] {
  const $ = load(html);
  const out: Card[] = [];
  $(".offer-card[data-id]").each((_, el) => {
    const card = $(el);
    const rawData = card.find("[data-offer-data]").first().attr("data-offer-data");
    let json: unknown;
    try {
      json = JSON.parse(rawData ?? "");
    } catch {
      throw new SourceError("schema_changed", "Flatio card: data-offer-data missing or not JSON", { sample: $.html(el).slice(0, 3000) });
    }
    const data = parseOrThrow(OfferData, json, "Flatio offer card");
    const link = card.find("a.offer-card__link[href]").first();
    const href = link.attr("href");
    if (!href) throw new SourceError("schema_changed", `Flatio card ${data.id}: no link`, { sample: $.html(el).slice(0, 3000) });
    const id = String(data.id);
    const l = emptyListing("flatio", id);
    l.url = new URL(href, BASE).toString();
    l.title = cleanText(link.attr("aria-label")) || cleanText(card.find(".info-container-sub-title .u-text-ellipsis").first().text());
    l.disposition = data.type === "room" ? "room" : dispositionFrom([l.title]);
    const specs = card.find(".offer-card-specs__item").map((_, s) => cleanText($(s).text())).get();
    const area = specs.map((s) => /^(\d+(?:[.,]\d+)?)\s*m\s*2?$/i.exec(s)?.[1]).find(Boolean);
    l.areaM2 = area ? Number(area.replace(",", ".")) : null;
    const priceText = cleanText(card.find(".price__total").first().text());
    l.rentCzk = parseCzk(priceText);
    const benefits = card
      .find(".price__benefits span:not(.bullet)")
      .map((_, s) => cleanText($(s).text()))
      .get()
      .filter(Boolean);
    const allIncluded = benefits.some((b) => /včetně všech služeb/i.test(b));
    l.fees = { total: allIncluded ? 0 : null, note: feeNote([priceText, ...benefits]) };
    if (benefits.some((b) => /bez kauce/i.test(b))) l.depositCzk = 0;
    l.availableFrom = parseCzDate(card.find(".price__period").first().text());
    l.city = data.location?.city_just_name ?? null;
    l.address = l.city;
    l.gps = gps.get(id) ?? null;
    l.furnished = "yes";
    l.images = card
      .find(".offer-carousel figure img")
      .map((_, img) => $(img).attr("src"))
      .get()
      .filter((s): s is string => !!s && /^https?:/.test(s));
    l.raw = { card: data, specs, priceText, benefits };
    out.push({ listing: l, offerId: id });
  });
  return out;
}

interface SearchPage {
  cards: Card[];
  lazyEndpoint: string | null;
  lastPage: number;
  offersCount: number | null;
}

export function parseSearchPage(html: string): SearchPage {
  const $ = load(html);
  const wrapper = $("#searchItemsWrapper");
  const countAttr = $("[data-filter-offers-count]").first().attr("data-filter-offers-count");
  const offersCount = countAttr != null && /^\d+$/.test(countAttr) ? Number(countAttr) : null;
  if (!wrapper.length) {
    if (offersCount === 0) return { cards: [], lazyEndpoint: null, lastPage: 1, offersCount };
    throw new SourceError("schema_changed", "Flatio search: results wrapper #searchItemsWrapper missing", { sample: html.slice(0, 5000) });
  }
  let markers: z.infer<typeof Markers> = [];
  const markersAttr = $("[data-offer-map-markers-value]").first().attr("data-offer-map-markers-value");
  if (markersAttr) {
    try {
      markers = parseOrThrow(Markers, JSON.parse(markersAttr), "Flatio map markers");
    } catch (e) {
      if (e instanceof SourceError) throw e;
      throw new SourceError("schema_changed", "Flatio search: map markers are not JSON", { sample: markersAttr.slice(0, 2000) });
    }
  }
  const cards = parseCards(wrapper.html() ?? "", markerMap(markers));
  if (!cards.length && offersCount !== 0) {
    throw new SourceError("schema_changed", "Flatio search: no offer cards on the page", { sample: html.slice(0, 5000) });
  }
  const pages = $('[data-controller="search-pagination"] a[href]')
    .map((_, a) => Number(/[?&]page=(\d+)/.exec($(a).attr("href") ?? "")?.[1] ?? 1))
    .get();
  return {
    cards,
    lazyEndpoint: wrapper.attr("data-search-lazy-offers-endpoint-value") || null,
    lastPage: Math.max(1, ...pages),
    offersCount,
  };
}

export function parseLazy(data: unknown): Card[] {
  const r = parseOrThrow(LazyResponse, data, "Flatio lazy offers");
  return parseCards(r.offers, markerMap(r.mapMarkers ?? []));
}

function floorFromLevel(text: string | null | undefined): number | null {
  if (!text) return null;
  const t = text.toLowerCase();
  const patro = /(-?\d+)\.\s*patro/.exec(t);
  if (patro?.[1]) return Number(patro[1]);
  if (t.includes("přízemí")) return 0;
  const np = /(-?\d+)\.\s*nadzemní podlaží/.exec(t);
  return np?.[1] ? Number(np[1]) - 1 : null;
}

function prop(props: z.infer<typeof Props>, id: string): unknown {
  return props?.find((p) => p.propertyID === id)?.value;
}

function jsonLdNodes(html: string): unknown[] {
  const $ = load(html);
  const nodes: unknown[] = [];
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      const d = JSON.parse($(s).text()) as { "@graph"?: unknown[] };
      nodes.push(...(Array.isArray(d["@graph"]) ? d["@graph"] : [d]));
    } catch {
      /* ignore malformed blocks; the missing listing node is reported below */
    }
  });
  return nodes;
}

function hasType(n: unknown, type: string): boolean {
  const t = (n as { "@type"?: unknown } | null)?.["@type"];
  return Array.isArray(t) ? t.includes(type) : t === type;
}

export function mergeDetail(base: Listing, html: string): Listing {
  const nodes = jsonLdNodes(html);
  const node = nodes.find((n) => hasType(n, "Apartment") || hasType(n, "House") || hasType(n, "Room") || (hasType(n, "Product") && !!(n as { offers?: unknown }).offers));
  if (!node) throw new SourceError("schema_changed", `Flatio detail ${base.sourceId}: listing JSON-LD missing`, { sample: html.slice(0, 5000) });
  const d = parseOrThrow(DetailItem, node, "Flatio detail JSON-LD");
  const l: Listing = { ...base };
  l.title = d.name || l.title;
  if (d.description) l.description = d.description;
  if (l.disposition !== "room") l.disposition = dispositionFrom([d.name, d.description], d.accommodationCategory) ?? l.disposition;
  if (d.floorSize?.value != null) l.areaM2 = d.floorSize.value;
  l.floor = floorFromLevel(d.floorLevel);
  if (typeof d.petsAllowed === "boolean") l.petsAllowed = d.petsAllowed;
  else if (d.petsAllowed && /nejsou povolen|zakázán|nepovolen/i.test(d.petsAllowed)) l.petsAllowed = false;
  if (d.geo) l.gps = { lat: d.geo.latitude, lng: d.geo.longitude };
  const images = typeof d.image === "string" ? [d.image] : (d.image ?? []);
  if (images.length) l.images = images;
  const furnished = prop(d.additionalProperty, "furnished");
  l.furnished = furnished === false ? "no" : "yes";

  const o = d.offers;
  if (o.price != null && (o.priceCurrency ?? "CZK") === "CZK") l.rentCzk = o.price;
  if (o.availabilityStarts) l.availableFrom = o.availabilityStarts;
  const deposit = prop(o.additionalProperty, "securityDeposit");
  if (typeof deposit === "number") l.depositCzk = deposit;
  const included = prop(o.additionalProperty, "utilitiesIncluded");
  const spec = Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification;
  l.fees = {
    total: included === true ? 0 : null,
    note: feeNote([included === true ? "služby, energie a internet v ceně" : included === false ? "služby nejsou v ceně" : null, spec?.description]),
  };

  const crumbs = nodes.find((n) => hasType(n, "BreadcrumbList")) as { itemListElement?: Array<{ name?: string }> } | undefined;
  const place = crumbs?.itemListElement?.map((c) => c.name ?? "").find((n) => /\s-\s/.test(n));
  if (place) {
    const [city, district] = place.split(/\s+-\s+/);
    l.city = city?.trim() || l.city;
    l.district = district?.trim() || null;
    l.address = place;
  }
  l.raw = { list: base.raw, detail: { ...d, review: undefined, amenityFeature: undefined } };
  return l;
}

export const flatio: Source = {
  id: "flatio",
  label: "Flatio",
  schedule: { day: [30, 60], night: [110, 130] },
  async fetchLatest(ctx: SourceContext) {
    const seen = new Map<string, Listing>();
    const search = `${BASE}/s/${encodeURIComponent(portalConfig(ctx, "flatio").city)}`;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const p = parseSearchPage(await ctx.http.text(page === 1 ? search : `${search}?page=${page}`));
      const cards = [...p.cards];
      if (p.lazyEndpoint) cards.push(...parseLazy(await ctx.http.json(new URL(p.lazyEndpoint, BASE).toString())));
      for (const c of cards) if (!seen.has(c.offerId)) seen.set(c.offerId, c.listing);
      if (page >= p.lastPage) break;
    }
    return [...seen.values()];
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.text(listing.url));
  },
};
