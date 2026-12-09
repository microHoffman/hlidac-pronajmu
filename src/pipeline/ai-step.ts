import { POST_TYPE_LABELS, type AiResult } from "../ai/schema.ts";
import type { Listing } from "../domain/listing.ts";
import { nightConnectionProblem } from "./night-rule.ts";
import { feedbackSummary, judgeListing } from "../ai/judge.ts";
import { AiError, type AiErrorKind, type AiProvider } from "../ai/provider.ts";
import type { Profile } from "../config/profile.ts";
import type { Db } from "../db/db.ts";
import type { Geocoder } from "../geo/geocode.ts";
import type { Logger } from "../log.ts";
import { esc } from "../notify/format.ts";
import { compareWithAi, SAME_FLAT_MIN_CONFIDENCE } from "../ai/same-flat.ts";
import type { PendingNotification } from "../db/db.ts";
import { describeGroups, findCopies, groupsConflict } from "./dedupe.ts";
import { isMeaningfulDrop, queuePriceDrop } from "./price.ts";
import type { Notifier } from "../notify/notifier.ts";

export interface AiStepDeps {
  db: Db;
  provider: AiProvider;
  profile: Profile;
  log: Logger;
  notifier: Notifier;
  maxImages: number;
  /** Looks up listings without GPS from their address text (OpenStreetMap). */
  geocoder?: Geocoder;
}

const PAUSE_MIN: Partial<Record<AiErrorKind, number>> = { usage_limit: 30, auth: 30 };
const REPORT_AFTER = 3;

/**
 * Judge listings waiting for the AI. When the AI is unavailable (limit reached, login expired, errors)
 * the listing is released without AI so you still get the alert; the ops chat is told once.
 */
export async function processAiQueue(d: AiStepDeps, batch = 3): Promise<number> {
  const { db, log } = d;
  let done = 0;
  const feedback = db.recentFeedback(12).map((f) => ({ value: f.value, summary: feedbackSummary(f.listing, f.ai) }));
  for (const p of db.aiQueue(batch)) {
    const pausedUntil = db.getMeta("ai_paused_until");
    if (pausedUntil && new Date(pausedUntil) > new Date()) {
      db.saveAi(p.id, { status: "skipped" });
      continue;
    }
    // Last look for other copies (they may have arrived meanwhile from another portal): no second alert.
    if (await settleCopies(d, p)) continue;
    // No GPS: look up the address the source gives, so the AI sees travel times.
    if (d.geocoder && !p.listing.gps && !p.listing.geo) {
      const geo = await d.geocoder.locate({ street: p.listing.address, area: p.listing.district, town: p.listing.city }).catch(() => null);
      if (geo) {
        db.setGeo(p.id, geo);
        p.listing.geo = geo;
      }
    }
    const started = Date.now();
    try {
      const j = await judgeListing(d.provider, p.listing, d.profile, p.reasons, { maxImages: d.maxImages, feedback });
      const r = j.response;
      db.recordAiCall({ listingId: p.id, provider: d.provider.name, ms: r.ms, inputTokens: r.inputTokens, cachedInputTokens: r.cachedInputTokens, outputTokens: r.outputTokens, images: j.imagesSent, ok: true });
      // Still no location: look up what the AI read in the text (street, neighbourhood), for the alert.
      if (d.geocoder && j.result.verdict !== "no" && !p.listing.gps && !p.listing.geo) {
        const geo = await d.geocoder.locate(j.result.location).catch(() => null);
        if (geo) {
          db.setGeo(p.id, geo);
          p.listing.geo = geo;
        }
      }
      const { verdict: v, reasons } = finalVerdict(j.result, p.listing, d.profile);
      db.saveAi(p.id, {
        status: "done",
        result: j.result,
        verdict: v === "no" ? "rejected" : v === "match" ? "candidate" : "maybe",
        reasons,
        notifyStatus: v === "no" ? "skipped" : undefined,
      });
      log.info({ id: p.id, url: p.listing.url, verdict: v, score: j.result.fit_score, ms: r.ms, tokens: r.inputTokens + r.outputTokens }, "AI judged listing");
      done++;
      await recovered(d);
    } catch (err) {
      const kind: AiErrorKind = err instanceof AiError ? err.kind : "failed";
      const msg = (err as Error).message;
      db.recordAiCall({ listingId: p.id, provider: d.provider.name, ms: Date.now() - started, ok: false, error: msg.slice(0, 1000) });
      db.saveAi(p.id, { status: "failed" });
      log.warn({ id: p.id, kind, err: msg }, "AI failed; alert goes out without AI");
      await failed(d, kind, msg);
    }
  }
  return done;
}

/** At most this many uncertain copies are compared by the AI per listing. */
const AI_COMPARISONS = 2;

/**
 * Before judging a listing, match it again against everything stored: copies that arrived from other portals
 * while it waited, and plausible copies the rules can't decide, which the AI compares (answers are kept per pair).
 * The AI is asked only when the answer matters: the other copy was alerted or turned down.
 * Returns true when the listing turned out to be a copy and won't be alerted.
 */
export async function settleCopies(d: Pick<AiStepDeps, "db" | "provider" | "log">, p: PendingNotification): Promise<boolean> {
  const { db, log } = d;
  const { match, uncertain } = findCopies(db, p.listing, new Date(), { selfId: p.id });
  const groups = match ? [...match.groupIds] : [];
  let why = match?.why ?? "";
  for (const u of uncertain.slice(0, AI_COMPARISONS)) {
    const other = describeGroups(db, [u.stored.groupId], p.id, u.why);
    if (!other.alerted && !other.aiRejected) continue;
    let check = db.getDupeCheck(p.id, u.stored.id);
    if (!check) {
      const started = Date.now();
      try {
        const r = await compareWithAi(d.provider, p.listing, u.stored.listing);
        db.recordAiCall({ listingId: p.id, provider: `${d.provider.name}:same-flat`, ms: r.response.ms, inputTokens: r.response.inputTokens, cachedInputTokens: r.response.cachedInputTokens, outputTokens: r.response.outputTokens, images: r.images, ok: true });
        check = { same: r.result.same_flat, confidence: r.result.confidence, reason: r.result.reason_cs };
        db.saveDupeCheck(p.id, u.stored.id, check);
        log.info({ id: p.id, other: u.stored.id, ...check, hint: u.why }, "AI compared possible copies");
      } catch (err) {
        db.recordAiCall({ listingId: p.id, provider: `${d.provider.name}:same-flat`, ms: Date.now() - started, ok: false, error: (err as Error).message.slice(0, 1000) });
        log.warn({ id: p.id, other: u.stored.id, err: (err as Error).message }, "AI comparison failed");
        break;
      }
    }
    if (check.same && check.confidence >= SAME_FLAT_MIN_CONFIDENCE) {
      const mine = [p.groupId ?? p.id, ...groups].flatMap((g) => db.groupMembers(g));
      if (groupsConflict(db, mine, db.groupMembers(u.stored.groupId))) continue;
      groups.push(u.stored.groupId);
      why = `AI: ${check.reason ?? "stejný byt"}`;
    }
  }
  // Copies already in this listing's group count too: two portals can bring the same flat within seconds, both
  // get grouped while waiting, and findCopies skips the own group, so the second would otherwise be sent as well.
  const ownGroup = p.groupId ?? p.id;
  const grouped = db.groupMembers(ownGroup).some((m) => m.id !== p.id);
  if (!groups.length && !grouped) return false;
  if (!groups.length) why = "už dříve spárováno jako stejný byt";
  const groupId = groups.length ? db.mergeGroups([ownGroup, ...groups]) : ownGroup;
  const dup = describeGroups(db, [groupId], p.id, why);
  const rent = p.listing.rentCzk;
  let duplicate = false;
  if (dup.alerted) {
    duplicate = true;
    const alertedRents = dup.members.filter((m) => m.notifyStatus === "sent" && m.listing.rentCzk != null).map((m) => m.listing.rentCzk as number);
    const cheapest = alertedRents.length ? Math.min(...alertedRents) : null;
    if (cheapest != null && rent != null && isMeaningfulDrop(cheapest, rent)) queuePriceDrop(db, groupId, p.listing, cheapest, rent, `Stejný byt se objevil znovu (${p.listing.source}) s nižší cenou.`);
  } else if (dup.aiRejected) {
    duplicate = !(dup.aiRejectedRent != null && rent != null && isMeaningfulDrop(dup.aiRejectedRent, rent));
  }
  if (duplicate) db.saveAi(p.id, { status: "skipped", notifyStatus: "duplicate" });
  log.info({ id: p.id, group: groupId, why, duplicate }, "same flat as another listing");
  return duplicate;
}

/**
 * The verdict that counts: demand posts, rooms, sales and spam are never alerted whatever the AI says, nor
 * places without a night connection when the profile requires one.
 */
export function finalVerdict(result: AiResult, l: Listing, p: Profile): { verdict: AiResult["verdict"]; reasons: string[] } {
  if (result.post_type !== "rental_offer") {
    return { verdict: "no", reasons: result.verdict !== "no" ? [POST_TYPE_LABELS[result.post_type], ...result.verdict_reasons] : result.verdict_reasons };
  }
  // Amounts written in the listing alone are clearly over budget (estimates aside, which can be off).
  const limit = Math.round(p.maxTotalMonthlyCzk * (1 + p.aiPriceTolerance));
  // The AI sometimes leaves the stated total empty: the rent from the portal alone counts too.
  const stated = Math.max(result.monthly_costs.stated_total_czk ?? 0, l.rentCzk ?? 0) || null;
  if (result.verdict !== "no" && stated != null && stated > limit) {
    return { verdict: "no", reasons: [`Uvedené náklady ${stated.toLocaleString("cs-CZ")} Kč jsou nad limitem ${limit.toLocaleString("cs-CZ")} Kč`, ...result.verdict_reasons].slice(0, 3) };
  }
  const night = result.verdict !== "no" ? nightConnectionProblem(l, p) : null;
  if (night) return { verdict: "no", reasons: [night, ...result.verdict_reasons].slice(0, 3) };
  return { verdict: result.verdict, reasons: result.verdict === "match" ? [] : result.verdict_reasons };
}

async function failed(d: AiStepDeps, kind: AiErrorKind, msg: string): Promise<void> {
  const { db } = d;
  const count = Number(db.getMeta("ai_fail_count") ?? 0) + 1;
  db.setMeta("ai_fail_count", String(count));
  const pause = PAUSE_MIN[kind];
  if (pause) db.setMeta("ai_paused_until", new Date(Date.now() + pause * 60_000).toISOString());
  if (db.getMeta("ai_failing")) return;
  if (!pause && count < REPORT_AFTER) return;
  db.setMeta("ai_failing", kind);
  const what: Record<AiErrorKind, string> = {
    usage_limit: "došel limit předplatného (Codex). Zkusím to znovu za 30 min.",
    auth: "přihlášení do Codexu vypršelo nebo chybí. Přihlas se znovu (viz README → AI). Zkusím to znovu za 30 min.",
    timeout: "opakovaně neodpovídá včas.",
    bad_output: "opakovaně vrací neplatnou odpověď.",
    failed: "opakovaně selhává.",
  };
  await ops(d, `⚠️ <b>AI</b> ${what[kind]}\nNabídky mezitím chodí bez AI hodnocení.\nDetail: <code>${esc(msg.slice(0, 300))}</code>`);
}

async function recovered(d: AiStepDeps): Promise<void> {
  const { db } = d;
  db.setMeta("ai_fail_count", null);
  db.setMeta("ai_paused_until", null);
  if (db.getMeta("ai_failing")) {
    db.setMeta("ai_failing", null);
    await ops(d, "✅ <b>AI</b> funguje znovu.");
  }
}

async function ops(d: AiStepDeps, html: string): Promise<void> {
  await d.notifier.sendOps(html).catch((e) => d.log.error({ err: (e as Error).message }, "ops message failed"));
}
