import { existsSync } from "node:fs";
import { join } from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { Profile } from "../config/profile.ts";
import type { Db, PendingNotification } from "../db/db.ts";
import { draftWithSignature } from "../ai/judge.ts";
import { downloadImage, imageExtension } from "../http/image.ts";
import type { Logger } from "../log.ts";
import { incidentsDir, listIncidents, readIncident, writeIncident, type Incident } from "../health/incidents.ts";
import { esc, formatDateTime, formatListing, mapsUrl, sourceLabel } from "./format.ts";
import type { Notifier } from "./notifier.ts";

const CAPTION_LIMIT = 1024;

export interface TelegramOptions {
  token: string;
  chatId?: string;
  opsChatId?: string;
  db: Db;
  profile: Profile;
  log: Logger;
  /** Dashboard address reachable from your phone (Tailscale), for Detail/SMS/WhatsApp buttons. */
  publicUrl?: string;
  /** Where incident files live (self-fix). */
  dataDir?: string;
}

export function createTelegram(o: TelegramOptions): { bot: Bot; notifier: Notifier; checkIncidents: () => Promise<void> } {
  const bot = new Bot(o.token);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));
  const allowed = new Set([o.chatId, o.opsChatId].filter((x): x is string => !!x));
  const isOwner = (ctx: Context) => allowed.has(String(ctx.chat?.id));

  bot.command("start", async (ctx) => {
    const id = String(ctx.chat.id);
    await ctx.reply(
      allowed.has(id)
        ? "Ahoj! Budu sem posílat nové nabídky pronájmů. Příkazy: /new /status /rejected /profile /pause /resume /help"
        : `Ahoj! ID tohoto chatu je <code>${esc(id)}</code>. Vlož ho do TELEGRAM_CHAT_ID v .env a restartuj službu.`,
      { parse_mode: "HTML" },
    );
  });
  bot.command("help", async (ctx) => {
    if (!isOwner(ctx)) return;
    await ctx.reply("/new – nabídky poslané za posledních 24 h\n/status – stav zdrojů a AI\n/sources – totéž s odkazem na dashboard\n/profile – co hledám\n/rejected – co AI naposledy zamítla a proč\n/pause – pozastavit hledání\n/resume – pokračovat\n/help – nápověda");
  });
  bot.command("pause", async (ctx) => {
    if (!isOwner(ctx)) return;
    o.db.setMeta("paused", new Date().toISOString());
    await ctx.reply("⏸ Hledání pozastaveno. /resume pro pokračování.");
  });
  bot.command("resume", async (ctx) => {
    if (!isOwner(ctx)) return;
    o.db.setMeta("paused", null);
    await ctx.reply("▶️ Hledání pokračuje.");
  });
  bot.command("new", async (ctx) => {
    if (!isOwner(ctx)) return;
    await ctx.reply(newText(o.db, o.publicUrl), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  });
  bot.command("profile", async (ctx) => {
    if (!isOwner(ctx)) return;
    await ctx.reply(profileText(o.profile), { parse_mode: "HTML" });
  });
  bot.command("sources", async (ctx) => {
    if (!isOwner(ctx)) return;
    await ctx.reply(statusText(o.db) + (o.publicUrl ? `\n\n<a href="${esc(o.publicUrl)}/sources">Podrobnosti na dashboardu</a>` : ""), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  });
  bot.command("status", async (ctx) => {
    if (!isOwner(ctx)) return;
    await ctx.reply(statusText(o.db), { parse_mode: "HTML" });
  });
  bot.command("rejected", async (ctx) => {
    if (!isOwner(ctx)) return;
    const rows = o.db.aiRejected(10);
    if (!rows.length) return void (await ctx.reply("AI zatím nic nezamítla."));
    const lines = rows.map((r) => `• <a href="${esc(r.url)}">${esc(r.title || r.url)}</a>\n  ${esc(r.reasons.join("; ").slice(0, 300))}`);
    await ctx.reply(`<b>Posledních ${rows.length} nabídek, které AI zamítla:</b>\n\n${lines.join("\n")}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  });
  bot.callbackQuery(/^draft:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx)) return void (await ctx.answerCallbackQuery());
    const p = o.db.getPending(Number(ctx.match[1]));
    await ctx.answerCallbackQuery();
    if (!p?.ai?.message_draft_cs) return void (await ctx.reply("Návrh zprávy už není k dispozici."));
    const c = p.listing.contact;
    const to = [c?.name, c?.phone, c?.email].filter(Boolean).join(" · ");
    await ctx.reply(
      `✉️ <b>Návrh zprávy</b>${to ? ` pro ${esc(to)}` : ""} (klepnutím zkopíruješ):\n<pre>${esc(draftWithSignature(p.ai.message_draft_cs, o.profile))}</pre>`,
      { parse_mode: "HTML", reply_parameters: ctx.callbackQuery.message ? { message_id: ctx.callbackQuery.message.message_id } : undefined },
    );
  });
  bot.callbackQuery(/^fb:(\d+):(up|down)$/, async (ctx) => {
    if (!isOwner(ctx)) return void (await ctx.answerCallbackQuery());
    const value = ctx.match[2] as "up" | "down";
    o.db.setFeedback(Number(ctx.match[1]), value);
    await ctx.answerCallbackQuery({ text: value === "up" ? "👍 Uloženo – podobné nabídky dostanou vyšší skóre." : "👎 Uloženo – podobné nabídky dostanou nižší skóre." });
  });
  // Self-fix: buttons on "fix ready" messages.
  bot.callbackQuery(/^inc:([a-z0-9-]+):(diff|apply|dismiss)$/i, async (ctx) => {
    if (!isOwner(ctx) || !o.dataDir) return void (await ctx.answerCallbackQuery());
    const inc = readIncident(o.dataDir, ctx.match[1] as string);
    const action = ctx.match[2];
    if (!inc) return void (await ctx.answerCallbackQuery({ text: "Incident nenalezen." }));
    if (action === "diff") {
      await ctx.answerCallbackQuery();
      const path = join(incidentsDir(o.dataDir), `${inc.id}.diff`);
      if (!existsSync(path)) return void (await ctx.reply("Diff není k dispozici."));
      await ctx.replyWithDocument(new InputFile(path, `${inc.id}.diff`), { caption: inc.diffstat?.slice(0, 900) });
      return;
    }
    if (inc.status !== "fixed") return void (await ctx.answerCallbackQuery({ text: `Nelze: stav je ${inc.status}.` }));
    writeIncident(o.dataDir, { ...inc, status: action === "apply" ? "apply_requested" : "dismissed", updatedAt: new Date().toISOString() });
    await ctx.answerCallbackQuery({ text: action === "apply" ? "Nasazuji opravu…" : "Oprava zahozena." });
  });
  bot.catch((err) => o.log.error({ err: err.message }, "telegram handler error"));

  const notifier: Notifier = {
    async sendListing(p: PendingNotification) {
      if (!o.chatId) throw new Error("TELEGRAM_CHAT_ID is not set");
      const l = p.listing;
      const text = formatListing(l, p.verdict, p.reasons, o.profile.area.center, p.ai, p.context);
      const kb = new InlineKeyboard().url("🔗 Otevřít inzerát", l.url);
      const map = mapsUrl(l);
      if (map) kb.url("🗺 Mapa", map);
      kb.row();
      if (p.ai?.message_draft_cs) kb.text("✉️ Návrh", `draft:${p.id}`);
      if (o.publicUrl && l.contact?.phone) kb.url("💬 SMS", `${o.publicUrl}/go/sms/${p.id}`).url("WhatsApp", `${o.publicUrl}/go/wa/${p.id}`);
      if (o.publicUrl && l.contact?.email) kb.url("📧 E-mail", `${o.publicUrl}/go/mail/${p.id}`);
      kb.row().text("👍", `fb:${p.id}:up`).text("👎", `fb:${p.id}:down`);
      if (o.publicUrl) kb.url("📋 Detail", `${o.publicUrl}/l/${p.id}`);
      // If Telegram rejects a button (e.g. an invalid link), resend with only the basic buttons.
      const basic = new InlineKeyboard().url("🔗 Otevřít inzerát", l.url);
      if (map) basic.url("🗺 Mapa", map);
      const chat = o.chatId;
      const photo = l.images[0];
      const image = photo && text.length <= CAPTION_LIMIT ? await downloadImage(photo) : null;
      const send = async (keyboard: InlineKeyboard) => {
        if (photo && text.length <= CAPTION_LIMIT) {
          try {
            // Upload it ourselves: some image CDNs refuse Telegram's fetcher.
            await bot.api.sendPhoto(chat, image ? new InputFile(image.bytes, `photo.${imageExtension(image.contentType)}`) : photo, { caption: text, parse_mode: "HTML", reply_markup: keyboard });
            return;
          } catch (err) {
            if (/button/i.test((err as Error).message)) throw err;
            o.log.warn({ err: (err as Error).message, photo }, "sendPhoto failed, falling back to text");
          }
        }
        await bot.api.sendMessage(chat, text, { parse_mode: "HTML", reply_markup: keyboard, link_preview_options: { is_disabled: true } });
      };
      try {
        await send(kb);
      } catch (err) {
        if (!/button/i.test((err as Error).message)) throw err;
        o.log.warn({ err: (err as Error).message }, "keyboard rejected; sending with basic buttons");
        await send(basic);
      }
    },
    async sendInfo(html: string, url?: string | null, buttonText = "🔗 Otevřít inzerát") {
      if (!o.chatId) throw new Error("TELEGRAM_CHAT_ID is not set");
      await bot.api.sendMessage(o.chatId, html, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: url ? new InlineKeyboard().url(buttonText, url) : undefined,
      });
    },
    async sendOps(html: string, keyboard?: InlineKeyboard) {
      const chat = o.opsChatId ?? o.chatId;
      if (!chat) {
        o.log.warn({ html }, "ops message not sent: no chat configured");
        return;
      }
      await bot.api.sendMessage(chat, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: keyboard });
    },
  };
  /** Tell the ops chat about incidents whose state changed (each state once). */
  async function checkIncidents(): Promise<void> {
    if (!o.dataDir) return;
    for (const inc of listIncidents(o.dataDir)) {
      const key = `incident_notified:${inc.id}`;
      if (o.db.getMeta(key) === inc.status) continue;
      const msg = incidentMessage(inc);
      if (msg) {
        const kb = inc.status === "fixed" ? new InlineKeyboard().text("📄 Diff", `inc:${inc.id}:diff`).text("✅ Nasadit", `inc:${inc.id}:apply`).text("✖️ Zahodit", `inc:${inc.id}:dismiss`) : undefined;
        await notifier.sendOps(msg, kb);
      }
      o.db.setMeta(key, inc.status);
    }
  }

  return { bot, notifier, checkIncidents };
}

export function incidentMessage(inc: Incident): string | null {
  const label = `<b>${esc(sourceLabel(inc.source))}</b>`;
  switch (inc.status) {
    case "new":
      return `🛠 ${label}: zakládám incident, Claude zkusí najít opravu.`;
    case "fixed":
      return `🛠 ${label}: Claude navrhl opravu (testy prošly).\n${esc((inc.summary ?? "").slice(0, 700))}\n<code>${esc((inc.diffstat ?? "").slice(0, 300))}</code>`;
    case "failed":
      return `🛠 ${label}: automatická oprava se nepovedla.\n<code>${esc((inc.error ?? "").slice(0, 500))}</code>`;
    case "applied":
      return `✅ ${label}: oprava nasazena (${esc(inc.branch ?? "")}).`;
    case "apply_failed":
      return `❌ ${label}: nasazení opravy selhalo.\n<code>${esc((inc.error ?? "").slice(0, 500))}</code>`;
    default:
      return null;
  }
}

export function newText(db: Db, publicUrl?: string, now = new Date()): string {
  const rows = db.recentSent(new Date(now.getTime() - 24 * 3600_000).toISOString());
  if (!rows.length) return "Za posledních 24 h nepřišla žádná nová nabídka.";
  const lines = rows.map((r) => {
    const bits = [r.score != null ? `${r.score}/100` : null, r.rent != null ? `${Math.round(r.rent).toLocaleString("cs-CZ")} Kč` : null, sourceLabel(r.source)].filter(Boolean).join(" · ");
    const detail = publicUrl ? ` (<a href="${esc(publicUrl)}/l/${r.id}">detail</a>)` : "";
    return `• <a href="${esc(r.url)}">${esc(r.title.slice(0, 80))}</a>${detail}\n  ${esc(bits)}`;
  });
  return `<b>Nabídky za 24 h (${rows.length}):</b>\n\n${lines.join("\n")}`;
}

export function profileText(p: Profile): string {
  return [
    `<b>Hledám</b> (${esc(p.name)})`,
    esc(p.requirements.trim()),
    "",
    `Dispozice: ${esc(p.dispositions.join(", "))} · min. ${p.minAreaM2} m² · do ${p.maxTotalMonthlyCzk.toLocaleString("cs-CZ")} Kč celkem`,
    `Do ${p.area.maxTransitMinutes} min MHD do centra (max. ${p.area.maxDistanceKm} km vzdušně)`,
    p.softPreferences?.length ? `\n<b>Bonusy:</b>\n${p.softPreferences.map((s) => `• ${esc(s)}`).join("\n")}` : "",
    "",
    "<i>Změna: config/profile.yaml na serveru a restart.</i>",
  ].join("\n");
}

/** Morning summary for the ops chat. */
export function dailySummaryText(db: Db, now = new Date()): string {
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const i = db.intakeSince(since);
  const total = Object.values(i).reduce((a, b) => a + b, 0);
  const intake = `📥 24 h: ${total} nových inzerátů · ${i.sent ?? 0} posláno · ${i.skipped ?? 0} vyřazeno · ${i.duplicate ?? 0} duplicit` + (i.failed ? ` · ⚠️ ${i.failed} neodesláno` : "");
  return `☀️ <b>Denní přehled</b>\n${intake}\n\n${statusText(db)}`;
}

export function statusText(db: Db): string {
  const paused = db.getMeta("paused");
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const counts = new Map(db.countsSince(since).map((c) => [c.source, c]));
  const lines = [paused ? `⏸ <b>Pozastaveno</b> od ${formatDateTime(paused)}` : "▶️ <b>Běží</b>", ""];
  for (const s of db.allSourceStates()) {
    const c = counts.get(s.source);
    const icon = s.status === "ok" ? "✅" : "⚠️";
    lines.push(
      `${icon} <b>${esc(sourceLabel(s.source))}</b>: ${esc(s.status)}` +
        (c ? ` · 24 h: ${c.runs} běhů, ${c.new_items ?? 0} nových, ${c.failures ?? 0} chyb` : "") +
        (s.last_ok_at ? ` · OK ${formatDateTime(s.last_ok_at)}` : ""),
    );
  }
  const ai = db.aiUsageSince(since);
  if (ai.calls) {
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    lines.push(
      "",
      `🤖 <b>AI</b> 24 h: ${ai.calls} hodnocení, ${ai.failures} chyb, Ø ${Math.round(ai.avgMs / 1000)} s, tokeny ${k(ai.input)} vstup (${k(ai.cached)} z cache) + ${k(ai.output)} výstup` +
        (db.getMeta("ai_failing") ? ` · ⚠️ ${esc(db.getMeta("ai_failing") ?? "")}` : ""),
    );
  }
  return lines.join("\n");
}

/** Logs instead of sending: used with DRY_RUN=1 or without a bot token. */
export function consoleNotifier(log: Logger, profile: Profile): Notifier {
  return {
    async sendListing(p) {
      log.info({ url: p.listing.url }, `ALERT\n${formatListing(p.listing, p.verdict, p.reasons, profile.area.center, p.ai)}`);
    },
    async sendOps(html) {
      log.warn(`OPS\n${html}`);
    },
    async sendInfo(html, url) {
      log.info({ url }, `INFO\n${html}`);
    },
  };
}
