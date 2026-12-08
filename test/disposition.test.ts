import { describe, expect, it } from "vitest";
import { normalizeDisposition } from "../src/domain/disposition.ts";

describe("normalizeDisposition", () => {
  it.each([
    ["2+kk", "2+kk"],
    ["2 + KK", "2+kk"],
    ["Pronájem bytu 3+1 70 m²", "3+1"],
    ["DISP_2_KK", "2+kk"],
    ["DISP_3_1", "3+1"],
    ["twoPlusKk", "2+kk"],
    ["threePlusOne", "3+1"],
    ["Garsoniéra", "1+kk"],
    ["Atypický", "atypical"],
    ["6+1", "6+"],
    ["something", "other"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeDisposition(input)).toBe(expected);
  });

  it("returns null for empty input", () => {
    expect(normalizeDisposition(null)).toBeNull();
    expect(normalizeDisposition("")).toBeNull();
  });
});
