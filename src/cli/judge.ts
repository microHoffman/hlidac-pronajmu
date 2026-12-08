/**
 * Judge one stored listing with the AI and print the alert. No database writes, nothing sent.
 * Usage: npm run judge -- [listing id]   (default: the newest alerted listing)
 */
import { join, resolve } from "node:path";
import { codexProvider } from "../ai/codex.ts";
import { judgeListing } from "../ai/judge.ts";
import { loadEnv } from "../config/env.ts";
import { loadProfile } from "../config/profile.ts";
import { Db } from "../db/db.ts";
import { formatListing } from "../notify/format.ts";

const env = loadEnv();
const profile = loadProfile(env.PROFILE_PATH);
const db = new Db(join(env.DATA_DIR, "rentals.db"));
const arg = process.argv[2];
const id = arg ? Number(arg) : (db.sql.prepare("SELECT id FROM listings WHERE notify_status = 'sent' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined)?.id;
const p = id ? db.getPending(id) : undefined;
if (!p) {
  console.error("listing not found");
  process.exit(1);
}
const provider = codexProvider({
  bin: env.CODEX_BIN,
  codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
  model: env.AI_MODEL,
  effort: env.AI_EFFORT,
  timeoutMs: env.AI_TIMEOUT_SEC * 1000,
});
console.log(`Judging #${p.id} ${p.listing.url} with ${provider.name}…`);
const j = await judgeListing(provider, p.listing, profile, p.reasons, { maxImages: env.AI_MAX_IMAGES });
const r = j.response;
console.log(`${(r.ms / 1000).toFixed(1)} s · ${j.imagesSent} photos · tokens in ${r.inputTokens} (cached ${r.cachedInputTokens}) out ${r.outputTokens}\n`);
const v = j.result.verdict;
console.log(formatListing(p.listing, v === "no" ? "rejected" : v === "match" ? "candidate" : "maybe", v === "match" ? [] : j.result.verdict_reasons, profile.area.center, j.result).replace(/<[^>]+>/g, ""));
console.log(`\nVerdict: ${v} – ${j.result.verdict_reasons.join("; ")}\nPhotos: ${j.result.photo_notes_cs ?? "-"}\n\nDraft:\n${j.result.message_draft_cs}`);
db.close();
