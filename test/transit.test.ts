import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildTransit, DEFAULT_WINDOWS, nightText, pareto, summarizeNight, transitFor } from "../src/geo/transit.ts";
import { transitWindows } from "../src/config/profile.ts";
import { finalVerdict } from "../src/pipeline/ai-step.ts";
import { nightConnectionProblem } from "../src/pipeline/night-rule.ts";
import { aiResult, testProfile } from "./helpers.ts";

const centre = { lat: 49.1951, lng: 16.6084 };
const t = (h: number, m: number) => `${h}:${String(m).padStart(2, "0")}:00`;

// Centre C; suburb A (~3 km) with a tram by day and a night bus every hour; village B with its last bus at 22:45.
function feed(): Uint8Array {
  const stopTimes: string[] = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type"];
  let trip = 0;
  const add = (route: string, a: string, b: string, dep: number, ride: number) => {
    trip++;
    trips.push(`${route},ALL,${trip}`);
    const h = Math.floor(dep / 60);
    const m = dep % 60;
    const e = dep + ride;
    stopTimes.push(`${trip},${t(h, m)},${t(h, m)},${a},1,0,0`, `${trip},${t(Math.floor(e / 60), e % 60)},${t(Math.floor(e / 60), e % 60)},${b},2,0,0`);
  };
  const trips: string[] = ["route_id,service_id,trip_id"];
  for (let d = 7 * 60; d <= 8 * 60 + 30; d += 10) add("T1", "A", "C", d, 15); // morning trams A → C
  for (let d = 21 * 60 + 30; d <= 29 * 60; d += 60) add("N9", "C", "A", d, 20); // night bus C → A all night
  for (const d of [6 * 60 + 50, 7 * 60 + 20]) add("B5", "B", "C", d, 40); // morning buses B → C
  for (const d of [21 * 60 + 45, 22 * 60 + 45, 29 * 60 + 15]) add("B5", "C", "B", d, 40); // last 22:45, first 05:15
  return zipSync({
    "stops.txt": strToU8(`stop_id,stop_name,stop_lat,stop_lon,location_type\nC,Centrum,${centre.lat},${centre.lng},0\nA,Sídliště,49.2200,16.6300,0\nB,Vesnice,49.3000,16.7000,0\n`),
    "routes.txt": strToU8("route_id,route_short_name,route_long_name,route_type\nT1,1,,0\nN9,N99,,3\nB5,305,,3\n"),
    "trips.txt": strToU8(trips.join("\n")),
    "stop_times.txt": strToU8(stopTimes.join("\n")),
    "calendar.txt": strToU8("service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nALL,1,1,1,1,1,1,1,20260101,20271231\n"),
    "calendar_dates.txt": strToU8("service_id,date,exception_type\n"),
  });
}

describe("travel times from timetables", () => {
  const table = buildTransit(feed(), centre, new Date("2026-12-08T10:00:00Z"));

  it("finds the morning trip to the centre and the night picture", () => {
    const a = transitFor(table, { lat: 49.2201, lng: 16.6301 })!;
    expect(a).toMatchObject({ stop: "Sídliště", walkMin: 1, lines: ["1"] });
    expect(a.toCentreMin).toBe(16);
    expect(a.night.weekday).toMatchObject({ allNight: true, lines: ["N99"] });
    expect(nightText(a.night)).toBe("jezdí celou noc (N99), z centra zhruba každých 60 min, cesta ~21 min");

    const b = transitFor(table, { lat: 49.3001, lng: 16.7001 })!;
    expect(b.night.weekday).toMatchObject({ allNight: false, lastDep: "22:45", nextDep: "05:15" });
    expect(nightText(b.night)).toBe("poslední spoj z centra 22:45, další 05:15");
  });

  it("returns nothing far from any stop", () => {
    expect(transitFor(table, { lat: 50.08, lng: 14.42 })).toBeNull();
  });

  it("uses the profile's time windows", () => {
    const w = transitWindows({ ...testProfile(), area: { ...testProfile().area, morningArrival: ["07:30", "08:30"], night: ["23:00", "04:00"] } });
    expect(w).toEqual({ arriveFrom: 450, arriveTo: 510, nightFrom: 1380, nightTo: 1680 });
    expect(transitWindows(testProfile())).toEqual(DEFAULT_WINDOWS);
    const late = buildTransit(feed(), centre, new Date("2026-12-08T10:00:00Z"), w);
    expect(late.windows).toEqual(w);
    // The village's last bus (22:45) is before this window and the first (05:15) after it: nothing at all.
    expect(nightText(transitFor(late, { lat: 49.3001, lng: 16.7001 })!.night)).toBe("po 23:00 z centra nic nejede");
  });
});

describe("night summaries", () => {
  it("keeps only trips worth taking", () => {
    expect(pareto([[1380, 1500, "x"], [1390, 1420, "y"], [1400, 1430, "z"]])).toEqual([[1390, 1420, "y"], [1400, 1430, "z"]]);
  });

  it("reports when nothing runs at night", () => {
    expect(summarizeNight([])).toMatchObject({ allNight: false, rideMin: null });
    expect(nightText({ weekday: summarizeNight([]), weekend: summarizeNight([]) })).toBe("po 22:00 z centra nic nejede");
  });
});

describe("night connection requirement", () => {
  const table = buildTransit(feed(), centre, new Date("2026-12-08T10:00:00Z"));
  const profile = { ...testProfile(), nightConnectionRequired: true };
  const suburb = { gps: { lat: 49.2201, lng: 16.6301 } };
  const village = { gps: { lat: 49.3001, lng: 16.7001 } };

  it("flags places with nothing from the centre at night", () => {
    expect(nightConnectionProblem(suburb, profile, table)).toBeNull();
    expect(nightConnectionProblem(village, profile, table)).toBe("V noci z centra nic nejede (i v pá: poslední 22:45, další až 05:15)");
    expect(nightConnectionProblem(village, { ...profile, nightConnectionRequired: false }, table)).toBeNull();
    // only the neighbourhood known: too rough to reject on
    expect(nightConnectionProblem({ gps: null, geo: { ...village.gps, precision: "area", label: "Vesnice" } }, profile, table)).toBeNull();
  });

  it("never lets demand posts through and keeps match reasons empty", () => {
    const l = { ...village, gps: null, geo: null } as never;
    expect(finalVerdict(aiResult({ post_type: "seeking", verdict: "maybe", verdict_reasons: ["x"] }), l, profile)).toEqual({ verdict: "no", reasons: ["Poptávka (někdo byt hledá)", "x"] });
    expect(finalVerdict(aiResult({ verdict: "match" }), l, profile)).toEqual({ verdict: "match", reasons: [] });
    // stated amounts alone over the limit (25 000 + 10 %) → no; estimates alone don't reject
    const costs = (stated: number | null, total: number) => aiResult({ verdict: "maybe", verdict_reasons: ["y"], monthly_costs: { rent_czk: 23900, fees_czk: null, fees_breakdown_cs: null, total_czk: total, stated_total_czk: stated, fees_estimated: true } });
    expect(finalVerdict(costs(29200, 30200), l, profile)).toEqual({ verdict: "no", reasons: ["Uvedené náklady 29\u00a0200 Kč jsou nad limitem 27\u00a0500 Kč", "y"] });
    expect(finalVerdict(costs(25990, 27690), l, profile).verdict).toBe("maybe");
    expect(finalVerdict(costs(null, 30900), { gps: null, geo: null, rentCzk: 27900 } as never, profile).verdict).toBe("no");
  });
});
