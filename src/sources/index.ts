import type { Env } from "../config/env.ts";
import type { Profile } from "../config/profile.ts";
import { bazos } from "./bazos.ts";
import { bravis } from "./bravis.ts";
import { bezrealitky } from "./bezrealitky.ts";
import { emailSource, type EmailSourceOptions } from "./email.ts";
import { facebookSource } from "./facebook.ts";
import { flatio } from "./flatio.ts";
import { idnes } from "./idnes.ts";
import { realingo } from "./realingo.ts";
import { realitify } from "./realitify.ts";
import { realitymix } from "./realitymix.ts";
import { remax } from "./remax.ts";
import { sreality } from "./sreality.ts";
import type { Source } from "./types.ts";
import { ulovdomov } from "./ulovdomov.ts";

/** Sources that need no configuration. */
export const ALL_SOURCES: Source[] = [sreality, bezrealitky, ulovdomov, idnes, realitymix, bazos, realingo, realitify, flatio, bravis, remax];

/** All sources for this setup: the built-in ones plus Facebook when an Apify token and groups are configured. */
export function buildSources(
  env: Pick<Env, "APIFY_TOKEN" | "FACEBOOK_MONTHLY_BUDGET_USD" | "DISABLED_SOURCES" | "GMAIL_USER" | "GMAIL_APP_PASSWORD">,
  profile: Profile,
  hooks: Pick<EmailSourceOptions, "onOtherMail"> = {},
): Source[] {
  const list = [...ALL_SOURCES];
  if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD) list.push(emailSource({ user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD, ...hooks }));
  if (env.APIFY_TOKEN && profile.facebook.groups.length) {
    list.push(facebookSource({ token: env.APIFY_TOKEN, groups: profile.facebook.groups, monthlyBudgetUsd: env.FACEBOOK_MONTHLY_BUDGET_USD }));
  }
  const disabled = new Set(env.DISABLED_SOURCES);
  return list.filter((s) => !disabled.has(s.id) && searchesHere(s.id, profile));
}

/** Portals that search a fixed place run only when the profile says where (portals.<id>). */
export function searchesHere(id: string, profile: Profile): boolean {
  if (!(id in PORTAL_KEYS)) return true;
  const cfg = profile.portals[id as keyof Profile["portals"]];
  return cfg != null && cfg !== false;
}
const PORTAL_KEYS: Record<keyof Profile["portals"], true> = { sreality: true, idnes: true, realitymix: true, remax: true, bazos: true, flatio: true, realitify: true, bravis: true };

export function sourceById(id: string, sources: Source[] = ALL_SOURCES): Source | undefined {
  return sources.find((s) => s.id === id);
}
