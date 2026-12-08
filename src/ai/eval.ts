import type { Label } from "../db/db.ts";

export type AiVerdict = "match" | "maybe" | "no";

/**
 * How an AI verdict compares with your label. Anything the AI sends (match or maybe) counts as "alerted".
 * - missed: you'd want it, the AI dropped it (the costly mistake)
 * - noise: you don't want it, the AI sent it
 */
export function outcome(label: Label, verdict: AiVerdict | string | null): "ok" | "missed" | "noise" | "unjudged" {
  if (verdict !== "match" && verdict !== "maybe" && verdict !== "no") return "unjudged";
  const alerted = verdict !== "no";
  if (label === "good") return alerted ? "ok" : "missed";
  if (label === "bad") return alerted ? "noise" : "ok";
  return "ok"; // "maybe" from you: either way is fine
}

export interface EvalSummary {
  total: number;
  ok: number;
  missed: number;
  noise: number;
  /** Good listings the AI marked "match" rather than just "maybe". */
  goodAsMatch: number;
  good: number;
}

export function summarize(items: Array<{ label: Label; verdict: string | null }>): EvalSummary {
  const s: EvalSummary = { total: 0, ok: 0, missed: 0, noise: 0, goodAsMatch: 0, good: 0 };
  for (const i of items) {
    const o = outcome(i.label, i.verdict);
    if (o === "unjudged") continue;
    s.total++;
    s[o]++;
    if (i.label === "good") {
      s.good++;
      if (i.verdict === "match") s.goodAsMatch++;
    }
  }
  return s;
}
