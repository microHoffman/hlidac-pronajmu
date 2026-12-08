import { SourceError } from "../http/client.ts";
import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { bboxAround, parseOrThrow, type Source, type SourceContext } from "./types.ts";

const API = "https://api.bezrealitky.cz/graphql/";
const PAGE_SIZE = 40;
// Never send introspection/schema queries: Bezrealitky blocks the IP for a while after one.

const LIST_QUERY = `query RentalList($offerType: [OfferType], $estateType: [EstateType], $boundaryPoints: [GPSPointInput], $limit: Int, $offset: Int, $order: ResultOrder, $locale: Locale!) {
  listAdverts(offerType: $offerType, estateType: $estateType, boundaryPoints: $boundaryPoints, limit: $limit, offset: $offset, order: $order) {
    totalCount
    list { id uri disposition surface price charges currency petFriendly reserved shortTerm imageAltText(locale: $locale) address(locale: $locale) gps { lat lng } mainImage { url(filter: RECORD_MAIN) } }
  }
}`;

const DETAIL_QUERY = `query RentalDetail($id: ID!, $locale: Locale!) {
  advert(id: $id) {
    id uri disposition surface price charges serviceCharges utilityCharges deposit fee availableFrom
    description equipped etage petFriendly shortTerm reserved
    address(locale: $locale) gps { lat lng }
    publicImages(limit: 8) { url(filter: RECORD_MAIN) }
  }
}`;

const Gps = z.object({ lat: z.number(), lng: z.number() }).nullish();

const ListItem = z
  .object({
    id: z.string(),
    uri: z.string(),
    disposition: z.string().nullish(),
    surface: z.number().nullish(),
    price: z.number().nullish(),
    charges: z.number().nullish(),
    petFriendly: z.boolean().nullish(),
    reserved: z.boolean().nullish(),
    shortTerm: z.boolean().nullish(),
    imageAltText: z.string().nullish(),
    address: z.string().nullish(),
    gps: Gps,
    mainImage: z.object({ url: z.string() }).nullish(),
  })
  .passthrough();

const ListResponse = z.object({
  data: z.object({ listAdverts: z.object({ totalCount: z.number(), list: z.array(ListItem) }) }),
});

const DetailResponse = z.object({
  data: z.object({
    advert: z
      .object({
        id: z.string(),
        description: z.string().nullish(),
        price: z.number().nullish(),
        charges: z.number().nullish(),
        serviceCharges: z.number().nullish(),
        utilityCharges: z.number().nullish(),
        deposit: z.number().nullish(),
        fee: z.number().nullish(),
        availableFrom: z.number().nullish(),
        equipped: z.string().nullish(),
        etage: z.number().nullish(),
        petFriendly: z.boolean().nullish(),
        publicImages: z.array(z.object({ url: z.string() })).nullish(),
      })
      .passthrough()
      .nullable(),
  }),
});

export function mapListItem(r: z.infer<typeof ListItem>): Listing {
  const l = emptyListing("bezrealitky", r.id);
  l.url = `https://www.bezrealitky.cz/nemovitosti-byty-domy/${r.uri}`;
  l.title = r.imageAltText ?? `Pronájem bytu ${r.uri}`;
  l.disposition = normalizeDisposition(r.disposition);
  l.areaM2 = r.surface ?? null;
  l.rentCzk = r.price ?? null;
  l.fees = { total: r.charges ?? null };
  l.address = r.address?.replace(/,\s*[^,]*kraj$/i, "") ?? null;
  const parts = (r.address ?? "").split(",").map((s) => s.trim());
  const cityPart = parts[1] ?? "";
  l.city = cityPart.split(" - ")[0] || null;
  l.district = cityPart.split(" - ")[1] ?? null;
  l.gps = r.gps ? { lat: r.gps.lat, lng: r.gps.lng } : null;
  l.petsAllowed = r.petFriendly ?? null;
  l.images = r.mainImage ? [r.mainImage.url] : [];
  // Bezrealitky only allows private owners; contact goes through their messaging (Premium).
  l.contact = { kind: "private" };
  l.raw = r;
  return l;
}

export function mergeDetail(base: Listing, data: unknown): Listing {
  const d = parseOrThrow(DetailResponse, data, "Bezrealitky detail").data.advert;
  // The API answers 200 with advert: null for removed listings; report it like a 410.
  if (!d) throw new SourceError("http_error", `Bezrealitky advert ${base.sourceId} not found`, { status: 410 });
  const l: Listing = { ...base, raw: { list: base.raw, detail: d } };
  l.description = d.description ?? l.description;
  if (d.price != null) l.rentCzk = d.price;
  l.fees = {
    service: d.serviceCharges ?? null,
    utilities: d.utilityCharges ?? null,
    total: d.charges ?? l.fees.total ?? null,
  };
  l.depositCzk = d.deposit ?? null;
  l.commissionCzk = d.fee ?? 0;
  l.availableFrom = d.availableFrom ? new Date(d.availableFrom * 1000).toISOString().slice(0, 10) : null;
  l.floor = d.etage ?? null;
  l.furnished = d.equipped === "VYBAVENY" ? "yes" : d.equipped === "CASTECNE" ? "partly" : d.equipped === "NEVYBAVENY" ? "no" : null;
  l.petsAllowed = d.petFriendly ?? l.petsAllowed;
  if (d.publicImages?.length) l.images = d.publicImages.map((i) => i.url);
  return l;
}

const HEADERS = { Origin: "https://www.bezrealitky.cz", Referer: "https://www.bezrealitky.cz/" };

export const bezrealitky: Source = {
  id: "bezrealitky",
  label: "Bezrealitky",
  schedule: { day: [8, 12], night: [20, 30] },
  async fetchLatest(ctx: SourceContext) {
    const b = bboxAround(ctx.profile.area.center, ctx.profile.area.maxDistanceKm);
    const boundaryPoints = [
      { lat: b.north, lng: b.west },
      { lat: b.north, lng: b.east },
      { lat: b.south, lng: b.east },
      { lat: b.south, lng: b.west },
    ];
    const body = {
      operationName: "RentalList",
      query: LIST_QUERY,
      variables: { offerType: ["PRONAJEM"], estateType: ["BYT"], boundaryPoints, limit: PAGE_SIZE, offset: 0, order: "TIMEORDER_DESC", locale: "CS" },
    };
    const data = parseOrThrow(ListResponse, await ctx.http.json(API, { json: body, headers: HEADERS }), "Bezrealitky list");
    return data.data.listAdverts.list.map(mapListItem);
  },
  async fetchDetail(listing, ctx) {
    const body = { operationName: "RentalDetail", query: DETAIL_QUERY, variables: { id: listing.sourceId, locale: "CS" } };
    return mergeDetail(listing, await ctx.http.json(API, { json: body, headers: HEADERS }));
  },
};
