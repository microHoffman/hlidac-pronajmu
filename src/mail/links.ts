import * as cheerio from "cheerio";

/**
 * Senders whose e-mails are listing alerts (portals and watchdog services you subscribed to).
 * Matched against the From domain, including subdomains. Mail from anyone else is forwarded to Telegram.
 */
export const ALERT_SENDER_DOMAINS = [
  "sreality.cz", "bezrealitky.cz", "ulovdomov.cz", "idnes.cz", "realitymix.cz", "bazos.cz",
  "realingo.cz", "realitify.cz", "flatio.cz", "flatio.com", "bravis.cz", "remax-czech.cz",
  "realitnipes.cz", "realitni-pes.cz", "apify.com", "grento.cz", "annonce.cz", "ceskereality.cz", "reality.cz", "expats.cz",
  "eurobydleni.cz", "mmreality.cz", "century21.cz",
];

/** Mail that is never forwarded (account notices of the mailbox itself). */
const IGNORED_SENDERS = ["accounts.google.com", "google.com", "googlemail.com"];

export function domainOf(address: string | undefined | null): string {
  return (address ?? "").toLowerCase().split("@").pop()?.trim() ?? "";
}

const matchesDomain = (domain: string, list: string[]) => list.some((d) => domain === d || domain.endsWith(`.${d}`));

export function isAlertSender(fromAddress: string | undefined | null): boolean {
  return matchesDomain(domainOf(fromAddress), ALERT_SENDER_DOMAINS);
}

export function isIgnoredSender(fromAddress: string | undefined | null): boolean {
  return matchesDomain(domainOf(fromAddress), IGNORED_SENDERS);
}

/**
 * Whether Gmail verified the sender (DMARC pass, or a passing DKIM signature from the From domain).
 * Spoofed "portal" mail could otherwise make the bot fetch arbitrary links.
 */
export function senderVerified(authResults: string | undefined | null, fromAddress: string | undefined | null): boolean {
  if (!authResults) return false;
  const from = domainOf(fromAddress);
  if (/\bdmarc=pass\b/i.test(authResults) && new RegExp(`header\\.from=${from.replace(/\./g, "\\.")}`, "i").test(authResults)) return true;
  for (const m of authResults.matchAll(/\bdkim=pass\b[^;]*?header\.(?:i|d)=@?([a-z0-9.-]+)/gi)) {
    const d = (m[1] ?? "").toLowerCase();
    if (from === d || from.endsWith(`.${d}`) || d.endsWith(`.${from}`)) return true;
  }
  return false;
}

/** Listing URLs of portals we already read: map to that source's id so known listings are skipped. */
const KNOWN: Array<{ source: string; re: RegExp }> = [
  { source: "sreality", re: /sreality\.cz\/detail\/[^?#]*?\/(\d{5,})(?:[/?#]|$)/i },
  { source: "bezrealitky", re: /bezrealitky\.cz\/nemovitosti-byty-domy\/(\d+)/i },
  { source: "ulovdomov", re: /ulovdomov\.cz\/inzerat\/[^?#]*?\/(\d+)(?:[/?#]|$)/i },
  { source: "idnes", re: /reality\.idnes\.cz\/detail\/[^?#]*?\/([0-9a-f]{24})(?:[/?#]|$)/i },
  { source: "realitymix", re: /realitymix\.cz\/detail\/[^?#]*?-(\d+)\.html/i },
  { source: "bazos", re: /bazos\.cz\/inzerat\/(\d+)/i },
  { source: "realingo", re: /realingo\.cz\/[^?#]*?\/(\d{5,})(?:[/?#]|$)/i },
  { source: "flatio", re: /flatio\.c(?:z|om)\/[^?#]*?\/(\d+)-/i },
  { source: "bravis", re: /bravis\.cz\/pronajem-[^?#]*?-(\d{5})(?:[/?#]|$)/i },
  { source: "remax", re: /remax-czech\.cz\/reality\/detail\/(\d+)/i },
];

export function listingKey(url: string): { source: string; sourceId: string } | null {
  for (const k of KNOWN) {
    const m = k.re.exec(url);
    if (m?.[1]) return { source: k.source, sourceId: m[1] };
  }
  return null;
}

/** Strip tracking parameters and fragments. */
export function cleanUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|_hs|ref$|source$|campaign)/i.test(p)) u.searchParams.delete(p);
    return u.toString();
  } catch {
    return url;
  }
}

/** Links in alert e-mails that are not listings: settings, unsubscribe, logins, social profiles, app stores. */
const NOT_LISTING = /unsubscribe|odhlas|verif|confirm|potvr|aktivac|activat|reset|token=|nastaven|settings|preferen|login|prihlas|registr|heslo|password|facebook\.com|instagram\.com|twitter\.com|x\.com\/|linkedin|youtube|play\.google|apps\.apple|mailto:|tel:|\/gdpr|podminky|obchodni|ochrana|privacy|napoveda|help|kontakt|faq|\.(png|jpe?g|gif|svg|css)(\?|$)/i;
/** Hosts that serve photos and files, not pages (e.g. photo.ulovdomov.cz/1c/CEYgkUGSNR24398051, which has no extension). */
const FILE_HOST = /^(photos?|img|images?|static|cdn|media|files?)\d*\./i;
/** Something in the path that looks like a single listing. */
const LISTING_HINT = /\/(detail|inzerat|nemovitost|byt|pronajem|nabidka|listing|property|offer|estate|r)\b|\d{5,}/i;

export function looksLikeListing(url: string): boolean {
  if (!/^https?:\/\//i.test(url) || NOT_LISTING.test(url)) return false;
  try {
    const u = new URL(url);
    if (isPrivateHost(u.hostname) || FILE_HOST.test(u.hostname)) return false;
    return listingKey(url) !== null || LISTING_HINT.test(u.pathname + u.search);
  } catch {
    return false;
  }
}

/**
 * Click-tracking links (Mailgun and the like: email.mailgun.realitni-pes.cz/c/eJx…). They only redirect to the real
 * address, and their random token can look like anything, so they are judged by the link text and resolved later.
 */
export function isTrackingLink(url: string): boolean {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && /(^|\.)(mailgun|email|click|links?)\./i.test(u.hostname) && /^\/c\/[\w-]{20,}/.test(u.pathname);
  } catch {
    return false;
  }
}

/** Link text that leads to a listing: its title ("Pronájem bytu 2+kk 55 m²") or a "show the offer" button. */
const LISTING_TEXT = /^(zobrazit|otevřít) (nabídku|inzerát|detail)|^detail\b|pronájem|\b\d\+(kk|\d)\b/i;

/** Never fetch addresses on the local network from a link in an e-mail. */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".ts.net") || !h.includes(".")) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return h.startsWith("[") || h.includes(":");
}

export interface MailListing {
  url: string;
  title: string;
  /** Text of the block around the link (price, size, address as the e-mail shows them). */
  snippet: string;
  image: string | null;
  /** A click-tracking link: resolve it to the real address before use. */
  tracked?: boolean;
}

/** Listing links in an alert e-mail, each with the text of the block it sits in. */
export function extractListings(html: string | null | undefined, text: string | null | undefined): MailListing[] {
  const byUrl = new Map<string, MailListing>();
  /** Tracking links whose text named a listing (the image and footer links share no URL with them). */
  const trackedListing = new Set<string>();
  const add = (rawUrl: string, title: string, snippet: string, image: string | null) => {
    const url = cleanUrl(rawUrl.trim());
    const tracked = isTrackingLink(url);
    if (tracked) {
      if (LISTING_TEXT.test(title.replace(/\s+/g, " ").trim())) trackedListing.add(url);
    } else if (!looksLikeListing(url)) return;
    const prev = byUrl.get(url);
    const t = title.replace(/\s+/g, " ").trim();
    const s = snippet.replace(/\s+/g, " ").trim().slice(0, 800);
    if (!prev) byUrl.set(url, { url, title: t, snippet: s, image, ...(tracked ? { tracked } : {}) });
    else {
      if (t.length > prev.title.length && t.length < 160) prev.title = t;
      if (s.length > prev.snippet.length) prev.snippet = s;
      prev.image ??= image;
    }
  };
  if (html) {
    const $ = cheerio.load(html);
    $("a[href]").each((_, a) => {
      const el = $(a);
      // The smallest surrounding block that holds more than the link itself.
      let block = el.parent();
      for (let i = 0; i < 6 && block.length && block.text().replace(/\s+/g, " ").trim().length < 40; i++) block = block.parent();
      const container = el.closest("td, li, article, section").length ? el.closest("td, li, article, section") : block;
      const img = el.find("img").attr("src") ?? container.find("img").first().attr("src") ?? null;
      add(el.attr("href") ?? "", el.text(), container.text() || block.text(), img && /^https?:/i.test(img) ? img : null);
    });
  }
  const found = () => [...byUrl.values()].filter((l) => !l.tracked || trackedListing.has(l.url));
  if (!found().length && text) {
    for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
      const at = m.index ?? 0;
      add(m[0], "", text.slice(Math.max(0, at - 300), at), null);
    }
  }
  return found();
}
