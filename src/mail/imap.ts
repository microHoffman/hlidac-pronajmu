import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { SourceError } from "../http/client.ts";
import type { Logger } from "../log.ts";
import type { SourceState } from "../sources/types.ts";

export interface MailConfig {
  user: string;
  pass: string;
  host?: string;
}

export interface Mail {
  uid: number;
  from: { address: string; name: string };
  to: string;
  subject: string;
  date: string | null;
  text: string;
  html: string | null;
  messageId: string | null;
  authResults: string | null;
}

/**
 * New messages in INBOX since the last call (tracked by UID in the source state). The first call only
 * records where the inbox is, so old mail is never processed. Messages are left unread and in place.
 */
export async function fetchNewMail(cfg: MailConfig, state: SourceState, log: Logger, max = 50): Promise<Mail[]> {
  const client = new ImapFlow({ host: cfg.host ?? "imap.gmail.com", port: 993, secure: true, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  try {
    await client.connect();
  } catch (err) {
    const e = err as Error & { authenticationFailed?: boolean };
    if (e.authenticationFailed || /auth|credentials|login/i.test(e.message)) throw new SourceError("blocked", `IMAP login failed (app password revoked or changed?): ${e.message}`);
    throw new SourceError("network_error", `IMAP connect failed: ${e.message}`);
  }
  try {
    const box = await client.mailboxOpen("INBOX", { readOnly: true });
    const validity = String(box.uidValidity);
    const next = Number(box.uidNext);
    const lastUid = Number(state.get("email:uid") ?? 0);
    if (state.get("email:uidvalidity") !== validity || !lastUid) {
      state.set("email:uidvalidity", validity);
      state.set("email:uid", String(next - 1));
      log.info({ uidNext: next }, "mailbox: starting from the current end of INBOX");
      return [];
    }
    if (next <= lastUid + 1) return [];
    const out: Mail[] = [];
    for await (const msg of client.fetch(`${lastUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
      if (msg.uid <= lastUid || !msg.source) continue; // "n:*" always returns the newest message
      const parsed = await simpleParser(msg.source);
      const from = parsed.from?.value[0];
      const auth = parsed.headers.get("authentication-results");
      out.push({
        uid: msg.uid,
        from: { address: (from?.address ?? "").toLowerCase(), name: from?.name ?? "" },
        to: Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(", ") : (parsed.to?.text ?? ""),
        subject: parsed.subject ?? "",
        date: parsed.date ? parsed.date.toISOString() : null,
        text: parsed.text ?? "",
        html: typeof parsed.html === "string" ? parsed.html : null,
        messageId: parsed.messageId ?? null,
        authResults: Array.isArray(auth) ? auth.join("; ") : typeof auth === "string" ? auth : null,
      });
      if (out.length >= max) break;
    }
    return out.sort((a, b) => a.uid - b.uid);
  } finally {
    await client.logout().catch(() => client.close());
  }
}
