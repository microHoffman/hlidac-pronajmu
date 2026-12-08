/**
 * Fetch one page from a known portal through the polite client and save it, so the fix agent can look at
 * the current format. GET only, portal hosts only. Usage: npm run raw -- <url>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHttpClient } from "../http/client.ts";

const ALLOWED = [
  "sreality.cz", "bezrealitky.cz", "ulovdomov.cz", "idnes.cz", "realitymix.cz", "bazos.cz",
  "realingo.cz", "realitify.cz", "flatio.cz", "bravis.cz", "remax-czech.cz",
];
const url = process.argv[2];
let host = "";
try {
  host = new URL(url ?? "").hostname;
} catch {
  // handled below
}
if (!url || !ALLOWED.some((h) => host === h || host.endsWith(`.${h}`))) {
  console.error(`usage: npm run raw -- <url>   (hosts: ${ALLOWED.join(", ")})`);
  process.exit(1);
}
const body = await createHttpClient().text(url);
const dir = join(process.cwd(), "tmp", "raw");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${host}-${Date.now()}.${body.trimStart().startsWith("{") || body.trimStart().startsWith("[") ? "json" : body.trimStart().startsWith("<?xml") ? "xml" : "html"}`);
writeFileSync(file, body);
console.log(`${file} (${body.length} characters)`);
