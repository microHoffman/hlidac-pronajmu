import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { absoluteUrl, parseOrThrow, type Source, type SourceContext, portalConfig } from "./types.ts";

const API = "https://www.sreality.cz/api/v1/estates";
const PAGE_SIZE = 60;
/** Sreality's image CDN only serves images with a resize filter. */
const SDN_RESIZE = "?fl=res,749,562,3|shr,,20|jpg,90";

const Locality = z
  .object({
    city: z.string().nullish(),
    citypart: z.string().nullish(),
    street: z.string().nullish(),
    district: z.string().nullish(),
    city_seo_name: z.string().nullish(),
    gps_lat: z.number().nullish(),
    gps_lon: z.number().nullish(),
  })
  .passthrough();

const ListItem = z
  .object({
    hash_id: z.number(),
    advert_name: z.string(),
    category_sub_cb: z.object({ name: z.string(), value: z.number() }).nullish(),
    price_czk: z.number().nullish(),
    locality: Locality,
    advert_images: z.array(z.string()).nullish(),
    premise_id: z.number().nullish(),
  })
  .passthrough();

const ListResponse = z.object({ results: z.array(ListItem), pagination: z.object({ total: z.number() }).passthrough() }).passthrough();

const Named = z.object({ name: z.string().nullish(), value: z.union([z.number(), z.string(), z.boolean()]).nullish() }).nullish();

const DetailResponse = z
  .object({
    result: z
      .object({
        hash_id: z.number(),
        advert_name: z.string().nullish(),
        advert_description: z.string().nullish(),
        price_czk: z.number().nullish(),
        price_note: z.string().nullish(),
        refundable_deposit: z.number().nullish(),
        commission: z.number().nullish(),
        tenant_not_pay_commission: z.boolean().nullish(),
        usable_area: z.number().nullish(),
        floor_number: z.number().nullish(),
        furnished: Named,
        ready_date: z.string().nullish(),
        since: z.string().nullish(),
        locality: Locality.nullish(),
        advert_images: z.array(z.unknown()).nullish(),
        user: z
          .object({
            user_name: z.string().nullish(),
            user_email: z.string().nullish(),
            user_phones: z.array(z.object({ phone: z.string().nullish() }).passthrough()).nullish(),
          })
          .passthrough()
          .nullish(),
        premise: z.object({ name: z.string().nullish() }).passthrough().nullish(),
      })
      .passthrough(),
  })
  .passthrough();

type ListItemT = z.infer<typeof ListItem>;

export function mapListItem(r: ListItemT): Listing {
  const l = emptyListing("sreality", String(r.hash_id));
  const loc = r.locality;
  const sub = r.category_sub_cb?.name ?? "byt";
  l.url = `https://www.sreality.cz/detail/pronajem/byt/${encodeURIComponent(sub)}/${loc.city_seo_name ?? "x"}/${r.hash_id}`;
  l.title = r.advert_name;
  l.disposition = normalizeDisposition(sub);
  l.areaM2 = parseArea(r.advert_name);
  l.rentCzk = r.price_czk && r.price_czk > 1 ? r.price_czk : null;
  l.city = loc.city ?? null;
  l.district = loc.citypart ?? null;
  l.address = [loc.street, loc.citypart && loc.citypart !== loc.city ? `${loc.city} - ${loc.citypart}` : loc.city]
    .filter(Boolean)
    .join(", ") || null;
  l.gps = loc.gps_lat != null && loc.gps_lon != null ? { lat: loc.gps_lat, lng: loc.gps_lon } : null;
  l.images = (r.advert_images ?? []).map((u) => `${absoluteUrl(u)}${SDN_RESIZE}`);
  l.contact = { kind: r.premise_id ? "agency" : "private" };
  l.raw = r;
  return l;
}

export function mergeDetail(base: Listing, data: unknown): Listing {
  const d = parseOrThrow(DetailResponse, data, "Sreality detail").result;
  const l: Listing = { ...base, raw: { list: base.raw, detail: d } };
  if (d.advert_description) l.description = d.advert_description;
  const photos = detailImages(d.advert_images);
  if (photos.length) l.images = photos;
  if (d.price_czk && d.price_czk > 1) l.rentCzk = d.price_czk;
  l.fees = { ...l.fees, note: d.price_note || null };
  l.depositCzk = d.refundable_deposit ?? null;
  if (d.tenant_not_pay_commission) l.commissionCzk = 0;
  else if (d.commission != null && d.commission > 0) l.commissionCzk = d.commission;
  if (d.usable_area) l.areaM2 = d.usable_area;
  l.floor = d.floor_number ?? null;
  l.furnished = mapFurnished(d.furnished?.name);
  l.availableFrom = d.ready_date ?? null;
  l.postedAt = d.since ?? null;
  const phone = d.user?.user_phones?.find((p) => p.phone)?.phone ?? null;
  l.contact = {
    kind: d.premise?.name ? "agency" : "private",
    name: d.user?.user_name ?? null,
    email: d.user?.user_email ?? null,
    phone,
    agency: d.premise?.name ?? null,
  };
  return l;
}

/** All photos of the listing (the list only has the first three), in the portal's order. */
export function detailImages(raw: unknown[] | null | undefined): string[] {
  const out: Array<{ url: string; order: number }> = [];
  (raw ?? []).forEach((x, k) => {
    const o = x as { url?: unknown; order?: unknown } | string;
    const url = typeof o === "string" ? o : typeof o?.url === "string" ? o.url : null;
    if (url) out.push({ url, order: typeof o === "object" && typeof o.order === "number" ? o.order : k });
  });
  return [...new Set(out.sort((a, b) => a.order - b.order).map((x) => `${absoluteUrl(x.url)}${SDN_RESIZE}`))];
}

function mapFurnished(name: string | null | undefined): Listing["furnished"] {
  if (!name) return null;
  const n = name.toLowerCase();
  if (n.startsWith("částečně")) return "partly";
  if (n.startsWith("ano")) return "yes";
  if (n.startsWith("ne")) return "no";
  return null;
}

export function parseArea(text: string): number | null {
  const m = /(\d+(?:[.,]\d+)?)\s*m(?:²|2)/i.exec(text);
  return m?.[1] ? Number(m[1].replace(",", ".")) : null;
}

export const sreality: Source = {
  id: "sreality",
  label: "Sreality",
  schedule: { day: [8, 12], night: [20, 30] },
  async fetchLatest(ctx: SourceContext) {
    const out: Listing[] = [];
    for (const district of portalConfig(ctx, "sreality").districtIds) {
      const url = `${API}/search?category_type_cb=2&category_main_cb=1&locality_district_id=${district}&sort=-date&limit=${PAGE_SIZE}&offset=0&lang=cs`;
      const data = parseOrThrow(ListResponse, await ctx.http.json(url), "Sreality search");
      out.push(...data.results.map(mapListItem));
    }
    return out;
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.json(`${API}/${listing.sourceId}?lang=cs`));
  },
};
