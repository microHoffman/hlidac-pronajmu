import { knownFees, knownMonthlyTotal, type Listing } from "../domain/listing.ts";
import type { Verdict } from "../db/db.ts";
import type { HealthChange } from "../health/health.ts";
import { distanceKm } from "../pipeline/geo.ts";
import { linesText } from "../geo/stops.ts";
import { nightText } from "../geo/transit.ts";
import type { GeoPoint } from "../domain/listing.ts";
import type { AiResult } from "../ai/schema.ts";
import type { AlertContext } from "../pipeline/context.ts";

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const czk = (n: number) => `${Math.round(n).toLocaleString("cs-CZ")} Kč`;

const SOURCE_LABELS: Record<string, string> = {
  sreality: "Sreality",
  bezrealitky: "Bezrealitky",
  ulovdomov: "UlovDomov",
  idnes: "iDNES Reality",
  realitymix: "RealityMix",
  bazos: "Bazoš",
  realingo: "Realingo",
  realitify: "Realitify",
  flatio: "Flatio",
  bravis: "Bravis",
  remax: "RE/MAX",
  facebook: "Facebook",
  email: "E-mail",
};

export function sourceLabel(id: string): string {
  return SOURCE_LABELS[id] ?? id;
}

const CAPTION_LIMIT = 1024;

/**
 * Telegram HTML caption for a listing alert. Lines have priorities; the least important ones are dropped
 * until the text fits Telegram's 1024-character photo caption.
 */
export function formatListing(l: Listing, verdict: Verdict, reasons: string[], center?: GeoPoint, ai?: AiResult | null, ctx?: AlertContext, limit = CAPTION_LIMIT): string {
  const lines: Array<{ p: number; text: string }> = [];
  const add = (p: number, text: string | null | false | undefined) => {
    if (text) lines.push({ p, text });
  };

  const head = [l.disposition ?? "?", l.areaM2 ? `${l.areaM2} m²` : null, l.district ?? l.city].filter(Boolean).join(" · ");
  const badge = ai ? `${verdict === "maybe" ? "🟡" : "🟢"} ${ai.fit_score}/100 · ` : verdict === "maybe" ? "❓ " : "🏠 ";
  add(0, `${badge}<b>${esc(head)}</b>`);
  if (ai?.headline_cs) add(2, `<i>${esc(truncate(ai.headline_cs, 160))}</i>`);

  // Monthly cost: structured fees first, AI-read fees when the portal has none.
  const fees = knownFees(l.fees);
  const total = knownMonthlyTotal(l);
  const mc = ai?.monthly_costs;
  if (l.rentCzk != null && fees != null && fees > 0 && total != null) {
    add(0, `💰 ${czk(l.rentCzk)} + poplatky ${czk(fees)} = <b>${czk(total)}/měs.</b>`);
    const split = [l.fees.service ? `služby ${czk(l.fees.service)}` : null, l.fees.utilities ? `energie ${czk(l.fees.utilities)}` : null].filter(Boolean);
    if (split.length > 1) add(4, `   (${split.join(" · ")})`);
  } else if (mc?.total_czk != null && (mc.rent_czk ?? l.rentCzk) != null) {
    const rent = (mc.rent_czk ?? l.rentCzk) as number;
    const tag = mc.fees_estimated ? " (odhad AI)" : " (z textu)";
    add(0, mc.fees_czk ? `💰 ${czk(rent)} + poplatky ${mc.fees_estimated ? "~" : ""}${czk(mc.fees_czk)} = <b>${czk(mc.total_czk)}/měs.</b>${tag}` : `💰 <b>${czk(mc.total_czk)}/měs.</b>${tag}`);
  } else if (l.rentCzk != null) {
    add(0, `💰 <b>${czk(l.rentCzk)}/měs.</b>${fees != null ? "" : l.fees.note ? " + poplatky (viz poznámka)" : " + poplatky neuvedeny"}`);
  } else {
    add(0, "💰 cena neuvedena");
  }
  if (mc?.fees_breakdown_cs) add(4, `   ${esc(truncate(mc.fees_breakdown_cs, 160))}`);
  else if (l.fees.note) add(4, `📝 ${esc(truncate(l.fees.note, 160))}`);

  const deposit = l.depositCzk ?? ai?.deposit_czk ?? null;
  const commission = l.commissionCzk ?? ai?.commission_czk ?? null;
  const upfront = [
    deposit != null ? `kauce ${czk(deposit)}` : null,
    commission === 0 ? "bez provize" : commission != null ? `provize ${czk(commission)}` : null,
  ].filter(Boolean);
  if (upfront.length) add(3, `🔐 ${upfront.join(" · ")}`);
  // Upfront: deposit + commission + first month (rent and fees when known).
  const firstMonth = total ?? mc?.total_czk ?? l.rentCzk;
  if (deposit != null && firstMonth != null) {
    const agencyUnknown = commission == null && l.contact?.kind === "agency";
    add(4, `💳 Na začátek ≈ <b>${czk(deposit + (commission ?? 0) + firstMonth)}</b> (kauce${commission ? " + provize" : ""} + 1. měsíc${agencyUnknown ? "; provize RK neuvedena" : ""})`);
  }
  if (ctx?.market) {
    const m = ctx.market;
    const diff = Math.round(((m.perM2 - m.median) / m.median) * 100);
    const rel = Math.abs(diff) < 3 ? "≈ medián" : `${diff > 0 ? "+" : "−"}${Math.abs(diff)} % vs. medián`;
    add(5, `📊 ${Math.round(m.perM2)} Kč/m² · ${rel} ${esc(m.area)} (${Math.round(m.median)} Kč/m², ${m.samples} nabídek)`);
  }

  if (l.address) {
    const km = center && l.gps ? ` (≈${distanceKm(l.gps, center).toFixed(1)} km od centra)` : "";
    add(1, `📍 ${esc(l.address)}${km}`);
  }
  if (ctx?.transit) {
    const t = ctx.transit;
    add(2, `🚇 Do centra ~${t.toCentreMin} min MHD (ráno ve všední den, vč. ${t.walkMin} min pěšky${t.lines.length ? `; ${esc(t.lines.join(", "))} ze zast. ${esc(t.stop)}` : ""}${ctx.placeNote ? `; ${esc(ctx.placeNote)}` : ""})`);
    add(4, `🌙 ${esc(nightText(t.night))}`);
  }
  if (ctx?.stops.length) {
    add(3, `🚏 ${ctx.stops.map((s, i) => `${esc(s.name)} ${s.walkMin} min pěšky (${esc(linesText(s.lines, i ? 3 : 4))})`).join(" · ")}`);
  }
  const availableFrom = l.availableFrom ?? ai?.available_from ?? null;
  const floor = l.floor ?? ai?.floor ?? null;
  const furnished = l.furnished ?? ai?.furnished ?? null;
  const facts = [
    availableFrom ? `volné od ${formatDate(availableFrom)}` : null,
    floor != null ? `${floor}. patro` : null,
    furnished ? { yes: "vybavený", partly: "částečně vybavený", no: "nevybavený" }[furnished] : null,
    ai?.min_lease_months ? `min. ${ai.min_lease_months} měs.` : null,
  ].filter(Boolean);
  if (facts.length) add(3, `🗓 ${facts.join(" · ")}`);

  const pets = l.petsAllowed ?? ai?.pets_allowed ?? null;
  const features = [
    ai?.has_lift ? "výtah" : null,
    ai?.balcony ? "balkon" : null,
    ai?.parking ? "parkování" : null,
    ai?.cellar ? "sklep" : null,
    ai?.bathtub ? "🛁 vana" : null,
    pets === true ? "🐾 zvířata OK" : pets === false ? "zvířata ne" : null,
    ai?.permanent_residence === true ? "trvalý pobyt OK" : ai?.permanent_residence === false ? "trvalý pobyt ne" : null,
  ].filter(Boolean);
  if (features.length) add(5, `🏢 ${features.join(" · ")}`);

  if (ai?.warnings_cs.length) add(1, `⚠️ ${esc(ai.warnings_cs.slice(0, 2).map((w) => truncate(w, 140)).join(" · "))}`);
  if (ai?.pros_cs.length) add(6, `👍 ${esc(ai.pros_cs.slice(0, 3).map((x) => truncate(x, 70)).join(" · "))}`);
  if (ai?.cons_cs.length) add(6, `👎 ${esc(ai.cons_cs.slice(0, 3).map((x) => truncate(x, 70)).join(" · "))}`);

  const c = l.contact;
  if (c) {
    const who = c.kind === "private" ? "soukromník" : c.agency ?? (c.kind === "agency" ? "RK" : null);
    const parts = [who ? esc(who) : null, c.name ? esc(c.name) : null, c.phone ? `📞 ${esc(c.phone)}` : null, c.email ? `✉️ ${esc(c.email)}` : null].filter(Boolean);
    if (parts.length) add(2, `👤 ${parts.join(" · ")}`);
  }
  if (reasons.length) add(2, `❓ Ověřit: ${esc(truncate(reasons.map((r) => r.trim().replace(/\.$/, "")).join(" · "), 240))}`);
  if (ctx?.listedSince) add(3, `📅 Inzerováno od ${formatDate(ctx.listedSince)}${ctx.alsoOn.length ? " (včetně dřívějších kopií)" : ""}`);
  const also = ctx?.alsoOn.length ? ` · také ${[...new Set(ctx.alsoOn.map((a) => sourceLabel(a.source)))].map((s) => `<a href="${esc(ctx.alsoOn.find((a) => sourceLabel(a.source) === s)?.url ?? "")}">${esc(s)}</a>`).join(", ")}` : "";
  add(0, `🔗 ${esc(sourceLabel(l.source))}${also}${ai ? "" : " · bez AI hodnocení"}`);

  // Drop the least important lines until it fits.
  let kept = lines;
  for (let p = 6; p > 0 && kept.map((x) => x.text).join("\n").length > limit; p--) kept = kept.filter((x) => x.p < p);
  // If still too long, the caller sends it as a normal message (4096 characters) instead of a photo caption.
  return kept.map((x) => x.text).join("\n");
}

export function formatHealthChange(c: HealthChange): string {
  const label = sourceLabel(c.source);
  if (c.to === "ok") return `✅ <b>${esc(label)}</b> funguje znovu (${esc(c.detail)}).`;
  const what: Record<string, string> = {
    blocked: "blokuje přístup (ochrana proti botům / captcha)",
    rate_limited: "omezuje počet požadavků (HTTP 429)",
    schema_changed: "změnil formát dat – parser je potřeba upravit",
    http_error: "opakovaně vrací chybu",
    timeout: "opakovaně neodpovídá",
    network_error: "je nedostupný",
    empty: "vrací prázdné výsledky",
  };
  const lines = [`⚠️ <b>${esc(label)}</b> ${what[c.to] ?? c.to}`, `Detail: <code>${esc(truncate(c.detail, 300))}</code>`];
  if (c.lastOkAt) lines.push(`Naposledy OK: ${formatDateTime(c.lastOkAt)}`);
  if (c.backoffUntil) lines.push(`Další pokus: ${formatDateTime(c.backoffUntil)}`);
  return lines.join("\n");
}

export function mapsUrl(l: Listing): string | null {
  if (l.gps) return `https://www.google.com/maps/search/?api=1&query=${l.gps.lat},${l.gps.lng}`;
  if (l.address) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(l.address)}`;
  return null;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" });
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("cs-CZ", { timeZone: "Europe/Prague", dateStyle: "short", timeStyle: "short" });
}
