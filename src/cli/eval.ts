/**
 * Re-judge your labelled listings (dashboard → Hodnocení AI) with the current prompt and model, and compare.
 * No database writes, nothing sent. Uses the bot's Codex login.
 * Usage: npm run eval -- [--model gpt-6-luna] [--effort medium] [--limit 30]
 */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codexProvider } from "../ai/codex.ts";
import { outcome, summarize } from "../ai/eval.ts";
import { judgeListing } from "../ai/judge.ts";
import { finalVerdict } from "../pipeline/ai-step.ts";
import { loadEnv } from "../config/env.ts";
import { loadProfile } from "../config/profile.ts";
import { Db } from "../db/db.ts";
import { setStops } from "../geo/stops.ts";
import { loadCachedTimetables, setTransit } from "../geo/timetables.ts";

const { values } = parseArgs({ options: { model: { type: "string" }, effort: { type: "string" }, limit: { type: "string" }, verbose: { type: "boolean" } } });
const env = loadEnv();
const profile = loadProfile(env.PROFILE_PATH);
const db = new Db(join(env.DATA_DIR, "rentals.db"));
const tt = loadCachedTimetables(env.DATA_DIR);
setStops(tt.stops);
setTransit(tt.transit);
const items = db.labelled().slice(0, Number(values.limit ?? 1000));
if (!items.length) {
  console.error("No labelled listings yet: label some on the dashboard (Hodnocení AI) first.");
  process.exit(1);
}
const provider = codexProvider({
  bin: env.CODEX_BIN,
  codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
  model: values.model ?? env.AI_MODEL,
  effort: (values.effort ?? env.AI_EFFORT) as typeof env.AI_EFFORT,
  timeoutMs: env.AI_TIMEOUT_SEC * 1000,
});
console.log(`Re-judging ${items.length} labelled listings with ${provider.name} (${values.model ?? env.AI_MODEL}, ${values.effort ?? env.AI_EFFORT})…\n`);

const results: Array<{ label: (typeof items)[number]["label"]; verdict: string | null }> = [];
let ms = 0;
let tokens = 0;
for (const it of items) {
  const p = db.getPending(it.id);
  if (!p) continue;
  try {
    const j = await judgeListing(provider, p.listing, profile, [], { maxImages: env.AI_MAX_IMAGES });
    const { verdict: v, reasons } = finalVerdict(j.result, p.listing, profile);
    results.push({ label: it.label, verdict: v });
    ms += j.response.ms;
    tokens += j.response.inputTokens + j.response.outputTokens;
    const o = outcome(it.label, v);
    const was = it.aiVerdict && it.aiVerdict !== v ? ` (dříve ${it.aiVerdict})` : "";
    console.log(`${o === "ok" ? "✓" : o === "missed" ? "✗ ZAHOZENO" : "✗ ŠUM"}  #${it.id} ty: ${it.label}, AI: ${v} ${j.result.fit_score}${was}  ${it.title.slice(0, 60)}`);
    if (o !== "ok" || values.verbose) console.log(`     ${reasons.join(" · ")} · celkem ${j.result.monthly_costs.total_czk ?? "?"} Kč (${j.result.monthly_costs.fees_breakdown_cs ?? ""})${it.note ? `\n     tvoje poznámka: ${it.note}` : ""}`);
  } catch (err) {
    console.log(`!  #${it.id} AI error: ${(err as Error).message.slice(0, 200)}`);
  }
}
const now = summarize(results);
const before = summarize(items.map((i) => ({ label: i.label, verdict: i.aiVerdict })));
const line = (s: typeof now) => `${s.ok}/${s.total} shoda · zahozené chtěné ${s.missed} · šum ${s.noise} · chtěné jako "match" ${s.goodAsMatch}/${s.good}`;
console.log(`\nTeď:    ${line(now)}\nDříve:  ${line(before)}\nØ ${(ms / Math.max(1, results.length) / 1000).toFixed(1)} s a ${Math.round(tokens / Math.max(1, results.length) / 1000)}k tokenů na nabídku`);
db.close();
