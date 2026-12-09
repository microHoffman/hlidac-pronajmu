import * as cheerio from "cheerio";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { fetchNewMail, type Mail, type MailConfig } from "../mail/imap.ts";
import { cleanUrl, extractListings, isAlertSender, isIgnoredSender, isPrivateHost, listingKey, looksLikeListing, senderVerified, type MailListing } from "../mail/links.ts";
import { areaFromText, dispositionFromText } from "./bazos.ts";
import { parseCzk } from "./bravis.ts";
import type { Source, SourceContext } from "./types.ts";

export type MailKind = "personal" | "portal";

export interface EmailSourceOptions extends MailConfig {
  /**
   * Called for mail that is not a listing alert: replies from landlords ("personal") and portal mail without
   * listings, such as sign-up confirmations ("portal").
   */
  onOtherMail?: (mail: Mail, kind: MailKind) => Promise<void>;
}

/**
 * Listing alerts arriving by e-mail (portal watchdogs, Realitní pes, Grento…). Listings of portals that are
 * read directly are skipped when already stored; everything else becomes a listing of its own, completed
 * from the listing page when that page can be read, otherwise from the e-mail text.
 */
export function emailSource(o: EmailSourceOptions): Source {
  return {
    id: "email",
    label: "E-mailová upozornění",
    schedule: { day: [2, 4], night: [5, 10] },
    quietOk: true,
    async fetchLatest(ctx: SourceContext) {
      if (!ctx.state) throw new Error("email source needs state");
      const mails = await fetchNewMail(o, ctx.state, ctx.log);
      const out: Listing[] = [];
      for (const m of mails) {
        try {
          if (isIgnoredSender(m.from.address)) continue;
          const alert = isAlertSender(m.from.address);
          if (alert && !senderVerified(m.authResults, m.from.address)) {
            ctx.log.warn({ from: m.from.address, subject: m.subject }, "alert e-mail failed sender verification; forwarding instead");
            await o.onOtherMail?.(m, "portal");
            continue;
          }
          const found = alert ? await resolveTracked(extractListings(m.html, m.text), ctx) : [];
          if (!alert || !found.length) {
            await o.onOtherMail?.(m, alert ? "portal" : "personal");
            continue;
          }
          for (const f of found) {
            const l = toListing(f, m, ctx);
            if (l) out.push(l);
          }
          ctx.log.info({ from: m.from.address, subject: m.subject, links: found.length, new: out.length }, "alert e-mail read");
        } finally {
          ctx.state.set("email:uid", String(m.uid));
        }
      }
      return out;
    },
    async fetchDetail(l: Listing, ctx: SourceContext) {
      return completeFromPage(l, ctx);
    },
  };
}

/**
 * Replace click-tracking links (Realitní pes sends only Mailgun links) with the address they redirect to, one hop,
 * without visiting it. Links that turn out not to be listings are dropped; when the redirect can't be read the
 * tracking link is kept, so the listing isn't lost.
 */
export async function resolveTracked(found: MailListing[], ctx: Pick<SourceContext, "http" | "log">): Promise<MailListing[]> {
  const out: MailListing[] = [];
  for (const f of found) {
    if (!f.tracked) {
      out.push(f);
      continue;
    }
    const { tracked: _, ...rest } = f;
    try {
      if (isPrivateHost(new URL(f.url).hostname)) continue;
      if (!ctx.http.redirectTarget) {
        out.push(rest);
        continue;
      }
      const target = await ctx.http.redirectTarget(f.url, { timeoutMs: 15_000 });
      const url = target ? cleanUrl(target) : null;
      if (url && looksLikeListing(url)) out.push({ ...rest, url });
      else ctx.log.info({ title: f.title, target: url?.slice(0, 200) ?? null }, "tracking link does not lead to a listing; skipped");
    } catch (err) {
      ctx.log.warn({ title: f.title, err: (err as Error).message.slice(0, 200) }, "tracking link not resolved; keeping it");
      out.push(rest);
    }
  }
  return out;
}

export function toListing(f: MailListing, m: Mail, ctx: Pick<SourceContext, "known">): Listing | null {
  const key = listingKey(f.url);
  if (key && ctx.known?.(key.source, key.sourceId)) return null; // already read from the portal itself
  let id: string;
  try {
    const u = new URL(f.url);
    id = key ? `${key.source}:${key.sourceId}` : `url:${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}${u.search}`;
  } catch {
    return null;
  }
  const text = `${f.title} ${f.snippet}`;
  const l = emptyListing("email", id.slice(0, 300));
  l.url = f.url;
  l.title = f.title || m.subject;
  l.disposition = dispositionFromText(text);
  l.areaM2 = areaFromText(text);
  l.rentCzk = parseCzk(f.snippet);
  l.images = f.image ? [f.image] : [];
  l.description = `[E-mail od ${m.from.name || m.from.address}: ${m.subject}]\n${f.snippet}`;
  l.postedAt = m.date;
  l.raw = { from: m.from.address, subject: m.subject };
  return l;
}

/** Read the listing page (when it isn't behind bot protection) for its title, photo and text. Never throws. */
export async function completeFromPage(l: Listing, ctx: SourceContext): Promise<Listing> {
  try {
    if (isPrivateHost(new URL(l.url).hostname)) return l;
    const html = await ctx.http.text(l.url, { timeoutMs: 20_000 });
    if (html.includes("\0")) throw new Error("not a web page (binary content)");
    const page = readPage(html);
    return {
      ...l,
      title: l.title || page.title || l.title,
      images: [...new Set([...l.images, ...page.images])].slice(0, 10),
      description: `${l.description ?? ""}\n\nZe stránky inzerátu:\n${page.text}`.trim(),
      disposition: l.disposition ?? dispositionFromText(`${page.title} ${page.text.slice(0, 1500)}`),
      areaM2: l.areaM2 ?? areaFromText(`${page.title} ${page.description}`),
      rentCzk: l.rentCzk ?? parseCzk(`${page.title} ${page.description}`),
    };
  } catch (err) {
    ctx.log.info({ url: l.url, err: (err as Error).message.slice(0, 200) }, "listing page not readable; using the e-mail text");
    return l;
  }
}

export function readPage(html: string): { title: string; description: string; text: string; images: string[] } {
  const $ = cheerio.load(html);
  const meta = (p: string) => $(`meta[property="${p}"], meta[name="${p}"]`).attr("content")?.trim() ?? "";
  const title = meta("og:title") || $("title").text().trim();
  const description = meta("og:description") || meta("description");
  const images = [meta("og:image")].filter((u) => /^https?:/i.test(u));
  $("script, style, noscript, svg, nav, header, footer, iframe, form").remove();
  const main = $("main").length ? $("main") : $("body");
  const text = `${description}\n${main.text()}`.replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim().slice(0, 5000);
  return { title, description, text, images };
}
