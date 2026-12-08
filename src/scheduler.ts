import type { Db } from "./db/db.ts";
import { isBackingOff, type HealthChange } from "./health/health.ts";
import type { Logger } from "./log.ts";
import { formatHealthChange } from "./notify/format.ts";
import type { Notifier } from "./notify/notifier.ts";
import { runSource } from "./pipeline/ingest.ts";
import type { Schedule, Source, SourceContext } from "./sources/types.ts";

export function pragueHour(d = new Date()): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Prague", hour: "numeric", hourCycle: "h23" }).format(d));
}

export function isNight(d = new Date()): boolean {
  const h = pragueHour(d);
  return h >= 22 || h < 6;
}

/** Next delay in ms: random within the day/night range, plus ±10 % jitter. */
export function nextDelayMs(s: Schedule, d = new Date(), rand = Math.random): number {
  const [min, max] = isNight(d) ? s.night : s.day;
  const minutes = min + rand() * (max - min);
  const jitter = 1 + (rand() * 0.2 - 0.1);
  return Math.round(minutes * jitter * 60_000);
}

/**
 * First run after a (re)start: keep the source's normal rhythm instead of running everything again,
 * i.e. wait until the shortest interval since its last run has passed; spread over a minute to avoid bursts.
 */
export function firstDelayMs(s: Schedule, lastRunIso: string | null, now = new Date(), rand = Math.random): number {
  const spread = Math.round(rand() * 60_000);
  if (!lastRunIso) return spread;
  const [min] = isNight(now) ? s.night : s.day;
  const due = new Date(lastRunIso).getTime() + min * 60_000;
  return Math.max(spread, due - now.getTime() + spread);
}

export interface SchedulerDeps {
  sources: Source[];
  ctx: SourceContext;
  db: Db;
  notifier: Notifier;
  log: Logger;
  onRunFinished?: () => Promise<void>;
  ai?: boolean;
  /** Called when a source's health changes, with the failing response sample (opens fix incidents). */
  onHealthChange?: (change: HealthChange, sample: string | null) => Promise<void>;
}

export class Scheduler {
  private stopped = false;
  private timers = new Set<NodeJS.Timeout>();
  private readonly deps: SchedulerDeps;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(now = new Date()): void {
    for (const s of this.deps.sources) this.schedule(s, firstDelayMs(s.schedule, this.deps.db.lastRunAt(s.id), now));
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private schedule(source: Source, delayMs: number): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      void this.tick(source);
    }, delayMs);
    this.timers.add(t);
  }

  private async tick(source: Source): Promise<void> {
    const { db, log, notifier } = this.deps;
    try {
      if (db.getMeta("paused")) return this.schedule(source, 60_000);
      const until = isBackingOff(db, source.id);
      if (until) return this.schedule(source, until.getTime() - Date.now() + 1000);
      const { change, result } = await runSource(source, this.deps.ctx, db, { ai: this.deps.ai });
      if (change) {
        await notifier.sendOps(formatHealthChange(change)).catch((e) => log.error({ err: (e as Error).message }, "ops message failed"));
        await this.deps.onHealthChange?.(change, result.sample ?? null).catch((e) => log.error({ err: (e as Error).message }, "health hook failed"));
      }
      await this.deps.onRunFinished?.();
    } catch (err) {
      log.error({ source: source.id, err: (err as Error).message }, "scheduler tick failed");
    }
    this.schedule(source, nextDelayMs(source.schedule));
  }
}
