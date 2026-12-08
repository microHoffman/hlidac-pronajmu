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
