import { z } from "zod";
import type { Disposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { bboxAround, parseOrThrow, type Source, type SourceContext } from "./types.ts";

const SITE = "https://www.realingo.cz";
const API = `${SITE}/graphql`;
const PAGE_SIZE = 40;
// Never send introspection/schema queries. Both queries below are trimmed copies of the ones the
// website itself sends (SearchOffer from the search page, OfferDetail from the offer page).
// Offers younger than ~2 days are "locked" (Realingo Premium); with includeLocked=false (the site's
// default) they are left out and show up here once they unlock.

const SEARCH_QUERY = `query SearchOffer($purpose: OfferPurpose, $property: PropertyType, $bounds: GpsBoundsInput, $sort: OfferSort = NEWEST, $first: Int = 20, $skip: Int = 0) {
  searchOffer(filter: {purpose: $purpose, property: $property, bounds: $bounds}, sort: $sort, first: $first, skip: $skip) {
    total
    items {
      id url category createdAt reserved isLocked photosCount
      price { type total currency }
      area { main }
      photos { main list }
      location { address locationPrecision latitude longitude }
    }
  }
}`;

const DETAIL_QUERY = `query OfferDetail($id: ID!) {
  offer(id: $id) {
    id
    offer {
      id deleted soldOrRented
      price { total currency charges chargesPerPerson energyCharges energyChargesPerPerson note }
      photos { main list }
    }
    detail {
      id externalUrl description furniture floor availableFromDate
      contact { type person { name phone } company { name phone } }
    }
  }
}`;

const Location = z
  .object({
    address: z.string().nullish(),
    locationPrecision: z.string().nullish(),
    latitude: z.number().nullish(),
    longitude: z.number().nullish(),
  })
  .nullish();

const Photos = z.object({ main: z.string().nullish(), list: z.array(z.string()).nullish() }).nullish();

const Item = z
  .object({
    id: z.string(),
    url: z.string(),
    category: z.string().nullish(),
    createdAt: z.string().nullish(),
    reserved: z.boolean().nullish(),
    isLocked: z.boolean().nullish(),
    price: z.object({ type: z.string().nullish(), total: z.number().nullish(), currency: z.string().nullish() }).nullish(),
    area: z.object({ main: z.number().nullish() }).nullish(),
    photos: Photos,
    location: Location,
  })
  .passthrough();

const ListResponse = z.object({
  data: z.object({ searchOffer: z.object({ total: z.number().nullish(), items: z.array(Item) }) }),
});

const Party = z.object({ name: z.string().nullish(), phone: z.string().nullish() }).nullish();

const DetailResponse = z.object({
  data: z.object({
    offer: z
      .object({
        id: z.string(),
        offer: z
          .object({
            deleted: z.boolean().nullish(),
            soldOrRented: z.boolean().nullish(),
            price: z
              .object({
                total: z.number().nullish(),
                currency: z.string().nullish(),
                charges: z.number().nullish(),
                chargesPerPerson: z.boolean().nullish(),
                energyCharges: z.number().nullish(),
                energyChargesPerPerson: z.boolean().nullish(),
                note: z.string().nullish(),
              })
              .nullish(),
            photos: Photos,
          })
          .passthrough()
          .nullish(),
        detail: z
          .object({
            externalUrl: z.string().nullish(),
            description: z.string().nullish(),
            furniture: z.string().nullish(),
            floor: z.number().nullish(),
            availableFromDate: z.string().nullish(),
            contact: z.object({ type: z.string().nullish(), person: Party, company: Party }).nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .nullable(),
  }),
});

/** FLAT2_KK → 2+kk, FLAT21 → 2+1, FLAT6_AND_MORE → 6+, OTHERS_FLAT → other. */
export function categoryToDisposition(category: string | null | undefined): Disposition | null {
  if (!category) return null;
  if (category === "FLAT6_AND_MORE") return "6+";
  if (category === "OTHERS_FLAT") return "other";
  const m = /^FLAT(\d)(_KK|1)$/.exec(category);
  if (!m) return null;
  const value = `${m[1]}+${m[2] === "_KK" ? "kk" : "1"}`;
  return value as Disposition;
}

const imageUrl = (path: string) => `${SITE}/static/images/${path}.jpg`;

function photoUrls(p: z.infer<typeof Photos>): string[] {
  return [...new Set([p?.main, ...(p?.list ?? [])].filter((s): s is string => !!s))].map(imageUrl);
}

/** "Komárovská, Brno - Komárov" / "Bořetická 4090, Brno Židenice" / "Draha, Telnice, okres Brno-venkov". */
export function splitAddress(address: string): { city: string | null; district: string | null } {
  const parts = address
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !/kraj$/i.test(s) && !/^okres\b/i.test(s) && !/^\d{3}\s?\d{2}$/.test(s));
  const last = parts.at(-1);
  if (!last) return { city: null, district: null };
  // "Město Brno" / "Brno-město" name the whole city, not a district.
  const realDistrict = (s: string) => (/^(Město Brno|Brno-město)$/i.test(s) ? null : s);
  const dash = /^(.+?)\s+[-–]\s+(.+)$/.exec(last);
  if (dash) return { city: dash[1]!, district: realDistrict(dash[2]!) };
  const brno = /^Brno\s+(.+)$/.exec(last);
  if (brno) return { city: "Brno", district: realDistrict(brno[1]!) };
  return { city: last, district: null };
}

// Coarse precisions (whole okres / unknown) would put the pin somewhere misleading.
const USABLE_PRECISION = new Set(["EXACT", "STREET", "TOWN_PART", "CITY_DISTRICT", "TOWN"]);

export function mapItem(r: z.infer<typeof Item>): Listing {
  const l = emptyListing("realingo", r.id);
  l.url = new URL(r.url, SITE).toString();
  l.disposition = categoryToDisposition(r.category);
  l.areaM2 = r.area?.main ?? null;
  const czk = !r.price?.currency || r.price.currency === "CZK";
  l.rentCzk = czk ? (r.price?.total ?? null) : null;
  const address = r.location?.address ?? null;
  l.address = address?.replace(/,\s*Jihomoravský kraj$/i, "") ?? null;
  if (l.address) Object.assign(l, splitAddress(l.address));
  const loc = r.location;
  if (loc?.latitude != null && loc.longitude != null && USABLE_PRECISION.has(loc.locationPrecision ?? "")) {
    l.gps = { lat: loc.latitude, lng: loc.longitude };
  }
  // Realingo has no ad titles; build the same label its search cards show.
  const disp = l.disposition && l.disposition !== "other" ? ` ${l.disposition}` : "";
  l.title = [`Pronájem bytu${disp}`, l.areaM2 != null ? `${l.areaM2} m²` : null, l.address].filter(Boolean).join(", ");
  l.images = photoUrls(r.photos);
  l.postedAt = r.createdAt ?? null;
  l.raw = r;
  return l;
}

const FURNITURE: Record<string, Listing["furnished"]> = { YES: "yes", PARTIALLY: "partly", NO: "no" };

export function mergeDetail(base: Listing, data: unknown): Listing {
  const res = parseOrThrow(DetailResponse, data, "Realingo detail").data.offer;
  if (!res) return base;
  const o = res.offer;
  const d = res.detail;
  const l: Listing = { ...base, raw: { list: base.raw, detail: res } };
  const p = o?.price;
  if (p?.total != null && (!p.currency || p.currency === "CZK")) l.rentCzk = p.total;
  const perPerson = [p?.chargesPerPerson ? "poplatky za osobu" : null, p?.energyChargesPerPerson ? "energie za osobu" : null].filter(Boolean);
  const note = [p?.note, perPerson.length ? `(${perPerson.join(", ")})` : null].filter(Boolean).join(" ");
  l.fees = { service: p?.charges ?? null, utilities: p?.energyCharges ?? null, total: null, note: note || null };
  const photos = photoUrls(o?.photos);
  if (photos.length) l.images = photos;
  if (d) {
    l.description = d.description ?? l.description;
    l.furnished = FURNITURE[d.furniture ?? ""] ?? null;
    l.floor = d.floor ?? null;
    l.availableFrom = d.availableFromDate?.slice(0, 10) ?? null;
    const c = d.contact;
    // EXTERNAL = imported from another portal; the contact lives there (detail.externalUrl).
    if (c && (c.type === "PRIVATE" || c.type === "AGENCY")) {
      l.contact = {
        name: c.person?.name ?? (c.type === "PRIVATE" ? null : (c.company?.name ?? null)),
        phone: c.person?.phone ?? c.company?.phone ?? null,
        email: null,
        agency: c.company?.name ?? null,
        kind: c.type === "PRIVATE" ? "private" : "agency",
      };
    }
  }
  return l;
}

const HEADERS = { Origin: SITE, Referer: `${SITE}/pronajem_byty/Brno/` };

export const realingo: Source = {
  id: "realingo",
  label: "Realingo",
  schedule: { day: [27, 33], night: [55, 65] },
  async fetchLatest(ctx: SourceContext) {
    const b = bboxAround(ctx.profile.area.center, ctx.profile.area.maxDistanceKm);
    const body = {
      operationName: "SearchOffer",
      query: SEARCH_QUERY,
      variables: {
        purpose: "RENT",
        property: "FLAT",
        bounds: { northEast: { latitude: b.north, longitude: b.east }, southWest: { latitude: b.south, longitude: b.west } },
        sort: "NEWEST",
        first: PAGE_SIZE,
        skip: 0,
      },
    };
    const raw = await ctx.http.json<unknown>(API, { json: body, headers: HEADERS });
    throwGraphqlErrors(raw, "Realingo list");
    const data = parseOrThrow(ListResponse, raw, "Realingo list");
    return data.data.searchOffer.items.filter((i) => !i.isLocked).map(mapItem);
  },
  async fetchDetail(listing, ctx) {
    const body = { operationName: "OfferDetail", query: DETAIL_QUERY, variables: { id: listing.sourceId } };
    const raw = await ctx.http.json<unknown>(API, { json: body, headers: HEADERS });
    throwGraphqlErrors(raw, "Realingo detail");
    return mergeDetail(listing, raw);
  },
};

/** GraphQL reports a changed schema (unknown field/argument) as `errors` with HTTP 200. */
function throwGraphqlErrors(raw: unknown, what: string): void {
  const errors = (raw as { errors?: Array<{ message?: string }> } | null)?.errors;
  if (Array.isArray(errors) && errors.length) {
    throw new SourceError("schema_changed", `${what}: GraphQL error: ${errors.map((e) => e.message).join("; ").slice(0, 500)}`, {
      sample: JSON.stringify(raw).slice(0, 2000),
    });
  }
}
