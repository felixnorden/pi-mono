import { describe, expect, test } from "vitest";
import { Arbitrary, Effect, Option, String as EffectString } from "effect";
import { textFrom } from "./combinators.ts";

/** Sample the helper with a fixed seed, so a failure replays exactly. */
const sampleText = (
  alphabet: readonly string[],
  bounds: { readonly minLength: number; readonly maxLength: number },
): readonly string[] =>
  Effect.runSync(
    Arbitrary.sampleEffect(textFrom(alphabet, bounds), {
      count: 25,
      seed: "text-from-test",
    }),
  );

/** How many times `unit` occurs in `text`. */
const countOf = (text: string, unit: string): number => {
  let count = 0;
  let index = Option.getOrElse(EffectString.indexOf(text, unit), () => -1);
  while (index !== -1) {
    count += 1;
    index = Option.getOrElse(EffectString.indexOf(text, unit, index + unit.length), () => -1);
  }
  return count;
};

describe("textFrom", () => {
  test("draws only alphabet entries, within the requested bounds", () => {
    const alphabet = ["a", "b", "c"] as const;
    const samples = sampleText(alphabet, { minLength: 2, maxLength: 5 });

    expect(samples).toHaveLength(25);
    for (const sample of samples) {
      expect(sample).toMatch(/^[abc]+$/);
      expect(sample.length).toBeGreaterThanOrEqual(2);
      expect(sample.length).toBeLessThanOrEqual(5);
    }
  });

  test("treats each listed grapheme as one unit", () => {
    // The ZWJ family emoji is one entry, so a sample of 1-2 entries never splits it.
    const family = "👨‍👩‍👧‍👦";
    const samples = sampleText([family, "x"], { minLength: 1, maxLength: 2 });

    for (const sample of samples) {
      // Removing whole entries leaves nothing behind: no partial grapheme was used.
      expect(EffectString.replaceAll(EffectString.replaceAll(sample, family, ""), "x", "")).toBe(
        "",
      );
      const units = countOf(sample, family) + countOf(sample, "x");
      expect(units).toBeGreaterThanOrEqual(1);
      expect(units).toBeLessThanOrEqual(2);
    }
  });

  test("allows an empty result when the bounds allow it", () => {
    const samples = sampleText(["a"], { minLength: 0, maxLength: 0 });

    expect(new Set(samples)).toEqual(new Set([""]));
  });
});
