import type { Db } from "../db/db.ts";
import type { Logger } from "../log.ts";
import { esc } from "./format.ts";
import type { Notifier } from "./notifier.ts";
import { alertContext } from "../pipeline/context.ts";

const MAX_ATTEMPTS = 5;

/** Send pending alerts. A listing is marked as sent only after Telegram accepted it. */
export async function flushNotifications(db: Db, notifier: Notifier, log: Logger): Promise<number> {
  let sent = 0;
  for (const p of db.pendingNotifications(20)) {
    try {
      p.context = alertContext(db, p);
      await notifier.sendListing(p);
      db.setNotifyStatus(p.id, "sent", new Date().toISOString());
      sent++;
      await new Promise((r) => setTimeout(r, 1100)); // Telegram: ~1 message/second per chat
    } catch (err) {
      const msg = (err as Error).message;
      log.warn({ id: p.id, err: msg }, "alert not sent");
      if (p.attempts + 1 >= MAX_ATTEMPTS) {
        db.setNotifyStatus(p.id, "failed", new Date().toISOString());
        await notifier.sendOps(`❌ Nepodařilo se odeslat upozornění na ${esc(p.listing.url)}: <code>${esc(msg)}</code>`).catch(() => {});
      } else {
        db.bumpNotifyAttempt(p.id);
      }
      break; // likely a Telegram/config problem: retry on the next flush
    }
  }
  for (const item of db.pendingOutbox(20)) {
    try {
      await notifier.sendInfo(item.html, item.url);
      db.outboxDone(item.id, true);
      sent++;
      await new Promise((r) => setTimeout(r, 1100));
    } catch (err) {
      db.outboxDone(item.id, false);
      log.warn({ id: item.id, err: (err as Error).message }, "outbox message not sent");
      break;
    }
  }
  return sent;
}
