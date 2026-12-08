/**
 * One-time survey of the Facebook groups: fetch every post of the last N days, judge each one with the AI and
 * report per group how many were real flat offers that fit you, so you can keep only the useful groups.
 * Nothing is stored in the database and nothing is sent. Raw posts are kept in data/fb-survey/ so the
 * analysis can be re-run without paying Apify again (--from <file>).
 *
 * Usage: npm run fb-survey -- [--days 2] [--max-usd 3] [--from data/fb-survey/<file>.json]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codexProvider } from "../ai/codex.ts";
import { judgeListing } from "../ai/judge.ts";
import type { AiResult } from "../ai/schema.ts";
import { loadEnv } from "../config/env.ts";
import { loadProfile } from "../config/profile.ts";
import { Db } from "../db/db.ts";
import type { Listing } from "../domain/listing.ts";
import { setStops } from "../geo/stops.ts";
import { loadCachedTimetables, setTransit } from "../geo/timetables.ts";
import { listingKey } from "../mail/links.ts";
import { finalVerdict } from "../pipeline/ai-step.ts";
import { findDuplicate } from "../pipeline/dedupe.ts";
import { prefilter } from "../pipeline/prefilter.ts";
import { groupUrl, mapPost } from "../sources/facebook.ts";

const API = "https://api.apify.com/v2";
const ACTOR = "apify~facebook-groups-scraper";

const { values } = parseArgs({ options: { days: { type: "string" }, "max-usd": { type: "string" }, from: { type: "string" }, concurrency: { type: "string" } } });
const env = loadEnv();
const profile = loadProfile(env.PROFILE_PATH);
const days = Number(values.days ?? 2);
const maxUsd = Number(values["max-usd"] ?? 3);
const outDir = join(env.DATA_DIR, "fb-survey");
mkdirSync(outDir, { recursive: true });

type RawPost = Record<string, unknown> & { inputUrl?: string; facebookUrl?: string; groupTitle?: string; error?: string; errorDescription?: string };

async function fetchPosts(): Promise<RawPost[]> {
  const token = env.APIFY_TOKEN;
  if (!token) throw new Error("APIFY_TOKEN is not set");
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const input = { startUrls: profile.facebook.groups.map((g) => ({ url: groupUrl(g) })), resultsLimit: 150, viewOption: "CHRONOLOGICAL", onlyPostsNewerThan: since };
  console.log(`Fetching posts since ${since} from ${profile.facebook.groups.length} groups (at most $${maxUsd})…`);
  const start = await fetch(`${API}/acts/${ACTOR}/runs?maxTotalChargeUsd=${maxUsd}&timeout=1800`, { method: "POST", headers: auth, body: JSON.stringify(input) });
  if (!start.ok) throw new Error(`Apify start failed: HTTP ${start.status} ${(await start.text()).slice(0, 300)}`);
  const run = ((await start.json()) as { data: { id: string; defaultDatasetId: string } }).data;
  for (;;) {
    await new Promise((r) => setTimeout(r, 15_000));
    const s = ((await (await fetch(`${API}/actor-runs/${run.id}`, { headers: auth })).json()) as { data: { status: string; usageTotalUsd?: number } }).data;
    process.stdout.write(`  run ${s.status} ($${(s.usageTotalUsd ?? 0).toFixed(2)})\n`);
    if (["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(s.status)) break;
  }
  const items = (await (await fetch(`${API}/datasets/${run.defaultDatasetId}/items?clean=true`, { headers: auth })).json()) as RawPost[];
  return items;
}

const raw: RawPost[] = values.from ? (JSON.parse(readFileSync(resolve(values.from), "utf8")) as RawPost[]) : await fetchPosts();
if (!values.from) {
  const file = join(outDir, `${new Date().toISOString().slice(0, 16).replace(/:/g, "")}-${days}d.json`);
  writeFileSync(file, JSON.stringify(raw));
  console.log(`Saved ${raw.length} items to ${file}`);
}

const groupOf = (p: RawPost) => {
  const u = String(p.inputUrl ?? p.facebookUrl ?? "");
  return u.match(/groups\/([^/?#]+)/)?.[1] ?? "?";
};
const errors = raw.filter((p) => p.error);
for (const e of errors) console.log(`  ${groupOf(e)}: ${e.errorDescription ?? e.error}`);
const posts = raw.filter((p) => !p.error).map((p) => ({ group: groupOf(p), title: String(p.groupTitle ?? ""), listing: mapPost(p as never) })).filter((x): x is { group: string; title: string; listing: Listing } => !!x.listing);
const seen = new Set<string>();
const unique = posts.filter((x) => (seen.has(x.listing.sourceId) ? false : (seen.add(x.listing.sourceId), true)));
console.log(`${unique.length} posts to judge\n`);

const db = new Db(join(env.DATA_DIR, "rentals.db"));
const tt = loadCachedTimetables(env.DATA_DIR);
setStops(tt.stops);
setTransit(tt.transit);
const provider = codexProvider({
  bin: env.CODEX_BIN,
  codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
  model: env.AI_MODEL,
  effort: env.AI_EFFORT,
  timeoutMs: env.AI_TIMEOUT_SEC * 1000,
});

interface Row {
  group: string;
  title: string;
  url: string;
  postType: AiResult["post_type"] | "prefilter" | "error";
  verdict: "match" | "maybe" | "no" | null;
  copy: string | null;
  summary: string;
  reasons: string[];
}

/** A copy of a listing the bot already has from a portal: a portal link in the text, or the same flat. */
function copyOf(l: Listing): string | null {
  for (const m of (l.description ?? "").matchAll(/https?:\/\/[^\s)]+/g)) {
    const k = listingKey(m[0]);
    if (k && (db.getListing(k.source, k.sourceId) || db.getListing("email", `${k.source}:${k.sourceId}`))) return k.source;
  }
  const dup = findDuplicate(db, l);
  return dup ? (dup.members.find((x) => x.listing.source !== "facebook")?.listing.source ?? null) : null;
}

const rows: Row[] = [];
let next = 0;
async function worker(): Promise<void> {
  while (next < unique.length) {
    const { group, title, listing } = unique[next++]!;
    const base = { group, title, url: listing.url, copy: copyOf(listing) };
    const pf = prefilter(listing, profile);
    if (pf.verdict === "rejected") {
      rows.push({ ...base, postType: "prefilter", verdict: "no", summary: listing.title, reasons: pf.reasons });
      continue;
    }
    try {
      const j = await judgeListing(provider, listing, profile, pf.reasons, { maxImages: env.AI_MAX_IMAGES });
      const f = finalVerdict(j.result, listing, profile);
      rows.push({ ...base, postType: j.result.post_type, verdict: f.verdict, summary: j.result.headline_cs || listing.title, reasons: f.reasons });
    } catch (err) {
      rows.push({ ...base, postType: "error", verdict: null, summary: listing.title, reasons: [(err as Error).message.slice(0, 120)] });
    }
    process.stdout.write(`  ${rows.length}/${unique.length}\r`);
  }
}
await Promise.all(Array.from({ length: Number(values.concurrency ?? 2) }, worker));
console.log("");

const byGroup = new Map<string, Row[]>();
for (const r of rows) (byGroup.get(r.group) ?? byGroup.set(r.group, []).get(r.group)!).push(r);
const stats = [...byGroup.entries()]
  .map(([group, rs]) => {
    const offers = rs.filter((r) => r.postType === "rental_offer");
    const fits = offers.filter((r) => r.verdict === "match" || r.verdict === "maybe");
    return {
      group,
      title: rs.find((r) => r.title)?.title ?? "",
      posts: rs.length,
      offers: offers.length,
      seeking: rs.filter((r) => r.postType === "seeking").length,
      rooms: rs.filter((r) => r.postType === "room_or_shared").length,
      fits: fits.length,
      fitsUnique: fits.filter((r) => !r.copy).length,
      examples: fits.map((r) => `${r.verdict} ${r.copy ? `(kopie ${r.copy}) ` : ""}${r.summary} ${r.url}`),
    };
  })
  .sort((a, b) => b.fitsUnique - a.fitsUnique || b.fits - a.fits || b.offers - a.offers);

console.log(`Skupina | příspěvky | nabídky bytů | poptávky | pokoje | sedí ti | z toho jen na FB`);
for (const s of stats) console.log(`${s.group} (${s.title.slice(0, 40)}) | ${s.posts} | ${s.offers} | ${s.seeking} | ${s.rooms} | ${s.fits} | ${s.fitsUnique}`);
for (const s of stats) if (s.examples.length) console.log(`\n${s.group}:\n  ${s.examples.join("\n  ")}`);
const reportFile = join(outDir, `report-${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`);
writeFileSync(reportFile, JSON.stringify({ days, errors: errors.map((e) => ({ group: groupOf(e), error: e.errorDescription ?? e.error })), stats, rows }, null, 1));
console.log(`\nReport: ${reportFile}`);
db.close();
