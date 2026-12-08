import { assert, it } from "@effect/vitest";
import { String as EffectString } from "effect";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { frameOptionsArbitrary } from "../../test-support/generators.ts";
import { buildBoxFrame, composeBorderLine } from "./box-frame.ts";

const compose = (
  frame: NonNullable<ReturnType<typeof buildBoxFrame>>,
  kind: "top" | "bottom" = "top",
) => composeBorderLine(frame, kind);

it("defaults to the decorative ───── tail", () => {
  const frame = buildBoxFrame(20, { label: "hi", labelWidth: 2 })!;
  assert.strictEqual(frame.top.labelPrefix, "─── ");
  assert.strictEqual(frame.top.labelSuffix, " ─────");
  // 4 (─── ) + 2 (label) + 6 ( ─────) = 12 fixed; 18 - 12 = 6 fill dashes.
  assert.strictEqual(compose(frame), `╭─── hi ${EffectString.repeat("─", 11)}╮`);
});

it("honors a custom label suffix", () => {
  const frame = buildBoxFrame(20, { label: "↓ 5 more", labelWidth: 8, labelSuffix: " " })!;
  assert.strictEqual(frame.top.labelPrefix, "─── ");
  assert.strictEqual(frame.top.labelSuffix, " ");
  // 4 + 8 + 1 = 13 fixed; 18 - 13 = 5 fill dashes.
  assert.strictEqual(compose(frame), `╭─── ↓ 5 more ${EffectString.repeat("─", 5)}╮`);
});

it("leaves the bottom border untouched by the label options", () => {
  const frame = buildBoxFrame(20, { label: "hi", labelWidth: 2, labelSuffix: " " })!;
  assert.strictEqual(frame.bottom.left, "╰");
  assert.strictEqual(frame.bottom.right, "╯");
  assert.strictEqual(frame.bottom.fill, EffectString.repeat("─", 18));
});

it("paints the chrome but passes the label through raw", () => {
  const frame = buildBoxFrame(20, { label: "hi", labelWidth: 2 })!;
  const paint = (text: string) => `<${text}>`;
  assert.strictEqual(composeBorderLine(frame, "top", paint), `<╭><─── >hi< ─────><──────><╮>`);
  assert.strictEqual(composeBorderLine(frame, "bottom", paint), `<╰><──────────────────><╯>`);
});

it.prop(
  "the composed top and bottom lines are exactly the requested width",
  { frame: frameOptionsArbitrary },
  ({ frame }) => {
    const built = buildBoxFrame(frame.width, {
      paddingX: frame.paddingX,
      label: frame.label,
      labelSuffix: frame.labelSuffix,
    })!;
    // ASCII label and suffix, one unit per cell, so `.length` is the cell count.
    assert.strictEqual(compose(built, "top").length, frame.width);
    assert.strictEqual(compose(built, "bottom").length, frame.width);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "the content width stays inside the interior",
  { frame: frameOptionsArbitrary },
  ({ frame }) => {
    const built = buildBoxFrame(frame.width, {
      paddingX: frame.paddingX,
      label: frame.label,
      labelSuffix: frame.labelSuffix,
    })!;
    assert.isAtLeast(built.contentWidth, 1);
    assert.isAtMost(built.contentWidth, frame.width - 2);
    assert.strictEqual(built.padLeft.length, frame.paddingX);
    assert.strictEqual(built.padRight.length, frame.paddingX);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "the label is dropped exactly when the fixed chrome cannot fit",
  { frame: frameOptionsArbitrary },
  ({ frame }) => {
    const built = buildBoxFrame(frame.width, {
      paddingX: frame.paddingX,
      label: frame.label,
      labelSuffix: frame.labelSuffix,
    })!;
    // The chrome fits when the minimum label width is met and the corners plus
    // the decorative runs leave room inside the rails.
    const fits =
      frame.width >= 8 && 4 + frame.label.length + frame.labelSuffix.length <= frame.width - 2;
    assert.strictEqual(built.top.label === null, !fits);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
