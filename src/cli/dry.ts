/**
 * One live fetch of a source, printed to the console. No database writes, no alerts.
 * Usage: npm run dry -- <source> [--details N]
 */
import { parseArgs } from "node:util";
import { loadEnv } from "../config/env.ts";
import { loadProfile } from "../config/profile.ts";
import { createHttpClient } from "../http/client.ts";
import { log } from "../log.ts";
import { formatListing } from "../notify/format.ts";
import { prefilter } from "../pipeline/prefilter.ts";
import { buildSources, sourceById } from "../sources/index.ts";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { details: { type: "string", default: "2" } } });
const id = positionals[0];
const env = loadEnv();
const profile = loadProfile(env.PROFILE_PATH);
const sources = buildSources(env, profile);
const source = id ? sourceById(id, sources) : undefined;
if (!source) {
  console.error(`usage: npm run dry -- <${sources.map((s) => s.id).join("|")}> [--details N]`);
  process.exit(1);
}
const ctx = { http: createHttpClient(), profile, log };
const latest = await source.fetchLatest(ctx);
console.log(`${source.label}: ${latest.length} listings`);
let details = Number(values.details);
for (const l of latest) {
  let listing = l;
  let v = prefilter(listing, profile);
  if (v.verdict !== "rejected" && details > 0 && source.fetchDetail) {
    details--;
    listing = await source.fetchDetail(l, ctx);
    v = prefilter(listing, profile);
  }
  if (v.verdict === "rejected") {
    console.log(`  ✗ ${l.title} — ${v.reasons.join(", ")}  ${l.url}`);
  } else {
    console.log(`\n${formatListing(listing, v.verdict, v.reasons, profile.area.center).replace(/<[^>]+>/g, "")}\n  ${listing.url}\n`);
  }
}
