import { assert, it } from "@effect/vitest";
import { Option } from "effect";
import { defaultSmartCompactionSettings, type SmartCompactionSettings } from "./settings.ts";
import { bandOf, resolveThresholds } from "./thresholds.ts";

/** Settings with the four threshold keys overridden. */
const values = (overrides: Partial<SmartCompactionSettings> = {}): SmartCompactionSettings => ({
  ...defaultSmartCompactionSettings(),
  ...overrides,
});

it("the floor is the minimum of the token cap and the fraction of the window", () => {
  const settings = values({ minContextTokens: 100_000, minContextFraction: 0.2 });

  // A small window lowers the floor; a large one never lifts the token cap.
  const small = Option.getOrThrow(resolveThresholds(settings, 100_000));
  const large = Option.getOrThrow(resolveThresholds(settings, 1_000_000));
  assert.strictEqual(small.floor, 20_000);
  assert.strictEqual(large.floor, 100_000);
});

it("the warning threshold resolves the same way", () => {
  const settings = values({ nudgeContextTokens: 450_000, nudgeContextFraction: 0.7 });

  assert.strictEqual(Option.getOrThrow(resolveThresholds(settings, 100_000)).nudge, 70_000);
  assert.strictEqual(Option.getOrThrow(resolveThresholds(settings, 1_000_000)).nudge, 450_000);
});

it("a non-positive or non-numeric window reads as unknown, never as a floor of zero", () => {
  const settings = values();

  for (const contextWindow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    // No threshold pair exists at all, so no floor of zero can be compared.
    assert.isTrue(Option.isNone(resolveThresholds(settings, contextWindow)));
    assert.strictEqual(bandOf({ tokens: 500_000, contextWindow }, settings), "unknown");
  }
});

it("null tokens read as unknown and never compact", () => {
  assert.strictEqual(bandOf({ tokens: null, contextWindow: 200_000 }, values()), "unknown");
});

it("a reported percentage is never consulted", () => {
  const settings = values({ minContextTokens: 100_000, minContextFraction: 0.2 });
  // The reading carries a percentage the decision never reads: tokens and the
  // window place the band.
  const reading = { tokens: 50_000, contextWindow: 1_000_000, percent: 99 };

  assert.strictEqual(bandOf(reading, settings), "below-floor");
});

it("an inverted pair reads as never compact", () => {
  const settings = values({
    minContextTokens: 400_000,
    minContextFraction: 0.2,
    nudgeContextTokens: 100_000,
    nudgeContextFraction: 0.5,
  });

  // The warning threshold sits below the floor: no band, so nothing compacts
  // and nothing nudges, rather than "always nudge".
  assert.strictEqual(Option.getOrThrow(resolveThresholds(settings, 1_000_000)).inverted, true);
  assert.strictEqual(bandOf({ tokens: 900_000, contextWindow: 1_000_000 }, settings), "unknown");
});

it("usage at exactly the warning threshold is in the warning band", () => {
  const settings = values({ nudgeContextTokens: 450_000, nudgeContextFraction: 0.7 });

  assert.strictEqual(
    bandOf({ tokens: 450_000, contextWindow: 1_000_000 }, settings),
    "at-or-above-nudge",
  );
});

it("usage between the floor and the warning threshold is in the middle band", () => {
  const settings = values({ minContextTokens: 100_000, nudgeContextTokens: 450_000 });

  assert.strictEqual(bandOf({ tokens: 100_000, contextWindow: 1_000_000 }, settings), "between");
  assert.strictEqual(bandOf({ tokens: 449_999, contextWindow: 1_000_000 }, settings), "between");
  assert.strictEqual(bandOf({ tokens: 99_999, contextWindow: 1_000_000 }, settings), "below-floor");
});
