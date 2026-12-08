import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { DISPOSITIONS } from "../domain/disposition.ts";
import type { TransitWindows } from "../geo/transit.ts";

const clock = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "time as HH:MM");
const czkRange = z.tuple([z.number().nonnegative(), z.number().nonnegative()]).refine(([a, b]) => a <= b, "range: [min, max]");
const minutes = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);

const ProfileSchema = z.object({
  name: z.string().default("default"),
  requirements: z.string().default(""),
  dispositions: z.array(z.enum(DISPOSITIONS)).min(1),
  minAreaM2: z.number().nonnegative().default(0),
  /** How many people will live there: charges per person and energy estimates are counted for this many. */
  occupants: z.number().int().min(1).max(10).default(1),
  /**
   * What the AI adds when a listing leaves a monthly cost out, as [min, max] CZK a month for the household.
   * Left out: electricity and heating scale with `occupants`, and service charges are estimated for the city.
   */
  costEstimates: z
    .object({
      /** Electricity alone, when the tenant pays it separately ("elektřina se přepisuje na nájemníka"). */
      electricityCzk: czkRange.optional(),
      /** All energy when heating or hot water is paid separately too (gas, electric heating, "+ inkaso" without details). */
      energyWithHeatingCzk: czkRange.optional(),
      /** Service charges (water, building services) when the listing states no charges at all. */
      serviceChargesCzk: czkRange.optional(),
    })
    .default({}),
  maxTotalMonthlyCzk: z.number().positive(),
  priceTolerance: z.number().min(0).max(1).default(0.15),
  /** The AI rejects listings whose total (with energy estimates) is more than this fraction above the limit. */
  aiPriceTolerance: z.number().min(0).max(1).default(0.1),
  /**
   * Getting home from the centre at night matters: listings where nothing runs from the centre for more than
   * nightMaxGapMin minutes in the night window (area.night; on both a weekday and a Friday night) are not alerted.
   */
  nightConnectionRequired: z.boolean().default(false),
  nightMaxGapMin: z.number().positive().default(150),
  areaToleranceM2: z.number().min(0).default(3),
  area: z.object({
    /** The city you search in, as portals and addresses write it ("Brno", "Praha", "Ostrava"). */
    city: z.string().min(1),
    /** The place travel times are measured to, for the AI and messages ("náměstí Svobody"). */
    centreName: z.string().min(1),
    center: z.object({ lat: z.number(), lng: z.number() }),
    maxDistanceKm: z.number().positive(),
    maxTransitMinutes: z.number().positive().default(45),
    /**
     * Open GTFS timetables of the local public transport, for travel times to the centre, nearest stops and
     * night connections. Leave out to go without them.
     */
    transitGtfsUrl: z.string().url().optional(),
    /** Travel time to the centre is for arriving in this window on a weekday ("HH:MM", "HH:MM"). */
    morningArrival: z.tuple([clock, clock]).default(["07:30", "08:30"]).refine(([a, b]) => minutes(a) < minutes(b), "morningArrival: start before end"),
    /** Night connections home from the centre are checked in this window: evening start, morning end. */
    night: z
      .tuple([clock, clock])
      .default(["22:00", "05:00"])
      .refine(([a, b]) => minutes(a) >= 18 * 60 && minutes(b) <= 10 * 60, "night: start in the evening (18:00 or later), end in the morning (10:00 or earlier)"),
  }),
  /**
   * Where each portal searches. A portal that needs a place and isn't listed here is skipped. Bezrealitky,
   * UlovDomov and Realingo search around area.center within area.maxDistanceKm and need nothing here.
   */
  portals: z
    .object({
      /** Sreality district ids (okres): 72 = Brno-město, 73 = Brno-venkov, 5001…5010 = Praha 1–10. */
      sreality: z.object({ districtIds: z.array(z.number().int()).min(1) }).optional(),
      /** Paths after reality.idnes.cz/s/pronajem/byty/, e.g. "brno-mesto". */
      idnes: z.object({ paths: z.array(z.string()).min(1) }).optional(),
      /** Paths after realitymix.cz/reality/byty/pronajem/, e.g. "jihomoravsky/brno-mesto". */
      realitymix: z.object({ paths: z.array(z.string()).min(1) }).optional(),
      /** Paths after remax-czech.cz/reality/byty/pronajem/, e.g. "jihomoravsky-kraj/brno". */
      remax: z.object({ paths: z.array(z.string()).min(1) }).optional(),
      /** Bazoš: listings within radiusKm of a postcode. */
      bazos: z.object({ postcode: z.string().regex(/^\d{3}\s?\d{2}$/), radiusKm: z.number().int().positive().default(25) }).optional(),
      /** Flatio city page: flatio.cz/s/<city>. */
      flatio: z.object({ city: z.string() }).optional(),
      /** Realitify text match on the listing's locality. */
      realitify: z.object({ locality: z.string() }).optional(),
      /** Bravis, a Brno agency: only useful when searching in Brno. */
      bravis: z.boolean().optional(),
    })
    .default({}),
  softPreferences: z.array(z.string()).default([]),
  /** Who writes to landlords. Name/phone are added to drafts in code and never sent to the AI. */
  sender: z
    .object({
      name: z.string().optional(),
      phone: z.string().optional(),
      email: z.string().optional(),
      /** Grammatical gender for the Czech drafts ("rád bych" vs "ráda bych"). */
      gender: z.enum(["male", "female"]).optional(),
    })
    .default({}),
  /** Public Facebook groups read through Apify (needs APIFY_TOKEN). Full URLs or group ids/slugs. */
  facebook: z
    .object({
      groups: z.array(z.string()).default([]),
    })
    .default({ groups: [] }),
});

export type Profile = z.infer<typeof ProfileSchema>;

/** The profile's time windows in minutes since midnight (night end on the next day, i.e. + 1440). */
export function transitWindows(p: Profile): TransitWindows {
  const [a, b] = p.area.morningArrival;
  const [n1, n2] = p.area.night;
  return { arriveFrom: minutes(a), arriveTo: minutes(b), nightFrom: minutes(n1), nightTo: minutes(n2) + 1440 };
}

export function parseProfile(yamlText: string): Profile {
  return ProfileSchema.parse(parse(yamlText));
}

export function loadProfile(path: string): Profile {
  return parseProfile(readFileSync(path, "utf8"));
}
