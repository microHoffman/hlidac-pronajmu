import { zipSync, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { buildStops, csvLine, linesText, nearestStops, walkMinutes } from "../src/geo/stops.ts";

// A tiny GTFS feed in the IDS JMK format (quoted names with commas, extended route types).
const feed = zipSync({
  "stops.txt": strToU8(
    '﻿stop_id,stop_name,stop_lat,stop_lon,zone_id,location_type,parent_station,wheelchair_boarding,platform_code\n' +
      '"A1","Konečného náměstí",49.2040,16.5960,"100",0,,1,\n' +
      '"A2","Konečného náměstí",49.2042,16.5962,"100",0,,1,\n' +
      '"B1","Sušilova",49.2052,16.6010,"100",0,,1,\n' +
      '"C1","Kuřim, žel. st.",49.2985,16.5315,"215",0,,1,\n' +
      '"N1","Unused",49.2000,16.6000,"100",1,,1,\n',
  ),
  "routes.txt": strToU8('route_id,agency_id,route_short_name,route_long_name,route_type\nT4,1,4,"Obřany - Bystrc, Ečerova",0\nT32,1,32,"Mifkova - Komenského náměstí",800\nS3,2,S3,"Tišnov - Brno",2\nB67,1,67,x,3\n'),
  "trips.txt": strToU8("route_id,service_id,trip_id\nT4,1,1\nT32,1,2\nS3,1,3\nB67,1,4\n"),
  "stop_times.txt": strToU8("trip_id,arrival_time,departure_time,stop_id,stop_sequence\n1,8:00:00,8:00:00,A1,1\n4,8:00:00,8:00:00,A2,1\n2,8:00:00,8:00:00,B1,1\n3,8:00:00,8:00:00,C1,1\n"),
});

describe("public transport stops", () => {
  const stops = buildStops(feed);

  it("merges platforms and collects lines per mode", () => {
    expect(stops.find((s) => s.name === "Konečného náměstí")).toMatchObject({ lines: { tram: ["4"], bus: ["67"] } });
    expect(stops.find((s) => s.name === "Sušilova")?.lines).toEqual({ trolejbus: ["32"] });
    expect(stops.find((s) => s.name === "Kuřim, žel. st.")?.lines).toEqual({ vlak: ["S3"] });
    expect(stops.some((s) => s.name === "Unused")).toBe(false);
  });

  it("finds the nearest stop and the nearest tram/train stop", () => {
    const near = nearestStops(stops, { lat: 49.2053, lng: 16.6009 });
    expect(near.map((s) => s.name)).toEqual(["Sušilova", "Konečného náměstí"]);
    expect(near[0]!.walkMin).toBe(1);
    expect(linesText(near[1]!.lines)).toBe("tram 4 · bus 67");
    expect(nearestStops(stops, { lat: 50.1, lng: 14.4 })).toEqual([]);
  });

  it("parses quoted CSV and estimates walking", () => {
    expect(csvLine('"a,b",c,"d ""e"""')).toEqual(["a,b", "c", 'd "e"']);
    expect(walkMinutes(400)).toBe(7);
  });
});
