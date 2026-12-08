/**
 * Re-match all stored listings of the last 60 days with the current duplicate rules (photos, text, details),
 * after fingerprinting the photos that have none yet. Uncertain pairs of alerts you were sent are compared by the
 * AI (answers kept). Copies of one flat end up in one group; of several alerts sent for one flat, the one with
 * the richest details stays "sent" and the others become "duplicate", so the dashboard lists each flat once.
 *
 * Usage: npm run regroup -- [--apply] [--ai-limit 60]   (without --apply: report only, but fingerprints and AI
 * answers are still saved, so the real run doesn't repeat them)
 */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codexProvider } from "../ai/codex.ts";
import { compareWithAi, SAME_FLAT_MIN_CONFIDENCE } from "../ai/same-flat.ts";
import { loadEnv } from "../config/env.ts";
import { Db, type StoredListing } from "../db/db.ts";
import { log } from "../log.ts";
import { compareFlats, groupsConflict } from "../pipeline/dedupe.ts";
import { hashBacklog } from "../pipeline/photo-backfill.ts";

const { values } = parseArgs({ options: { apply: { type: "boolean" }, "ai-limit": { type: "string" }, "no-ai": { type: "boolean" } } });
const env = loadEnv();
log.level = "warn";
const db = new Db(join(env.DATA_DIR, "rentals.db"));
const apply = !!values.apply;
const aiLimit = values["no-ai"] || env.AI_PROVIDER !== "codex" ? 0 : Number(values["ai-limit"] ?? 60);
const provider = codexProvider({
  bin: env.CODEX_BIN,
  codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
  model: env.AI_MODEL,
  effort: env.AI_EFFORT,
  timeoutMs: env.AI_TIMEOUT_SEC * 1000,
});

// 1. Photo fingerprints.
let hashed = 0;
for (;;) {
  const n = await hashBacklog(db, 40, new Date(), 4);
  hashed += n;
  if (n) process.stdout.write(`\rphoto fingerprints: ${hashed} listings`);
  if (n < 40) break;
}
if (hashed) console.log();

// 2. Compare every pair of listings with a compatible layout.
const since = new Date(Date.now() - 60 * 86_400_000).toISOString();
const all = db.dupeCandidates(null, since);
const hashes = db.photoHashes(all.map((s) => s.id));
const byId = new Map(all.map((s) => [s.id, s]));
const parent = new Map<number, number>();
const find = (x: number): number => {
  let r = x;
  while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
  parent.set(x, r);
  return r;
};
const members = new Map<number, StoredListing[]>();
/** Join two components unless some pair across them clearly contradicts or the AI said they differ. */
const union = (a: number, b: number): boolean => {
  const ra = find(a);
  const rb = find(b);
  if (ra === rb) return true;
  if (groupsConflict(db, members.get(ra)!, members.get(rb)!)) return false;
  const [root, child] = ra < rb ? [ra, rb] : [rb, ra];
  parent.set(child, root);
  members.get(root)!.push(...members.get(child)!);
  members.delete(child);
  return true;
};
for (const s of all) {
  parent.set(s.id, s.id);
  members.set(s.id, [s]);
}
// Existing groups stay together.
for (const s of all) if (byId.has(s.groupId)) union(s.id, s.groupId);

const why = new Map<string, string>();
const uncertain: Array<{ a: StoredListing; b: StoredListing; why: string; score: number }> = [];
const links: Array<{ a: StoredListing; b: StoredListing; why: string; score: number }> = [];
for (let i = 0; i < all.length; i++) {
  for (let j = i + 1; j < all.length; j++) {
    const a = all[i]!;
    const b = all[j]!;
    if (a.listing.disposition && b.listing.disposition && a.listing.disposition !== b.listing.disposition) continue;
    if (a.listing.source === b.listing.source && a.listing.sourceId === b.listing.sourceId) continue;
    const r = compareFlats(a.listing, b.listing, hashes.get(a.id) ?? [], hashes.get(b.id) ?? []);
    if (r.same === "yes") links.push({ a, b, why: r.why, score: r.score });
    else if (r.same === "maybe") uncertain.push({ a, b, why: r.why, score: r.score });
  }
}

// Strongest evidence first, so a weak link can't chain two clearly different flats together.
let refused = 0;
for (const l of links.sort((x, y) => y.score - x.score)) {
  if (union(l.a.id, l.b.id)) why.set(`${l.a.id}-${l.b.id}`, l.why);
  else refused++;
}

// 3. The AI compares uncertain pairs where both were sent to you (those are what the dashboard shows twice).
const sent = (s: StoredListing) => s.notifyStatus === "sent";
const asks = uncertain.filter((u) => sent(u.a) && sent(u.b) && find(u.a.id) !== find(u.b.id)).sort((x, y) => y.score - x.score);
let asked = 0;
for (const u of asks) {
  if (find(u.a.id) === find(u.b.id)) continue;
  let check = db.getDupeCheck(u.a.id, u.b.id);
  if (!check) {
    if (asked >= aiLimit) continue;
    asked++;
    try {
      const r = await compareWithAi(provider, u.a.listing, u.b.listing);
      db.recordAiCall({ listingId: u.a.id, provider: `${provider.name}:same-flat`, ms: r.response.ms, inputTokens: r.response.inputTokens, cachedInputTokens: r.response.cachedInputTokens, outputTokens: r.response.outputTokens, images: r.images, ok: true });
      check = { same: r.result.same_flat, confidence: r.result.confidence, reason: r.result.reason_cs };
      db.saveDupeCheck(u.a.id, u.b.id, check);
    } catch (err) {
      console.log(`  ! AI #${u.a.id}/#${u.b.id}: ${(err as Error).message.slice(0, 160)}`);
      continue;
    }
    console.log(`  AI #${u.a.id} vs #${u.b.id} (${u.why}): ${check.same ? "same" : "different"} ${check.confidence} – ${check.reason}`);
  }
  const aiSame = check.same && check.confidence >= SAME_FLAT_MIN_CONFIDENCE;
  if (aiSame && !union(u.a.id, u.b.id)) console.log(`  AI says #${u.a.id} = #${u.b.id}, not merged: it would join clearly different flats`);
  else if (aiSame) {
    why.set(`${Math.min(u.a.id, u.b.id)}-${Math.max(u.a.id, u.b.id)}`, `AI: ${check.reason}`);
  }
}
const skippedAsks = asks.filter((u) => !db.getDupeCheck(u.a.id, u.b.id)).length;

// 4. Groups, and which alert of each flat stays "sent".
const components = new Map<number, StoredListing[]>();
for (const s of all) (components.get(find(s.id)) ?? components.set(find(s.id), []).get(find(s.id))!).push(s);
const PREFERENCE = ["bezrealitky", "sreality", "ulovdomov", "idnes", "bravis", "remax", "flatio", "realitymix", "realingo", "realitify", "bazos", "facebook", "email"];
/** The copy to keep showing: exact location, photos and a detailed portal first; an AI rating helps a little. */
const richness = (s: StoredListing) => {
  const i = PREFERENCE.indexOf(s.listing.source);
  return (s.listing.gps ? 300 : 0) + (s.listing.address ? 50 : 0) + Math.min(s.listing.images.length, 10) * 10 + (PREFERENCE.length - (i < 0 ? PREFERENCE.length : i)) * 20 + (s.aiStatus === "done" ? 100 : 0);
};

let regrouped = 0;
let demoted = 0;
const report: string[] = [];
for (const members of components.values()) {
  const groupId = Math.min(...members.map((m) => m.id));
  const moved = members.filter((m) => m.groupId !== groupId);
  const sentMembers = members.filter(sent);
  const keep = sentMembers.length > 1 ? [...sentMembers].sort((a, b) => richness(b) - richness(a) || a.id - b.id)[0]! : null;
  const demote = keep ? sentMembers.filter((m) => m !== keep) : [];
  if (!moved.length && !demote.length) continue;
  regrouped += moved.length;
  demoted += demote.length;
  if (demote.length) {
    const reasons = [...why.entries()].filter(([k]) => k.split("-").some((id) => members.some((m) => m.id === Number(id)))).map(([, v]) => v);
    report.push(`  #${keep!.id} ${keep!.listing.source} keeps; duplicate: ${demote.map((m) => `#${m.id} ${m.listing.source}`).join(", ")}  [${[...new Set(reasons)].join("; ")}]`);
  }
  if (apply) {
    db.sql.exec("BEGIN");
    try {
      for (const m of moved) db.sql.prepare("UPDATE listings SET group_id = ? WHERE id = ?").run(groupId, m.id);
      for (const m of demote) db.sql.prepare("UPDATE listings SET notify_status = 'duplicate' WHERE id = ?").run(m.id);
      // The kept copy shows the AI's rating of the flat even if the AI read another copy.
      const rated = demote.find((m) => m.aiStatus === "done");
      if (keep && keep.aiStatus !== "done" && rated) {
        db.sql
          .prepare("UPDATE listings SET ai_status = 'done', ai_json = (SELECT ai_json FROM listings WHERE id = ?), verdict_reasons_json = (SELECT verdict_reasons_json FROM listings WHERE id = ?) WHERE id = ?")
          .run(rated.id, rated.id, keep.id);
      }
      // Your own markers move to the kept copy.
      for (const m of demote) {
        db.sql
          .prepare(
            `UPDATE listings SET feedback_teach = CASE WHEN feedback IS NULL THEN (SELECT feedback_teach FROM listings WHERE id = ?) ELSE feedback_teach END,
               feedback = COALESCE(feedback, (SELECT feedback FROM listings WHERE id = ?)), contacted_at = COALESCE(contacted_at, (SELECT contacted_at FROM listings WHERE id = ?)),
               viewing_at = COALESCE(viewing_at, (SELECT viewing_at FROM listings WHERE id = ?)), viewing_note = COALESCE(viewing_note, (SELECT viewing_note FROM listings WHERE id = ?)) WHERE id = ?`,
          )
          .run(m.id, m.id, m.id, m.id, m.id, keep!.id);
      }
      db.sql.exec("COMMIT");
    } catch (e) {
      db.sql.exec("ROLLBACK");
      throw e;
    }
  }
}

console.log(`\nAlerts sent more than once for the same flat (${demoted} to hide):\n${report.join("\n") || "  none"}`);
console.log(`\n${all.length} listings, ${components.size} flats; ${regrouped} listings ${apply ? "moved" : "would move"} to another group, ${demoted} sent alerts ${apply ? "marked" : "would be marked"} duplicate.`);
console.log(`Links refused because they would join clearly different flats: ${refused}.`);
console.log(`Uncertain pairs: ${uncertain.length}, of them sent/sent: ${asks.length}; AI asked now: ${asked}${skippedAsks ? `, left unasked (limit): ${skippedAsks}` : ""}.`);
if (!apply) console.log("Report only. Run with --apply to save the groups.");
db.close();
