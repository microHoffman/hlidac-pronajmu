import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { bboxAround, parseOrThrow, type Source, type SourceContext } from "./types.ts";

const API = "https://ud.api.ulovdomov.cz/v1/offer";
const PAGE_SIZE = 40;

const Money = z.object({ value: z.number().nullish() }).passthrough().nullish();
const Named = z.object({ id: z.number().nullish(), title: z.string().nullish() }).passthrough().nullish();

const Offer = z
  .object({
    id: z.number(),
    title: z.string(),
    absoluteUrl: z.string(),
    area: z.number().nullish(),
    disposition: z.string().nullish(),
    rentalPrice: Money,
    monthlyFeesPrice: Money,
    depositPrice: Money,
    isNoCommission: z.boolean().nullish(),
    priceNote: z.string().nullish(),
    published: z.string().nullish(),
    availableFrom: z.string().nullish(),
    floorLevel: z.number().nullish(),
    geoCoordinates: z.object({ lat: z.number(), lng: z.number() }).nullish(),
    street: Named,
    village: Named,
    villagePart: Named,
    description: z.string().nullish(),
    photos: z.array(z.object({ path: z.string().nullish() }).passthrough()).nullish(),
    convenience: z.array(z.string()).nullish(),
  })
  .passthrough();

const ListResponse = z.object({ success: z.boolean().nullish(), data: z.object({ offers: z.array(Offer) }).passthrough() }).passthrough();

const DetailResponse = z
  .object({
    data: z
      .object({
        id: z.number(),
        description: z.string().nullish(),
        monthlyFeePrice: Money,
        depositPrice: Money,
        priceNote: z.string().nullish(),
        isNoCommission: z.boolean().nullish(),
        publishedAt: z.string().nullish(),
        owner: z
          .object({
            firstName: z.string().nullish(),
            surname: z.string().nullish(),
            phone: z.string().nullish(),
            email: z.string().nullish(),
            type: z.string().nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .passthrough(),
  })
  .passthrough();

export function mapOffer(o: z.infer<typeof Offer>): Listing {
  const l = emptyListing("ulovdomov", String(o.id));
  l.url = o.absoluteUrl;
  l.title = o.title;
  l.disposition = normalizeDisposition(o.disposition);
  l.areaM2 = o.area ?? null;
  l.rentCzk = o.rentalPrice?.value ?? null;
  l.fees = { total: o.monthlyFeesPrice?.value ?? null, note: o.priceNote ?? null };
  l.depositCzk = o.depositPrice?.value ?? null;
  l.commissionCzk = o.isNoCommission ? 0 : null;
  l.city = o.village?.title ?? null;
  l.district = o.villagePart?.title ?? null;
  l.address = [o.street?.title, [o.village?.title, o.villagePart?.title].filter(Boolean).join(" - ")].filter(Boolean).join(", ") || null;
  l.gps = o.geoCoordinates ? { lat: o.geoCoordinates.lat, lng: o.geoCoordinates.lng } : null;
  l.floor = o.floorLevel ?? null;
  l.availableFrom = o.availableFrom ?? null;
  l.postedAt = o.published ?? null;
  l.description = o.description ?? null;
  l.images = (o.photos ?? []).map((p) => p.path).filter((p): p is string => !!p);
  l.raw = o;
  return l;
}

export function mergeDetail(base: Listing, data: unknown): Listing {
  const d = parseOrThrow(DetailResponse, data, "UlovDomov detail").data;
  const l: Listing = { ...base, raw: { list: base.raw, detail: d } };
  if (d.description) l.description = d.description;
  if (d.monthlyFeePrice?.value != null) l.fees = { ...l.fees, total: d.monthlyFeePrice.value };
  if (d.priceNote) l.fees = { ...l.fees, note: d.priceNote };
  if (d.depositPrice?.value != null) l.depositCzk = d.depositPrice.value;
  if (d.isNoCommission) l.commissionCzk = 0;
  const o = d.owner;
  if (o) {
    l.contact = {
      name: [o.firstName, o.surname].filter(Boolean).join(" ") || null,
      phone: o.phone ?? null,
      email: o.email ?? null,
      agency: o.type ?? null,
      kind: o.type ? "agency" : null,
    };
  }
  return l;
}

export const ulovdomov: Source = {
  id: "ulovdomov",
  label: "UlovDomov",
  schedule: { day: [8, 12], night: [20, 30] },
  async fetchLatest(ctx: SourceContext) {
    const b = bboxAround(ctx.profile.area.center, ctx.profile.area.maxDistanceKm);
    const body = {
      offerType: "rent",
      propertyType: "flat",
      bounds: { northEast: { lat: b.north, lng: b.east }, southWest: { lat: b.south, lng: b.west } },
    };
    const data = parseOrThrow(ListResponse, await ctx.http.json(`${API}/find?page=1&perPage=${PAGE_SIZE}&sorting=latest`, { json: body }), "UlovDomov list");
    return data.data.offers.map(mapOffer);
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.json(`${API}/detail?offerId=${listing.sourceId}`));
  },
};
