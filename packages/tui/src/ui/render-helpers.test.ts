import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { barArbitrary, barPairArbitrary } from "../../test-support/generators.ts";
import { renderBar, renderRuntimeSegment } from "./render-helpers.ts";

// Identity theme: styling is a no-op so assertions read the plain text.
const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

it("renderBar fills by rounded percentage in ascii and unicode", () => {
  assert.strictEqual(renderBar(theme, 50, 10, true), "[#####-----]");
  assert.strictEqual(renderBar(theme, 0, 4, false), "[░░░░]");
  assert.strictEqual(renderBar(theme, 100, 4, true), "[####]");
  assert.strictEqual(renderBar(theme, 150, 4, true), "[####]");
});

it("renderRuntimeSegment joins every runtime with a dim separator", () => {
  assert.strictEqual(renderRuntimeSegment(theme, [], "ascii"), "");
  assert.strictEqual(
    renderRuntimeSegment(theme, [{ name: "nodejs", version: "1.2.3" }, { name: "rust" }], "ascii"),
    "node 1.2.3 · rs",
  );
});

/** The cells between the dim brackets; the identity theme leaves them plain. */
const barBody = (rendered: string): string => rendered.slice(1, -1);

/** Cells of `rendered` that equal the glyph the bar fills with at 100 %. */
const filledCells = (rendered: string, barWidth: number, ascii: boolean): number => {
  const filledGlyph = barBody(renderBar(theme, 100, barWidth, ascii))[0];
  // `.split("")` iterates UTF-16 units, which is what these BMP bar glyphs need.
  return barBody(rendered)
    .split("")
    .filter((cell) => cell === filledGlyph).length;
};

it.prop(
  "the bar body is exactly bar width columns wide",
  { bar: barArbitrary },
  ({ bar }) => {
    const body = barBody(renderBar(theme, bar.pct, bar.barWidth, bar.ascii));
    assert.strictEqual(body.length, bar.barWidth);
    const filledGlyph = barBody(renderBar(theme, 100, bar.barWidth, bar.ascii))[0];
    const emptyGlyph = barBody(renderBar(theme, 0, bar.barWidth, bar.ascii))[0];
    const filled = body.split("").filter((cell) => cell === filledGlyph).length;
    assert.strictEqual(
      body,
      filledGlyph!.repeat(filled) + emptyGlyph!.repeat(bar.barWidth - filled),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "the filled cell count is exact at both endpoints and never decreases as the percentage grows",
  { pair: barPairArbitrary },
  ({ pair }) => {
    const filledAt = (pct: number): number =>
      filledCells(renderBar(theme, pct, pair.barWidth, pair.ascii), pair.barWidth, pair.ascii);
    assert.strictEqual(filledAt(0), 0);
    assert.strictEqual(filledAt(100), pair.barWidth);
    assert.strictEqual(filledAt(150), pair.barWidth);
    assert.isAtMost(filledAt(pair.left), filledAt(pair.right));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
