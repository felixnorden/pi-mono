import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { PROPERTY_RUNS, themeDouble } from "@ftrdotdev/pi-test-kit";
import { barArbitrary, barPairArbitrary } from "../../test-support/generators.ts";
import type { IconMode } from "../config.ts";
import { resolveGlyphs } from "../icons.ts";
import { renderBar, renderContextBar, renderRuntimeSegment } from "./render-helpers.ts";

// Identity theme: styling is a no-op so assertions read the plain text.
const theme = themeDouble();

it("renderBar fills by rounded percentage in ascii and nerd", () => {
  assert.strictEqual(renderBar(theme, 50, 10, "ascii"), "[▮▮▮▮▮▯▯▯▯▯]");
  assert.strictEqual(renderBar(theme, 0, 4, "nerd"), "[░░░░]");
  assert.strictEqual(renderBar(theme, 100, 4, "ascii"), "[▮▮▮▮]");
  assert.strictEqual(renderBar(theme, 150, 4, "ascii"), "[▮▮▮▮]");
});

it("renderRuntimeSegment joins every runtime with a dim separator", () => {
  assert.strictEqual(renderRuntimeSegment(theme, [], "ascii"), "");
  assert.strictEqual(
    renderRuntimeSegment(theme, [{ name: "nodejs", version: "1.2.3" }, { name: "rust" }], "ascii"),
    "node 1.2.3 · rs",
  );
});

it("renders context occupancy as tokens over window", () => {
  const usage = { tokens: 100_000, contextWindow: 200_000, percent: 50 } as never;
  assert.strictEqual(renderContextBar(theme, usage, resolveGlyphs("ascii")), "◧ 100k/200k");
  assert.strictEqual(
    renderContextBar(
      theme,
      { tokens: 0, contextWindow: 200_000, percent: 0 } as never,
      resolveGlyphs("ascii"),
    ),
    "◧ 0/200k",
  );
  // Unknown tokens after compaction must read as unknown, not as zero.
  assert.strictEqual(
    renderContextBar(
      theme,
      { tokens: null, contextWindow: 200_000, percent: null } as never,
      resolveGlyphs("ascii"),
    ),
    "◧ —/200k",
  );
  assert.strictEqual(
    renderContextBar(
      theme,
      { tokens: 0, contextWindow: 0, percent: 0 } as never,
      resolveGlyphs("ascii"),
    ),
    "",
  );
});

/** The cells between the dim brackets; the identity theme leaves them plain. */
const barBody = (rendered: string): string => EffectString.slice(rendered, 1, -1);

/** Cells of `rendered` that equal the glyph the bar fills with at 100 %. */
const filledCells = (rendered: string, barWidth: number, mode: IconMode): number => {
  const filledGlyph = Array.from(barBody(renderBar(theme, 100, barWidth, mode)))[0];
  return EffectArray.filter(Array.from(barBody(rendered)), (cell) => cell === filledGlyph).length;
};

it.prop(
  "the bar body is exactly bar width columns wide",
  { bar: barArbitrary },
  ({ bar }) => {
    const body = barBody(renderBar(theme, bar.pct, bar.barWidth, bar.mode));
    assert.strictEqual(Array.from(body).length, bar.barWidth);
    const filledGlyph = Array.from(barBody(renderBar(theme, 100, bar.barWidth, bar.mode)))[0];
    const emptyGlyph = Array.from(barBody(renderBar(theme, 0, bar.barWidth, bar.mode)))[0];
    const filled = EffectArray.filter(Array.from(body), (cell) => cell === filledGlyph).length;
    assert.strictEqual(
      body,
      EffectString.repeat(filledGlyph!, filled) +
        EffectString.repeat(emptyGlyph!, bar.barWidth - filled),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "the filled cell count is exact at both endpoints and never decreases as the percentage grows",
  { pair: barPairArbitrary },
  ({ pair }) => {
    const filledAt = (pct: number): number =>
      filledCells(renderBar(theme, pct, pair.barWidth, pair.mode), pair.barWidth, pair.mode);
    assert.strictEqual(filledAt(0), 0);
    assert.strictEqual(filledAt(100), pair.barWidth);
    assert.strictEqual(filledAt(150), pair.barWidth);
    assert.isAtMost(filledAt(pair.left), filledAt(pair.right));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
