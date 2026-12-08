import * as cheerio from "cheerio";
import { normalizeDisposition, type Disposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { type Source, type SourceContext, portalConfig } from "./types.ts";

// Reality › Byty › Nabídka (typ=3 = pronájem) within `humkreis` km of a postcode (profile portals.bazos).
// The feed always holds the newest 50 ads; around Brno at 25 km that is roughly the last 9-10 days.
export function rssUrl(c: { postcode: string; radiusKm: number }): string {
  return `https://www.bazos.cz/rss.php?rub=re&cat=65&typ=3&hlokalita=${c.postcode.replace(/\s/g, "")}&humkreis=${c.radiusKm}`;
}

const AD_ID = /\/inzerat\/(\d+)\//;

/** "2+kk", "3 + 1", garsoniéra; a room in a shared flat is "room". Not "3,5+1" (half rooms are ambiguous). */
export function dispositionFromText(text: string): Disposition | null {
  if (/(^|[^\p{L}])pokoj(e|ů|i|em)?([^\p{L}]|$)/iu.test(text)) return "room";
  const m = /(?<![\d,.])(\d)\s*\+\s*(kk|\d)(?!\d|[,.]\d)/i.exec(text);
  if (m) return normalizeDisposition(m[0]);
  if (/garson/i.test(text)) return "1+kk";
  return null;
}

/** "52 m2", "52 m²", "84㎡", "70M2"; null unless there is exactly one plausible value. */
export function areaFromText(text: string): number | null {
  const values = [...text.matchAll(/(?<![\d,.])(\d{2,3}(?:[,.]\d{1,2})?)\s*(?:m2|m²|㎡)(?![\p{L}\d])/giu)]
    .map((m) => Number(m[1]!.replace(",", ".")))
    .filter((n) => n >= 8 && n <= 400);
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0]! : null;
}

/** "11 000", "11 000 Kč" → 11000; "Dohodou", "V textu", "Nabídněte" → null. */
export function priceFromText(text: string | undefined): number | null {
  const t = (text ?? "").replace(/\s|Kč|,-/g, "");
  return /^\d{3,7}$/.test(t) ? Number(t) : null;
}

function textOfHtml(html: string): string {
  const $ = cheerio.load(`<div id="x">${html.replace(/<br\s*\/?>\r?\n?/gi, "\n")}</div>`);
  return $("#x").text().replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface RssItem {
  title: string;
  link: string;
  description: string;
  pubDate: string;
}

export function mapRssItem(item: RssItem): Listing {
  const id = AD_ID.exec(item.link)?.[1];
  if (!id) throw new SourceError("schema_changed", `Bazoš RSS item link without an ad number: ${item.link}`);
  const l = emptyListing("bazos", id);
  l.url = item.link.replace(/^http:/, "https:");
  // The RSS title is "<first 60 chars of the title>: <price>".
  const sep = item.title.lastIndexOf(": ");
  const title = sep >= 0 ? item.title.slice(0, sep).trim() : item.title.trim();
  l.title = title;
  l.rentCzk = sep >= 0 ? priceFromText(item.title.slice(sep + 2)) : null;
  l.disposition = dispositionFromText(title);
  l.areaM2 = areaFromText(title);
  const $ = cheerio.load(item.description);
  l.images = $("img")
    .map((_, el) => $(el).attr("src"))
    .get()
    .filter((s): s is string => !!s);
  // The feed only carries the start of the text ("... "); fetchDetail replaces it with the full text.
  l.description = textOfHtml(item.description) || null;
  const posted = new Date(item.pubDate);
  l.postedAt = Number.isNaN(posted.getTime()) ? null : posted.toISOString();
  l.raw = item;
  return l;
}

export function parseRss(xml: string): Listing[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  if ($("rss > channel").length !== 1) {
    throw new SourceError("schema_changed", "Bazoš RSS has no <rss><channel>", { sample: xml.slice(0, 2000) });
  }
  return $("channel > item")
    .map((_, el) => {
      const it = $(el);
      const item: RssItem = {
        title: it.children("title").text(),
        link: it.children("link").text().trim(),
        description: it.children("description").text(),
        pubDate: it.children("pubDate").text(),
      };
      if (!item.title || !item.link) {
        throw new SourceError("schema_changed", "Bazoš RSS item without title or link", { sample: $.xml(el).slice(0, 2000) });
      }
      return mapRssItem(item);
    })
    .get();
}

/** Merge the ad page: full title and text, all photos, PSČ + town and the approximate map point. */
export function mergeDetail(base: Listing, html: string): Listing {
  const $ = cheerio.load(html);
  const h1 = $("h1.nadpisdetail").first().text().trim();
  const body = $(".popisdetail").first();
  if (!h1 || body.length === 0) {
    throw new SourceError("schema_changed", `Bazoš ad page ${base.url} has no title or description block`, { sample: html.slice(0, 2000) });
  }
  const l: Listing = { ...base };
  l.title = h1;
  l.description = textOfHtml(body.html() ?? "") || l.description;
  l.disposition = dispositionFromText(h1) ?? l.disposition;
  l.areaM2 = areaFromText(h1) ?? l.areaM2;

  const images = $(".carousel-cell-image")
    .map((_, el) => $(el).attr("data-flickity-lazyload") ?? $(el).attr("src"))
    .get()
    .filter((s): s is string => !!s);
  if (images.length) l.images = [...new Set(images)];

  // Rows of the info table: "Jméno:", "Lokalita:", "Cena:".
  const row = (label: string) =>
    $("td")
      .filter((_, td) => $(td).find("td").length === 0 && $(td).text().trim().startsWith(label))
      .first()
      .parent();
  const loc = row("Lokalita:");
  const map = loc.find('a[href*="google.com/maps/place/"]').attr("href");
  const point = map ? /maps\/place\/(-?\d+\.\d+),(-?\d+\.\d+)/.exec(map) : null;
  // Bazoš labels this point "Přibližná lokalita" (approximate); it is what the ad gives.
  if (point) l.gps = { lat: Number(point[1]), lng: Number(point[2]) };
  const links = loc.find("a").map((_, a) => $(a).text().trim()).get();
  const psc = links[0] && /^\d{3}\s?\d{2}$/.test(links[0]) ? links[0] : null;
  const town = links[1] || null;
  if (town) l.city = town;
  if (psc || town) l.address = [psc, town].filter(Boolean).join(" ");

  const price = priceFromText(row("Cena:").find("b").text());
  if (price != null) l.rentCzk = price;

  // Bazoš terms forbid automated contacting: keep the advertiser's name only, never the phone.
  const name = row("Jméno:").find("b").text().trim();
  if (name) l.contact = { name, phone: null, email: null };

  l.raw = { list: base.raw, detail: { title: h1, map: map ?? null, location: links, name: name || null } };
  return l;
}

export const bazos: Source = {
  id: "bazos",
  label: "Bazoš",
  schedule: { day: [10, 12], night: [30, 35] },
  async fetchLatest(ctx: SourceContext) {
    return parseRss(await ctx.http.text(rssUrl(portalConfig(ctx, "bazos")), { headers: { Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8" } }));
  },
  async fetchDetail(listing, ctx) {
    return mergeDetail(listing, await ctx.http.text(listing.url));
  },
};
