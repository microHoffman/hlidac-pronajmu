import { join, resolve } from "node:path";
import { codexProvider } from "./ai/codex.ts";
import { loadEnv } from "./config/env.ts";
import { loadProfile, transitWindows } from "./config/profile.ts";
import { Db } from "./db/db.ts";
import { createHttpClient } from "./http/client.ts";
import { log } from "./log.ts";
import { flushNotifications } from "./notify/flush.ts";
import { maybeOpenIncident } from "./health/incidents.ts";
import { setStops } from "./geo/stops.ts";
import { refreshTimetables, setTransit } from "./geo/timetables.ts";
import { processAiQueue } from "./pipeline/ai-step.ts";
import { recheckAlerted } from "./pipeline/recheck.ts";
import { hashBacklog } from "./pipeline/photo-backfill.ts";
import type { Notifier } from "./notify/notifier.ts";
import { consoleNotifier, createTelegram, dailySummaryText } from "./notify/telegram.ts";
import { Scheduler } from "./scheduler.ts";
import { backfillGeo, createGeocoder } from "./geo/geocode.ts";
import { buildSources } from "./sources/index.ts";
import { mailMessage } from "./mail/forward.ts";
import { startWeb } from "./web/server.ts";

const env = loadEnv();
log.level = env.LOG_LEVEL;
const profile = loadProfile(env.PROFILE_PATH);
const db = new Db(join(env.DATA_DIR, "rentals.db"));
const http = createHttpClient();
// Mail that isn't a listing alert: landlord replies go to the main chat, portal notices to the ops chat.
const sources = buildSources(env, profile, {
  onOtherMail: async (mail, kind) => {
    const html = mailMessage(mail, kind);
    if (kind === "portal") return notifier.sendOps(html);
    const reply = env.WEB_PORT && mail.from.address ? `${env.PUBLIC_URL}/go/reply?${new URLSearchParams({ to: mail.from.address, subject: mail.subject })}` : null;
    await notifier.sendInfo(html, reply, "↩️ Odpovědět");
  },
});
const state = { get: (k: string) => db.getMeta(`state:${k}`), set: (k: string, v: string | null) => db.setMeta(`state:${k}`, v) };

let notifier: Notifier = consoleNotifier(log, profile);
let checkIncidents: (() => Promise<void>) | undefined;
let stopBot: (() => Promise<void>) | undefined;
if (env.TELEGRAM_BOT_TOKEN) {
  const tg = createTelegram({ token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, opsChatId: env.TELEGRAM_OPS_CHAT_ID, db, profile, log, publicUrl: env.WEB_PORT ? env.PUBLIC_URL : undefined, dataDir: env.DATA_DIR });
  checkIncidents = tg.checkIncidents;
  if (!env.DRY_RUN && env.TELEGRAM_CHAT_ID) notifier = tg.notifier;
  else log.warn("alerts go to the log only (DRY_RUN=1 or TELEGRAM_CHAT_ID missing); send /start to the bot to get the chat id");
  void tg.bot.start({ drop_pending_updates: true, onStart: (me) => log.info({ bot: me.username }, "telegram bot polling") });
  stopBot = () => tg.bot.stop();
} else {
  log.warn("TELEGRAM_BOT_TOKEN not set: alerts go to the log only");
}

const ai =
  env.AI_PROVIDER === "codex"
    ? codexProvider({
        bin: env.CODEX_BIN,
        codexHome: resolve(env.CODEX_HOME ?? join(env.DATA_DIR, "codex")),
        model: env.AI_MODEL,
        effort: env.AI_EFFORT,
        timeoutMs: env.AI_TIMEOUT_SEC * 1000,
      })
    : null;
log.info({ ai: ai?.name ?? "off" }, "AI judging");

const geocoder = createGeocoder({ cache: db.geocodeCache, centre: profile.area.center, city: profile.area.city, log });
void backfillGeo(db, geocoder, log).catch((err: Error) => log.warn({ err: err.message }, "location backfill failed"));

let flushing = false;
/** Judge queued listings with the AI, then send whatever is ready. One at a time. */
async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    if (ai) {
      try {
        await processAiQueue({ db, provider: ai, profile, log, notifier, maxImages: env.AI_MAX_IMAGES, geocoder });
      } catch (err) {
        log.error({ err: (err as Error).message }, "AI step crashed");
      }
    }
    await flushNotifications(db, notifier, log);
  } finally {
    flushing = false;
  }
}

// Public-transport stops (the region's open GTFS timetables) for "nearest stop" lines; refreshed weekly, never blocks startup.
const refreshStops = () =>
  void refreshTimetables(env.DATA_DIR, profile.area.center, profile.area.transitGtfsUrl, log, { windows: transitWindows(profile) }).then((t) => {
    setStops(t.stops);
    setTransit(t.transit);
  });
refreshStops();
const stopsTimer = setInterval(refreshStops, 24 * 3600_000);

const scheduler = new Scheduler({ sources: sources, ctx: { http, profile, log, state, known: (s, id) => !!db.getListing(s, id) }, db, notifier, log, onRunFinished: flush,
  ai: !!ai,
  onHealthChange: async (change, sample) => {
    const inc = maybeOpenIncident(db, env.DATA_DIR, change, sample);
    if (inc) log.warn({ incident: inc.id }, "incident opened for the fix agent");
  },
});
scheduler.start();
const flushTimer = setInterval(() => void flush(), 20_000);
// Morning summary in the ops chat, once a day after 08:00 Prague time.
const summaryTimer = setInterval(() => {
  const now = new Date();
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false }).format(now);
  const [day, hour] = local.split(" ");
  if (Number(hour) < 8 || db.getMeta("daily_summary") === day) return;
  db.setMeta("daily_summary", day ?? null);
  void notifier.sendOps(dailySummaryText(db, now)).catch((e) => log.error({ err: (e as Error).message }, "daily summary failed"));
}, 10 * 60_000);
const incidentTimer = setInterval(() => void checkIncidents?.().catch((e) => log.error({ err: (e as Error).message }, "incident check failed")), 60_000);

// Recheck alerted listings for price drops and removal, a few at a time, every 10–20 min.
let recheckTimer: NodeJS.Timeout | undefined;
function scheduleRecheck(): void {
  recheckTimer = setTimeout(async () => {
    try {
      if (!db.getMeta("paused")) {
        const r = await recheckAlerted(db, sources, { http, profile, log, state });
        if (r.checked || r.removed || r.drops) log.info(r, "recheck");
        // Photo fingerprints for listings that have none (first loads, replaced photos), for duplicate matching.
        const hashed = await hashBacklog(db, 15);
        if (hashed) log.info({ hashed }, "photo fingerprints");
        await flush();
      }
    } catch (err) {
      log.error({ err: (err as Error).message }, "recheck failed");
    }
    scheduleRecheck();
  }, (10 + Math.random() * 10) * 60_000);
}
scheduleRecheck();
log.info({ sources: sources.map((s) => s.id), profile: profile.name }, "rental alerts started");
const web = env.WEB_PORT ? startWeb(db, profile, log, env.WEB_PORT) : undefined;

async function shutdown(signal: string): Promise<void> {
  log.info({ signal }, "shutting down");
  scheduler.stop();
  clearInterval(flushTimer);
  clearInterval(incidentTimer);
  clearInterval(stopsTimer);
  clearInterval(summaryTimer);
  clearTimeout(recheckTimer);
  await stopBot?.().catch(() => {});
  web?.close();
  db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
