/**
 * One-time pass over the listings stored silently on each source's first run (they were online before the
 * bot started, so the AI never judged them). For each flat, one copy: fetch the full detail (politely, one
 * request every few seconds), drop it if it's gone or the pre-filter now rejects it, otherwise let the AI
 * judge it. The results are saved like any other AI verdict; nothing is alerted one by one. At the end one
 * summary of the flats that fit goes to Telegram (through the bot's outbox).
 *
 * Resumable: listings already handled are skipped on the next run.
 * Usage: npm run backlog -- [--limit 50] [--concurrency 2] [--dry]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codexProvider } from "../ai/codex.ts";
import { feedbackSummary, judgeListing } from "../ai/judge.ts";
import type { AiResult } from "../ai/schema.ts";
import { loadEnv } from "../config/env.ts";
import { loadProfile } from "../config/profile.ts";
import { Db, type StoredListing } from "../db/db.ts";
import type { Listing } from "../domain/listing.ts";
import { setStops } from "../geo/stops.ts";
import { loadCachedTimetables, setTransit } from "../geo/timetables.ts";
import { createHttpClient, SourceError } from "../http/client.ts";
import { log } from "../log.ts";
import { esc } from "../notify/format.ts";
import { finalVerdict } from "../pipeline/ai-step.ts";
import { prefilter } from "../pipeline/prefilter.ts";
import { buildSources } from "../sources/index.ts";

const { values } = parseArgs({ options: { limit: { type: "string" }, concurrency: { type: "string" }, dry: { type: "boolean" } } });
const env = loadEnv();
log.level = "warn";
const profile = loadProfile(env.PROFILE_PATH);
const db = new Db(join(env.DATA_DIR, "rentals.db"));
const tt = loadCachedTimetables(env.DATA_DIR);
setStops(tt.stops);
setTransit(tt.transit);
const sources = new Map(buildSources({ ...env, APIFY_TOKEN: undefined }, profile).map((s) => [s.id, s]));
const ctx = { http: createHttpClient(), profile, log };
const provider = codexProvider({
  bin: env.CODEX_BIN,
  codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
  model: env.AI_MODEL,
  effort: env.AI_EFFORT,
  timeoutMs: env.AI_TIMEOUT_SEC * 1000,
});
const dry = !!values.dry;

/** Which copy of a flat to judge: the sources with the richest details first. */
const PREFERENCE = ["bezrealitky", "sreality", "ulovdomov", "idnes", "bravis", "remax", "flatio", "realitymix", "bazos", "realingo", "realitify", "email"];
const rank = (s: StoredListing) => {
  const i = PREFERENCE.indexOf(s.listing.source);
  return i < 0 ? PREFERENCE.length : i;
};

const groups = new Map<number, StoredListing[]>();
for (const s of db.unjudgedSeeded()) (groups.get(s.groupId) ?? groups.set(s.groupId, []).get(s.groupId)!).push(s);
// A flat already judged or alerted through another copy is done.
const todo = [...groups.values()]
  .filter((members) => !db.groupMembers(members[0]!.groupId).some((m) => m.aiStatus === "done" || m.notifyStatus === "sent"))
  .map((members) => members.sort((a, b) => rank(a) - rank(b)))
  .slice(0, Number(values.limit ?? 10_000));
console.log(`${todo.length} flats to check (${[...groups.values()].flat().length} stored copies)${dry ? " — dry run, nothing saved or sent" : ""}\n`);

// Detail requests: one at a time across all sources, 3–6 s apart, like a person clicking through.
let detailChain: Promise<unknown> = Promise.resolve();
const blockedSources = new Set<string>();
function fetchDetail(s: StoredListing): Promise<Listing | "gone" | null> {
  const source = sources.get(s.listing.source);
  if (!source?.fetchDetail || blockedSources.has(source.id)) return Promise.resolve(null);
  const run = detailChain.then(async () => {
    await new Promise((r) => setTimeout(r, 3000 + Math.random() * 3000));
    try {
      return await source.fetchDetail!(s.listing, ctx);
    } catch (err) {
      if (err instanceof SourceError && (err.status === 404 || err.status === 410)) return "gone" as const;
      if (err instanceof SourceError && (err.outcome === "blocked" || err.outcome === "rate_limited")) blockedSources.add(source.id);
      console.log(`  ! detail ${s.listing.source} #${s.id}: ${(err as Error).message.slice(0, 120)}`);
      return null;
    }
  });
  detailChain = run.catch(() => undefined);
  return run;
}

interface Fit {
  id: number;
  url: string;
  verdict: "match" | "maybe";
  score: number;
  headline: string;
  total: number | null;
  reasons: string[];
}
const fits: Fit[] = [];
const tally = { gone: 0, prefilter: 0, no: 0, fits: 0, errors: 0 };
const feedback = db.recentFeedback(12).map((f) => ({ value: f.value, summary: feedbackSummary(f.listing, f.ai) }));
const now = () => new Date().toISOString();

async function handle(members: StoredListing[]): Promise<void> {
  const main = members[0]!;
  let listing = main.listing;
  const fresh = await fetchDetail(main);
  if (fresh === "gone") {
    tally.gone++;
    if (!dry) for (const m of members) db.markChecked(m.id, now(), m.id === main.id);
    return;
  }
  if (fresh) listing = fresh;
  const pf = prefilter(listing, profile);
  if (fresh && !dry) db.saveDetail(main.id, listing, pf, now());
  if (pf.verdict === "rejected") {
    tally.prefilter++;
    console.log(`  – #${main.id} pre-filter: ${pf.reasons.join(", ")}  ${listing.title.slice(0, 60)}`);
    return;
  }
  let result: AiResult;
  try {
    const j = await judgeListing(provider, listing, profile, pf.reasons, { maxImages: env.AI_MAX_IMAGES, feedback });
    result = j.result;
    if (!dry) db.recordAiCall({ listingId: main.id, provider: provider.name, ms: j.response.ms, inputTokens: j.response.inputTokens, cachedInputTokens: j.response.cachedInputTokens, outputTokens: j.response.outputTokens, images: j.imagesSent, ok: true });
  } catch (err) {
    tally.errors++;
    console.log(`  ! AI #${main.id}: ${(err as Error).message.slice(0, 160)}`);
    return;
  }
  const { verdict: v, reasons } = finalVerdict(result, listing, profile);
  if (!dry) {
    for (const m of members) db.saveAi(m.id, { status: "done", result, verdict: v === "no" ? "rejected" : v === "match" ? "candidate" : "maybe", reasons });
  }
  if (v === "no") {
    tally.no++;
    console.log(`  ✗ #${main.id} no: ${reasons.join(" · ").slice(0, 140)}`);
    return;
  }
  tally.fits++;
  fits.push({ id: main.id, url: listing.url, verdict: v, score: result.fit_score, headline: result.headline_cs || listing.title, total: result.monthly_costs.total_czk, reasons });
  console.log(`  ✓ #${main.id} ${v} ${result.fit_score}  ${result.headline_cs || listing.title}`);
}

let next = 0;
let done = 0;
async function worker(): Promise<void> {
  while (next < todo.length) {
    const members = todo[next++]!;
    await handle(members);
    done++;
    if (done % 10 === 0) console.log(`— ${done}/${todo.length}`);
  }
}
await Promise.all(Array.from({ length: Number(values.concurrency ?? 2) }, worker));

fits.sort((a, b) => (a.verdict === b.verdict ? b.score - a.score : a.verdict === "match" ? -1 : 1));
console.log(`\nDone: ${tally.fits} fit, ${tally.no} AI no, ${tally.prefilter} pre-filter no, ${tally.gone} gone, ${tally.errors} AI errors`);
if (blockedSources.size) console.log(`Details not fetched (blocked/rate limited): ${[...blockedSources].join(", ")}`);
mkdirSync(join(env.DATA_DIR, "backlog"), { recursive: true });
const reportFile = join(env.DATA_DIR, "backlog", `report-${now().slice(0, 16).replace(/:/g, "")}.json`);
writeFileSync(reportFile, JSON.stringify({ tally, fits }, null, 1));
console.log(`Report: ${reportFile}`);

// One summary in Telegram, split into messages under Telegram's 4096-character limit.
const fmt = (n: number) => n.toLocaleString("cs-CZ").replace(/\u00a0/g, " ");
const lines = fits.map(
  (f) =>
    `${f.verdict === "match" ? "✅" : "🤔"} <a href="${esc(f.url)}">${esc(f.headline)}</a>${f.total ? ` · ~${fmt(f.total)} Kč` : ""} · ${f.score}/100 · <a href="${esc(`${env.PUBLIC_URL}/l/${f.id}`)}">detail</a>` +
    (f.reasons.length ? `\n    <i>${esc(f.reasons.join(" · ").slice(0, 160))}</i>` : ""),
);
const head =
  `📋 <b>Starší nabídky</b>: byly online už při spuštění bota (7. 12.), takže jsi o nich nedostal upozornění. AI je teď prošla: ` +
  `<b>${tally.fits} sedí</b> (${fits.filter((f) => f.verdict === "match").length}× ✅, ${fits.filter((f) => f.verdict === "maybe").length}× 🤔), ` +
  `${tally.no + tally.prefilter} nesedí, ${tally.gone} už nejsou online.`;
const messages: string[] = [head];
for (const line of lines) {
  const last = messages[messages.length - 1]!;
  if (last.length + line.length + 2 > 3800) messages.push(line);
  else messages[messages.length - 1] = `${last}\n\n${line}`;
}
if (!dry) for (const html of messages) db.enqueue({ listingId: null, kind: "backlog", html });
console.log(`${dry ? "Would send" : "Queued"} ${messages.length} Telegram message(s).`);
db.close();
