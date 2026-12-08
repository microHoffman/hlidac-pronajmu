import { z } from "zod";

const nb = z.boolean().nullable();
const nn = z.number().nullable();

/** What the AI returns for one listing. Mirrors JSON_SCHEMA below (strict structured output). */
export const POST_TYPES = ["rental_offer", "seeking", "room_or_shared", "sale", "other"] as const;

export const POST_TYPE_LABELS: Record<(typeof POST_TYPES)[number], string> = {
  rental_offer: "Nabídka pronájmu",
  seeking: "Poptávka (někdo byt hledá)",
  room_or_shared: "Pokoj nebo spolubydlení",
  sale: "Prodej",
  other: "Není nabídka bytu",
};

export const AiResultSchema = z.object({
  /** What the post is. Only rental_offer can be alerted (a person looking for a flat is demand, not supply). */
  post_type: z.enum(POST_TYPES).default("rental_offer"),
  verdict: z.enum(["match", "maybe", "no"]),
  /** Where the flat is, as the text states it (used to look up travel times when there's no GPS). */
  location: z.object({ street: z.string().nullable(), area: z.string().nullable(), town: z.string().nullable() }).default({ street: null, area: null, town: null }),
  verdict_reasons: z.array(z.string()),
  fit_score: z.number().transform((n) => Math.max(0, Math.min(100, Math.round(n)))),
  headline_cs: z.string(),
  monthly_costs: z.object({
    rent_czk: nn,
    fees_czk: nn,
    fees_breakdown_cs: z.string().nullable(),
    total_czk: nn,
    /** Rent + only the charges the listing states with an amount (no estimates). */
    stated_total_czk: nn.default(null),
    fees_estimated: z.boolean(),
  }),
  deposit_czk: nn,
  commission_czk: nn,
  available_from: z.string().nullable(),
  furnished: z.enum(["yes", "partly", "no"]).nullable(),
  floor: nn,
  has_lift: nb,
  balcony: nb,
  parking: nb,
  cellar: nb,
  bathtub: nb,
  pets_allowed: nb,
  permanent_residence: nb,
  min_lease_months: nn,
  pros_cs: z.array(z.string()),
  cons_cs: z.array(z.string()),
  warnings_cs: z.array(z.string()),
  photo_notes_cs: z.string().nullable(),
  message_draft_cs: z.string(),
});

export type AiResult = z.infer<typeof AiResultSchema>;

const str = { type: "string" };
const nstr = { type: ["string", "null"] };
const nnum = { type: ["number", "null"] };
const nbool = { type: ["boolean", "null"] };
const strs = { type: "array", items: str };

function obj(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

export const JSON_SCHEMA = obj({
  post_type: { type: "string", enum: [...POST_TYPES] },
  verdict: { type: "string", enum: ["match", "maybe", "no"] },
  location: obj({ street: nstr, area: nstr, town: nstr }),
  verdict_reasons: strs,
  fit_score: { type: "number" },
  headline_cs: str,
  monthly_costs: obj({
    rent_czk: nnum,
    fees_czk: nnum,
    fees_breakdown_cs: nstr,
    total_czk: nnum,
    stated_total_czk: nnum,
    fees_estimated: { type: "boolean" },
  }),
  deposit_czk: nnum,
  commission_czk: nnum,
  available_from: nstr,
  furnished: { type: ["string", "null"], enum: ["yes", "partly", "no", null] },
  floor: nnum,
  has_lift: nbool,
  balcony: nbool,
  parking: nbool,
  cellar: nbool,
  bathtub: nbool,
  pets_allowed: nbool,
  permanent_residence: nbool,
  min_lease_months: nnum,
  pros_cs: strs,
  cons_cs: strs,
  warnings_cs: strs,
  photo_notes_cs: nstr,
  message_draft_cs: str,
});
