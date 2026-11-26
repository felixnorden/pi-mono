import { assert, it } from "@effect/vitest";
import {
  glyphCollisions,
  glyphLetterViolations,
  glyphWidthViolations,
} from "../test-support/glyph-laws.ts";

it("every ascii glyph is distinct across the whole table", () => {
  // Act/Assert: the law reports the first colliding pair by slot and value.
  assert.deepStrictEqual(glyphCollisions(), []);
});

it("every ascii glyph is exactly one terminal column and one code point", () => {
  assert.deepStrictEqual(glyphWidthViolations(), []);
});

it("the ascii table contains no non-vim letter stand-ins", () => {
  assert.deepStrictEqual(glyphLetterViolations(), []);
});
