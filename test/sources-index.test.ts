import { describe, expect, it } from "vitest";
import { buildSources } from "../src/sources/index.ts";
import { testProfile } from "./helpers.ts";

const env = { APIFY_TOKEN: undefined, FACEBOOK_MONTHLY_BUDGET_USD: 4.5, DISABLED_SOURCES: [], GMAIL_USER: undefined, GMAIL_APP_PASSWORD: undefined };

describe("buildSources", () => {
  it("skips portals the profile gives no place for", () => {
    const all = buildSources(env, testProfile()).map((s) => s.id);
    expect(all).toEqual(expect.arrayContaining(["sreality", "bezrealitky", "ulovdomov", "idnes", "bazos", "bravis"]));
    const elsewhere = { ...testProfile(), portals: { sreality: { districtIds: [5001] } } };
    // Portals that search around area.center always run; the rest only when configured.
    expect(buildSources(env, elsewhere).map((s) => s.id).sort()).toEqual(["bezrealitky", "realingo", "sreality", "ulovdomov"]);
  });
});
