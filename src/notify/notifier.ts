import type { PendingNotification } from "../db/db.ts";

export interface Notifier {
  sendListing(p: PendingNotification): Promise<void>;
  /** The keyboard is a grammY InlineKeyboard; other notifiers ignore it. */
  sendOps(html: string, keyboard?: unknown): Promise<void>;
  /** A short message to the main chat, optionally with an "open" button. */
  sendInfo(html: string, url?: string | null, buttonText?: string): Promise<void>;
}
