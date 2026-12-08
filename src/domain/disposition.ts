export const DISPOSITIONS = [
  "1+kk", "1+1", "2+kk", "2+1", "3+kk", "3+1", "4+kk", "4+1", "5+kk", "5+1", "6+", "atypical", "room", "other",
] as const;

export type Disposition = (typeof DISPOSITIONS)[number];

/** Normalize the many spellings portals use ("2+KK", "2 + kk", "DISP_2_KK", "twoPlusKk", "garsoniéra") to one value. */
export function normalizeDisposition(input: string | null | undefined): Disposition | null {
  if (!input) return null;
  const s = input.trim();
  const words: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6" };
  const camel = /^(one|two|three|four|five|six)Plus(Kk|One)$/i.exec(s);
  if (camel?.[1] && camel[2]) {
    return fromParts(words[camel[1].toLowerCase()] ?? "", camel[2].toLowerCase() === "kk" ? "kk" : "1");
  }
  const disp = /^DISP_(\d)_(KK|\d)$/i.exec(s);
  if (disp?.[1] && disp[2]) return fromParts(disp[1], disp[2].toLowerCase());
  const plain = /(\d)\s*\+\s*(kk|\d)/i.exec(s);
  if (plain?.[1] && plain[2]) return fromParts(plain[1], plain[2].toLowerCase());
  const lower = s.toLowerCase();
  if (lower.includes("garson")) return "1+kk";
  if (lower.includes("atyp")) return "atypical";
  if (lower.includes("pokoj") || lower === "room") return "room";
  return "other";
}

function fromParts(rooms: string, kitchen: string): Disposition {
  const n = Number(rooms);
  if (n >= 6) return "6+";
  const value = `${n}+${kitchen === "kk" ? "kk" : "1"}`;
  return (DISPOSITIONS as readonly string[]).includes(value) ? (value as Disposition) : "other";
}
