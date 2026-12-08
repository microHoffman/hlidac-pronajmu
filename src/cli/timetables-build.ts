/** Builds stops.json and transit.json from a GTFS zip. Run by refreshTimetables in its own process. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildStops } from "../geo/stops.ts";
import { writeJson } from "../geo/timetables.ts";
import { buildTransit, DEFAULT_WINDOWS, type TransitWindows } from "../geo/transit.ts";

const [zipPath, outDir, lat, lng, windowsJson] = process.argv.slice(2);
if (!zipPath || !outDir || !lat || !lng) {
  console.error("usage: timetables-build <gtfs.zip> <out dir> <centre lat> <centre lng> [windows JSON]");
  process.exit(2);
}
const zip = new Uint8Array(readFileSync(zipPath));
const stops = buildStops(zip);
if (stops.length < 500) throw new Error(`only ${stops.length} stops`);
writeJson(join(outDir, "stops.json"), stops);
const windows: TransitWindows = windowsJson ? (JSON.parse(windowsJson) as TransitWindows) : DEFAULT_WINDOWS;
const transit = buildTransit(zip, { lat: Number(lat), lng: Number(lng) }, new Date(), windows);
writeJson(join(outDir, "transit.json"), transit);
