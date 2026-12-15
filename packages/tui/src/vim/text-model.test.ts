// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Effect, Layer } from "effect";
import { rangeEndpointsArbitrary, wordCursorArbitrary } from "../../test-support/generators.ts";
import {
  makeRange,
  type VimTextModelShape,
  VimTextModel,
  VimTextModelFromLayer,
} from "./text-model.ts";
import { findWordBackStart, findWordEnd, findWordStart, wordForward } from "./word-motion.ts";

// ---------------------------------------------------------------------------
// Range normalization (binding decision 3)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Word-motion geometry
// ---------------------------------------------------------------------------

it("findWordStart skips the current word and whitespace", () => {
  assert.strictEqual(findWordStart("foo bar", 0), 4);
  assert.strictEqual(findWordStart("foo bar", 4), 7);
  assert.strictEqual(findWordStart("foo", 0), 3);
  assert.strictEqual(findWordStart("", 0), 0);
});

it("findWordBackStart returns the start of the previous word", () => {
  assert.strictEqual(findWordBackStart("foo bar", 4), 0);
  assert.strictEqual(findWordBackStart("foo bar", 7), 4);
  assert.strictEqual(findWordBackStart("foo", 0), 0);
});

it("findWordEnd returns the last character of the word at or after col", () => {
  assert.strictEqual(findWordEnd("foo bar", 0), 2);
  assert.strictEqual(findWordEnd("foo bar", 3), 6);
  assert.strictEqual(findWordEnd("foo bar", 2), 2);
});

it("wordForward composes across lines", () => {
  assert.deepStrictEqual(wordForward(["foo bar", "baz"], { line: 0, col: 0 }), {
    line: 0,
    col: 4,
  });
  // at the end of "bar" there is no further word on line 0 → next line start
  assert.deepStrictEqual(wordForward(["foo bar", "baz"], { line: 0, col: 7 }), {
    line: 1,
    col: 0,
  });
});

// ---------------------------------------------------------------------------
// VimTextModel service tag (house service pattern)
// ---------------------------------------------------------------------------

const noopShape: VimTextModelShape = {
  getText: () => "hello",
  getCursor: () => ({ line: 0, col: 0 }),
  moveCursorTo: () => {},
  getLineCount: () => 1,
  lineLength: () => 5,
  moveWordForward: (from) => from,
  moveWordBackward: (from) => from,
  moveWordEnd: (from) => from,
  moveToLineStart: (c) => c,
  moveToLineEnd: (c) => c,
  deleteRange: () => {},
  yankRange: () => "",
  replaceRange: () => {},
  insertTextAtCursor: () => {},
};

it.effect("VimTextModelFromLayer provides the shape through the service tag", () =>
  Effect.gen(function* () {
    const model = yield* VimTextModel;
    assert.strictEqual(model.getText(), "hello");
  }).pipe(Effect.provide(VimTextModelFromLayer(noopShape) as Layer.Layer<VimTextModel>)),
);

it.prop(
  "makeRange normalizes start and end whatever the endpoint order",
  { endpoints: rangeEndpointsArbitrary },
  ({ endpoints }) => {
    const range = makeRange(endpoints.anchor, endpoints.active);
    const before = (left: { line: number; col: number }, right: { line: number; col: number }) =>
      left.line < right.line || (left.line === right.line && left.col <= right.col);
    assert(before(range.start, range.end));
    const swapped = makeRange(endpoints.active, endpoints.anchor);
    assert.deepStrictEqual(swapped.start, range.start);
    assert.deepStrictEqual(swapped.end, range.end);
    assert.deepStrictEqual(range.anchor, endpoints.anchor);
    assert.deepStrictEqual(range.active, endpoints.active);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "word motion returns an index inside the line",
  { cursor: wordCursorArbitrary },
  ({ cursor }) => {
    const line = cursor.lines[cursor.cursor.line]!;
    for (const index of [
      findWordStart(line, cursor.cursor.col),
      findWordBackStart(line, cursor.cursor.col),
      findWordEnd(line, cursor.cursor.col),
    ]) {
      assert.isAtLeast(index, 0);
      assert.isAtMost(index, line.length);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "wordForward never moves backwards",
  { cursor: wordCursorArbitrary },
  ({ cursor }) => {
    const next = wordForward(cursor.lines, cursor.cursor);
    assert(
      next.line > cursor.cursor.line ||
        (next.line === cursor.cursor.line && next.col >= cursor.cursor.col),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
