import { readFileSync } from "node:fs";
import { parseProfile, type Profile } from "../src/config/profile.ts";
import { log } from "../src/log.ts";
import type { AiResult } from "../src/ai/schema.ts";

export function fixture(path: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8"));
}

export function testProfile(): Profile {
  return parseProfile(readFileSync(new URL("../config/profile.example.yaml", import.meta.url), "utf8"));
}

log.level = "silent";
export { log };

export function aiResult(patch: Partial<AiResult> = {}): AiResult {
  return {
    verdict: "match",
    location: { street: null, area: null, town: null },
    verdict_reasons: ["Splňuje dispozici i cenu"],
    fit_score: 82,
    headline_cs: "Světlý zrekonstruovaný byt blízko centra, cena včetně poplatků pod limitem.",
    monthly_costs: { rent_czk: 18000, fees_czk: 3500, fees_breakdown_cs: "služby 1 000 Kč, energie 2 500 Kč", total_czk: 21500, stated_total_czk: 21500, fees_estimated: false },
    deposit_czk: 36000,
    commission_czk: null,
    available_from: "2027-01-01",
    furnished: "partly",
    floor: 3,
    has_lift: true,
    balcony: true,
    parking: null,
    post_type: "rental_offer",
    cellar: true,
    bathtub: true,
    pets_allowed: null,
    permanent_residence: true,
    min_lease_months: 12,
    pros_cs: ["Blízko tramvaje", "Balkon", "Po rekonstrukci"],
    cons_cs: ["Bez myčky"],
    warnings_cs: [],
    photo_notes_cs: "Nová kuchyňská linka, čisté stěny.",
    message_draft_cs: "Dobrý den,\nmám zájem o byt…\nS pozdravem",
    ...patch,
  };
}

