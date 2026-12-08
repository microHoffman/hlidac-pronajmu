import type { z } from "zod";
import type { Profile } from "../config/profile.ts";
import type { Listing, GeoPoint } from "../domain/listing.ts";
import { SourceError, type HttpClient } from "../http/client.ts";
import type { Logger } from "../log.ts";

/** Small persistent key-value store for sources that need to remember something between runs. */
export interface SourceState {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

/** The profile's search settings for one portal; the source is only built when they are set. */
export function portalConfig<K extends keyof Profile["portals"]>(ctx: { profile: Profile }, id: K): NonNullable<Profile["portals"][K]> {
  const cfg = ctx.profile.portals[id];
  if (cfg == null || cfg === false) throw new Error(`portals.${id} is not set in the profile`);
  return cfg as NonNullable<Profile["portals"][K]>;
}

export interface SourceContext {
  http: HttpClient;
  profile: Profile;
  log: Logger;
  state?: SourceState;
  /** Whether a listing of a source is already stored (lets the e-mail source skip known listings). */
  known?: (source: string, sourceId: string) => boolean;
}

/** Polling interval range in minutes; a random value in the range is used each time. */
export interface Schedule {
  day: [number, number];
  night: [number, number];
}

export interface Source {
  id: string;
  label: string;
  schedule: Schedule;
  /** Newest listings with whatever the list endpoint provides. */
  fetchLatest(ctx: SourceContext): Promise<Listing[]>;
  /** An empty result is normal here (e.g. only posts since the last run); don't treat it as a failure. */
  quietOk?: boolean;
  /** Complete one listing with detail data (contact, fees, description...). */
  fetchDetail?(listing: Listing, ctx: SourceContext): Promise<Listing>;
}

/** Validate a response; a mismatch means the source changed its format. */
export function parseOrThrow<S extends z.ZodType>(schema: S, data: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issues = r.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new SourceError("schema_changed", `${what} did not match the expected format: ${issues}`, {
      sample: JSON.stringify(data).slice(0, 5000),
    });
  }
  return r.data;
}

/** Bounding box around a point, roughly `km` in each direction. */
export function bboxAround(c: GeoPoint, km: number): { north: number; south: number; east: number; west: number } {
  const dLat = km / 111.32;
  const dLng = km / (111.32 * Math.cos((c.lat * Math.PI) / 180));
  return { north: c.lat + dLat, south: c.lat - dLat, east: c.lng + dLng, west: c.lng - dLng };
}

export function absoluteUrl(u: string): string {
  return u.startsWith("//") ? `https:${u}` : u;
}
