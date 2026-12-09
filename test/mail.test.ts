import { describe, expect, it } from "vitest";
import { mailMessage, mailtoUrl, newPart, replySubject } from "../src/mail/forward.ts";
import { emptyListing } from "../src/domain/listing.ts";
import { createHttpClient } from "../src/http/client.ts";
import type { Mail } from "../src/mail/imap.ts";
import { cleanUrl, extractListings, isAlertSender, isPrivateHost, isTrackingLink, listingKey, looksLikeListing, senderVerified } from "../src/mail/links.ts";
import { completeFromPage, readPage, resolveTracked, toListing } from "../src/sources/email.ts";
import type { SourceContext } from "../src/sources/types.ts";

const ALERT_HTML = `<html><body><table>
<tr><td><a href="https://www.realitnipes.cz/x/abc"><img src="https://img.example.com/1.jpg"></a>
  <a href="https://www.ceskereality.cz/pronajem/byty/byty-2-kk/brno/pronajem-bytu-2-kk-55-m2-brno-3456789.html?utm_source=pes">Pronájem bytu 2+kk 55 m², Brno – Žabovřesky</a>
  <p>18 500 Kč/měsíc + 3 000 Kč poplatky</p></td></tr>
<tr><td><a href="https://www.sreality.cz/detail/pronajem/byt/3+1/brno-kralovo-pole/2878431308?utm_campaign=x">Pronájem bytu 3+1 78 m²</a> 24 000 Kč</td></tr>
<tr><td><a href="https://www.realitnipes.cz/nastaveni">Nastavení hlídacího psa</a> · <a href="https://www.realitnipes.cz/odhlasit?u=1">Odhlásit</a></td></tr>
</table></body></html>`;

const mail = (over: Partial<Mail> = {}): Mail => ({
  uid: 5,
  from: { address: "pes@realitnipes.cz", name: "Realitní pes" },
  to: "bot@example.com",
  subject: "2 nové nabídky",
  date: "2026-12-08T10:00:00.000Z",
  text: "",
  html: ALERT_HTML,
  messageId: null,
  authResults: "mx.google.com; dkim=pass header.i=@realitnipes.cz; spf=pass; dmarc=pass (p=NONE) header.from=realitnipes.cz",
  ...over,
});

describe("alert e-mails", () => {
  it("finds listing links with their text and skips settings links", () => {
    const found = extractListings(ALERT_HTML, null);
    expect(found.map((f) => f.url)).toEqual([
      "https://www.ceskereality.cz/pronajem/byty/byty-2-kk/brno/pronajem-bytu-2-kk-55-m2-brno-3456789.html",
      "https://www.sreality.cz/detail/pronajem/byt/3+1/brno-kralovo-pole/2878431308",
    ]);
    expect(found[0]!.title).toContain("2+kk 55 m²");
    expect(found[0]!.snippet).toContain("18 500 Kč");
  });

  it("maps portal URLs to known sources", () => {
    expect(listingKey("https://www.sreality.cz/detail/pronajem/byt/2%2B1/brno/2878431308")).toEqual({ source: "sreality", sourceId: "2878431308" });
    expect(listingKey("https://www.bezrealitky.cz/nemovitosti-byty-domy/1089730-nabidka-pronajem-bytu")).toEqual({ source: "bezrealitky", sourceId: "1089730" });
    expect(listingKey("https://reality.idnes.cz/detail/pronajem/byt/predklasteri-palackeho/6b17d531687f6e70d40375b0/")).toEqual({ source: "idnes", sourceId: "6b17d531687f6e70d40375b0" });
    expect(listingKey("https://www.bravis.cz/pronajem-bytu-1kk-brno-stred-08160")).toEqual({ source: "bravis", sourceId: "08160" });
    expect(listingKey("https://www.ceskereality.cz/x/123.html")).toBeNull();
  });

  it("turns links into listings, skipping ones already read from the portal", () => {
    const [ceske, sreality] = extractListings(ALERT_HTML, null);
    const known = (s: string, id: string) => s === "sreality" && id === "2878431308";
    expect(toListing(sreality!, mail(), { known })).toBeNull();
    const l = toListing(ceske!, mail(), { known })!;
    expect(l).toMatchObject({ source: "email", disposition: "2+kk", areaM2: 55, rentCzk: 18500, images: ["https://img.example.com/1.jpg"] });
    expect(l.sourceId).toBe("url:ceskereality.cz/pronajem/byty/byty-2-kk/brno/pronajem-bytu-2-kk-55-m2-brno-3456789.html");
    expect(l.description).toContain("Realitní pes");
  });

  it("checks the sender", () => {
    expect(isAlertSender("noreply@info.sreality.cz")).toBe(true);
    expect(isAlertSender("pronajimatel@seznam.cz")).toBe(false); // a landlord's personal address, not a portal
    expect(senderVerified(mail().authResults, "pes@realitnipes.cz")).toBe(true);
    expect(senderVerified("mx.google.com; dkim=fail; spf=softfail; dmarc=fail header.from=realitnipes.cz", "pes@realitnipes.cz")).toBe(false);
    expect(senderVerified("mx.google.com; dkim=pass header.i=@evil.example", "pes@realitnipes.cz")).toBe(false);
  });

  it("never treats local addresses or non-listing links as listings", () => {
    expect(isPrivateHost("192.168.1.5")).toBe(true);
    expect(isPrivateHost("remote-dev")).toBe(true);
    expect(isPrivateHost("www.sreality.cz")).toBe(false);
    expect(looksLikeListing("http://10.0.0.1/detail/123456")).toBe(false);
    expect(looksLikeListing("https://www.grento.cz/odhlaseni/123456")).toBe(false);
    expect(looksLikeListing("https://realitni-pes.cz/email-verification/6b17e0c652751704d840bb72_6b17e0c652751704d840bb73")).toBe(false);
    expect(looksLikeListing("https://photo.ulovdomov.cz/1c/CEYgkUGSNR24398051")).toBe(false);
    expect(looksLikeListing("https://www.ulovdomov.cz/inzerat/pronajem-bytu-2-1-zidlochovice/5551234")).toBe(true);
    expect(cleanUrl("https://a.cz/x?id=5&utm_source=y#top")).toBe("https://a.cz/x?id=5");
  });

  it("reads Realitní pes e-mails, whose links all go through Mailgun click tracking", async () => {
    // Shaped like Realitní pes's mail (made-up tokens): the image, title and "Zobrazit nabídku" share one tracking link;
    // "Hlídat nabídku", "Zobrazit plány" and the footer have their own. Random tokens may contain digits or words like "help".
    const t = (id: string) => `https://email.mailgun.realitni-pes.cz/c/eJx${id}AbCdEf_GhIjKl-12345678`;
    const html = `<table>
      <tr><td><a href="${t("flatA")}"><img src="https://img.example.com/a.jpg"></a> reality.idnes.cz
        <a href="${t("flatA")}">Pronájem bytu 3+1 82 m²</a> Ečerova, Brno - Bystrc Cena22 000 Kč Užitná plocha82 m²
        <table><tr><td><a href="${t("flatA")}">Zobrazit nabídku</a></td><td><a href="${t("watchA")}">Hlídat nabídku</a></td></tr></table></td></tr>
      <tr><td>Potřebujete více hlídacích psů? <a href="${t("plans99999help")}">Zobrazit plány</a></td></tr>
      <tr><td><a href="${t("app")}">PŘEJÍT DO APLIKACE</a> <a href="mailto:ahoj@realitni-pes.cz">NAHLÁSIT PROBLÉM</a> Zrušit <a href="${t("unsub")}">zde</a></td></tr>
    </table>`;
    expect(isTrackingLink(t("flatA"))).toBe(true);
    expect(isTrackingLink("https://www.email.cz/c/x")).toBe(false);
    const found = extractListings(html, "");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ url: t("flatA"), title: "Pronájem bytu 3+1 82 m²", tracked: true });
    expect(found[0]?.snippet).toContain("22 000 Kč");

    const targets: Record<string, string> = { [t("flatA")]: "https://reality.idnes.cz/detail/pronajem/byt/brno-ecerova/6b1934c6995b5f99b80c37f8/?utm_source=pes" };
    const asked: string[] = [];
    const log = { info: () => {}, warn: () => {} };
    const ctx = (redirectTarget: (u: string) => Promise<string | null>) => ({ http: { text: async () => "", json: async () => ({}) as never, redirectTarget }, log }) as unknown as SourceContext;
    const resolved = await resolveTracked(found, ctx(async (u) => (asked.push(u), targets[u] ?? null)));
    expect(asked).toEqual([t("flatA")]); // only the listing's link, never the unsubscribe or plan links
    const { tracked: _, ...rest } = found[0]!;
    expect(resolved).toEqual([{ ...rest, url: "https://reality.idnes.cz/detail/pronajem/byt/brno-ecerova/6b1934c6995b5f99b80c37f8/" }]);
    expect(listingKey(resolved[0]!.url)).toEqual({ source: "idnes", sourceId: "6b1934c6995b5f99b80c37f8" }); // known listings get skipped

    // Leading somewhere that isn't a listing: dropped. Not resolvable right now: kept as it is.
    expect(await resolveTracked(found, ctx(async () => "https://realitni-pes.cz/plany"))).toEqual([]);
    const kept = await resolveTracked(found, ctx(async () => Promise.reject(new Error("timeout"))));
    expect(kept.map((k) => k.url)).toEqual([t("flatA")]);
  });

  it("reads where a redirect points without following it", async () => {
    const seen: Array<RequestInit["redirect"]> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push(init?.redirect);
      return String(url).endsWith("/c/moved") ? new Response(null, { status: 302, headers: { location: "/detail/123456" } }) : new Response("page");
    }) as typeof fetch;
    const http = createHttpClient({ minGapMs: 0, fetchImpl });
    expect(await http.redirectTarget?.("https://email.example.cz/c/moved")).toBe("https://email.example.cz/detail/123456");
    expect(await http.redirectTarget?.("https://email.example.cz/c/page")).toBeNull();
    expect(seen).toEqual(["manual", "manual"]);
  });

  it("reads a listing page", () => {
    const p = readPage(`<html><head><meta property="og:title" content="Byt 2+kk, 60 m²"><meta property="og:image" content="https://i.cz/a.jpg"></head><body><nav>menu</nav><main>Nájem 20 000 Kč</main><script>x()</script></body></html>`);
    expect(p).toMatchObject({ title: "Byt 2+kk, 60 m²", images: ["https://i.cz/a.jpg"] });
    expect(p.text).toContain("Nájem 20 000 Kč");
    expect(p.text).not.toContain("menu");
  });

  it("keeps the e-mail text when the link serves a file instead of a page", async () => {
    const l = { ...emptyListing("email", "url:x.cz/1"), url: "https://x.cz/123456", description: "z e-mailu" };
    const ctx = { http: { text: async () => "\x89PNG\r\n\x1a\n\0\0\0\rIHDR", json: async () => ({}) }, log: { info: () => {} } } as unknown as SourceContext;
    expect((await completeFromPage(l, ctx)).description).toBe("z e-mailu");
  });
});

describe("forwarded e-mails", () => {
  it("keeps only the new part of a reply and escapes it", () => {
    expect(newPart("Dobrý den, byt je volný.\n\nDne 8. 12. 2026 v 10:00 Simon napsal:\n> Dobrý den")).toBe("Dobrý den, byt je volný.");
    const m = mailMessage(mail({ from: { address: "jana@example.com", name: "Jana" }, subject: "Re: byt <Žabovřesky>", text: "Ano, prohlídka v pátek." }), "personal");
    expect(m).toContain("📧 <b>Jana &lt;jana@example.com&gt;</b>");
    expect(m).toContain("byt &lt;Žabovřesky&gt;");
  });

  it("builds reply links", () => {
    expect(replySubject("Dotaz")).toBe("Re: Dotaz");
    expect(replySubject("RE: Dotaz")).toBe("RE: Dotaz");
    expect(mailtoUrl("jana@example.com", "Re: Byt 2+kk", "Dobrý den")).toBe("mailto:jana@example.com?subject=Re%3A%20Byt%202%2Bkk&body=Dobr%C3%BD%20den");
  });
});
