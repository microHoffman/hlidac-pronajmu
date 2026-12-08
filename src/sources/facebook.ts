import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError } from "../http/client.ts";
import { parseOrThrow, type Source, type SourceContext } from "./types.ts";

const API = "https://api.apify.com/v2";
const ACTOR = "apify~facebook-groups-scraper";
/** Free-plan prices: $0.005 per post + $0.002 per post with the date filter; $0.001 per run. */
const PER_POST_USD = 0.0072;
const PER_RUN_USD = 0.001;
/** Each run may spend up to this many hours' share of what is left, so a run reads every new post. */
const ALLOWANCE_H = 24;

export interface FacebookOptions {
  token: string;
  groups: string[];
  /** Max Apify spend per billing month (USD); the free plan includes $5. */
  monthlyBudgetUsd: number;
}

const Limits = z.object({
  data: z.object({
    monthlyUsageCycle: z.object({ startAt: z.string(), endAt: z.string() }).partial().optional(),
    current: z.object({ monthlyUsageUsd: z.number() }),
  }),
});

const Post = z.object({
  id: z.string().optional(),
  legacyId: z.string().nullish(),
  url: z.string().nullish(),
  facebookUrl: z.string().nullish(),
  time: z.string().nullish(),
  text: z.string().nullish(),
  title: z.string().nullish(),
  price: z.string().nullish(),
  location: z.string().nullish(),
  groupTitle: z.string().nullish(),
  user: z.object({ name: z.string().nullish() }).nullish(),
  attachments: z.array(z.object({ photo_image: z.object({ uri: z.string() }).nullish(), thumbnail: z.string().nullish() }).passthrough()).nullish(),
  error: z.string().nullish(),
  errorDescription: z.string().nullish(),
  inputUrl: z.string().nullish(),
});
type Post = z.infer<typeof Post>;

export function groupUrl(g: string): string {
  return g.startsWith("http") ? g : `https://www.facebook.com/groups/${g}/`;
}

/**
 * Cap for one run: a day's share of what is left of the monthly budget. Runs ask only for posts newer than the
 * previous run, so they normally spend far less; the cap only matters on a burst of posts.
 */
export function runBudget(budgetUsd: number, usedUsd: number, cycleEnd: Date | null, now: Date, groups: number): { usd: number; perGroup: number } | null {
  const remaining = budgetUsd - usedUsd;
  if (remaining < 0.02) return null;
  const hoursLeft = cycleEnd ? Math.max(ALLOWANCE_H, (cycleEnd.getTime() - now.getTime()) / 3_600_000) : 30 * 24;
  const usd = Math.max(remaining / (hoursLeft / ALLOWANCE_H), 0.01);
  const posts = Math.floor((usd - PER_RUN_USD) / PER_POST_USD);
  return { usd: Math.min(usd, remaining), perGroup: Math.max(1, Math.min(20, Math.floor(posts / Math.max(1, groups)))) };
}

export function mapPost(p: Post): Listing | null {
  const text = (p.text ?? "").trim();
  const images = (p.attachments ?? []).map((a) => a.photo_image?.uri ?? a.thumbnail ?? null).filter((u): u is string => !!u);
  if (!text && !images.length) return null;
  const postId = p.legacyId ?? p.url?.match(/(?:permalink|posts)\/(\d+)/)?.[1] ?? p.id;
  if (!postId) return null;
  const groupId = (p.facebookUrl ?? p.url ?? "").match(/groups\/([^/?#]+)/)?.[1];
  const l = emptyListing("facebook", postId);
  l.url = groupId ? `https://www.facebook.com/groups/${groupId}/posts/${postId}/` : (p.url ?? "").split("?")[0] ?? "";
  const firstLine = text.split("\n").find((s) => s.trim())?.trim() ?? p.title ?? "Příspěvek";
  l.title = firstLine.length > 100 ? `${firstLine.slice(0, 99)}…` : firstLine;
  l.description = [p.groupTitle ? `[Skupina: ${p.groupTitle}]` : null, text].filter(Boolean).join("\n");
  const d = normalizeDisposition(text.slice(0, 400));
  l.disposition = d && d !== "other" ? d : null;
  // Not the end of a bigger number ("1000 m2", "1 000 m2" is a plot of land).
  const area = text.match(/(?<![\d.,]|\d\s)(\d{2,3})\s?(?:m2|m²|metrů)/i);
  l.areaM2 = area ? Number(area[1]) : null;
  // Marketplace-style price ("CZK15,000"); tiny values are placeholders.
  const price = Number((p.price ?? "").replace(/[^\d]/g, ""));
  l.rentCzk = price >= 3000 && price <= 200_000 ? price : null;
  l.address = p.location ?? null;
  l.city = p.location?.split(",")[0]?.trim() ?? null;
  l.images = [...new Set(images)];
  l.postedAt = p.time ?? null;
  l.contact = p.user?.name ? { name: p.user.name, kind: null } : null;
  l.raw = { id: p.id, url: p.url, group: p.groupTitle };
  return l;
}

/**
 * Public Facebook groups via the Apify actor. Each run asks only for posts newer than the previous run and
 * keeps the month's spend under the budget (it reports "rate limited" until the next cycle when it runs out).
 */
export function facebookSource(o: FacebookOptions): Source {
  return {
    id: "facebook",
    label: "Facebook",
    quietOk: true,
    schedule: { day: [160, 200], night: [340, 400] },
    async fetchLatest(ctx: SourceContext) {
      const auth = { Authorization: `Bearer ${o.token}` };
      const limits = parseOrThrow(Limits, await ctx.http.json(`${API}/users/me/limits`, { headers: auth }), "Apify limits");
      const now = new Date();
      const cycleEnd = limits.data.monthlyUsageCycle?.endAt ? new Date(limits.data.monthlyUsageCycle.endAt) : null;
      const budget = runBudget(o.monthlyBudgetUsd, limits.data.current.monthlyUsageUsd, cycleEnd, now, o.groups.length);
      if (!budget) {
        const retry = cycleEnd ? Math.max(3600, Math.round((cycleEnd.getTime() - now.getTime()) / 1000)) : 24 * 3600;
        throw new SourceError("rate_limited", `Apify budget used up (${limits.data.current.monthlyUsageUsd.toFixed(2)} of ${o.monthlyBudgetUsd} USD this month)`, { retryAfterSec: retry });
      }
      const lastKey = "facebook:since";
      const since = ctx.state?.get(lastKey) ?? new Date(now.getTime() - 12 * 3_600_000).toISOString();
      const input = { startUrls: o.groups.map((g) => ({ url: groupUrl(g) })), resultsLimit: budget.perGroup, viewOption: "CHRONOLOGICAL", onlyPostsNewerThan: since };
      const url = `${API}/acts/${ACTOR}/run-sync-get-dataset-items?maxTotalChargeUsd=${budget.usd.toFixed(4)}&timeout=280`;
      const data = await ctx.http.json<unknown>(url, { method: "POST", headers: auth, json: input, timeoutMs: 300_000 });
      const posts = parseOrThrow(z.array(Post), data, "Apify Facebook posts");
      const failed = posts.filter((p) => p.error);
      if (failed.length) ctx.log.info({ groups: failed.map((p) => p.inputUrl), err: failed[0]?.errorDescription }, "facebook: groups without posts (private or empty)");
      // Next run continues from now (minus a little overlap for posts indexed late).
      ctx.state?.set(lastKey, new Date(now.getTime() - 10 * 60_000).toISOString());
      ctx.log.info({ posts: posts.length - failed.length, perGroup: budget.perGroup, maxUsd: budget.usd.toFixed(3), since }, "facebook run");
      return posts.filter((p) => !p.error).map(mapPost).filter((l): l is Listing => l !== null);
    },
  };
}
