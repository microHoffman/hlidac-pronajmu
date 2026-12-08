import { esc } from "../notify/format.ts";
import type { Mail } from "./imap.ts";

/** Drop quoted earlier messages ("> …", "Dne … napsal:", "On … wrote:") and signatures' long tails. */
export function newPart(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;
    if (/^\s*(Dne|On)\b.{0,200}(napsal|napsala|wrote)\s*:?\s*$/i.test(line)) break;
    if (/^-{2,}\s*(Původní|Original) (zpráva|message)/i.test(line)) break;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Telegram message for an e-mail that isn't a listing alert. */
export function mailMessage(m: Mail, kind: "personal" | "portal", limit = 1500): string {
  const who = m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address;
  const body = newPart(m.text) || "(bez textu)";
  const icon = kind === "personal" ? "📧" : "📨";
  return `${icon} <b>${esc(who)}</b>\n<b>${esc(m.subject || "(bez předmětu)")}</b>\n\n${esc(body.length > limit ? `${body.slice(0, limit)}…` : body)}`;
}

/** mailto: link for replying (opened through the dashboard, since Telegram buttons only take http links). */
export function mailtoUrl(to: string, subject: string, body = ""): string {
  const q = new URLSearchParams();
  if (subject) q.set("subject", subject);
  if (body) q.set("body", body);
  return `mailto:${encodeURIComponent(to).replace(/%40/g, "@")}${q.size ? `?${q.toString().replace(/\+/g, "%20")}` : ""}`;
}

export function replySubject(subject: string): string {
  return /^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`;
}
