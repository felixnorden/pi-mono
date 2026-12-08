import { assert, describe, expect, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  cursorSeedArbitrary,
  editorInputArbitrary,
  pasteTextArbitrary,
  permittedTextArbitrary,
  singleCodePointArbitrary,
  stepsArbitrary,
} from "../../test-support/generators.ts";
import {
  editorBackspace,
  editorDelete,
  editorFromText,
  editorInsert,
  editorMoveEnd,
  editorMoveHome,
  editorMoveLeft,
  editorMoveRight,
  emptyEditor,
  sanitizePaste,
} from "./editor.ts";
import { Array as EffectArray, Option, String as EffectString } from "effect";

describe("editorFromText", () => {
  it("places the cursor at the end of the text", () => {
    expect(editorFromText("hey")).toEqual({ text: "hey", cursor: 3 });
    expect(editorFromText("a\nb")).toEqual({ text: "a\nb", cursor: 3 });
  });

  it("counts code points, not UTF-16 units", () => {
    expect(editorFromText("😀").cursor).toBe(1);
  });
});

describe("editorInsert", () => {
  it("inserts into an empty editor", () => {
    const s = editorInsert(emptyEditor(), "ab");
    expect(s.text).toBe("ab");
    expect(s.cursor).toBe(2);
  });
});

describe("editorBackspace", () => {
  it("deletes the character before the cursor", () => {
    const s = editorBackspace(editorInsert(emptyEditor(), "abc"));
    expect(s.text).toBe("ab");
    expect(s.cursor).toBe(2);
  });
});

describe("editorDelete", () => {
  it("deletes the character at the cursor", () => {
    const s = editorDelete(editorMoveHome(editorInsert(emptyEditor(), "abc")));
    expect(s.text).toBe("bc");
    expect(s.cursor).toBe(0);
  });

  it("is a no-op at the end", () => {
    const s = editorDelete({ text: "ab", cursor: 2 });
    expect(s.text).toBe("ab");
  });
});

describe("editor movement", () => {
  it("moves left and right", () => {
    const base = editorInsert(emptyEditor(), "abc");
    expect(editorMoveLeft(base).cursor).toBe(2);
    expect(editorMoveRight(emptyEditor()).cursor).toBe(0);
  });

  it("moves by code points", () => {
    const base = editorInsert(emptyEditor(), "😀a");
    expect(editorMoveLeft(base).cursor).toBe(1);
    expect(editorMoveRight(editorMoveLeft(base)).cursor).toBe(2);
  });

  it("jumps home and end", () => {
    const base = { text: "abc", cursor: 1 };
    expect(editorMoveHome(base).cursor).toBe(0);
    expect(editorMoveEnd(base).cursor).toBe(3);
  });
});

describe("sanitizePaste", () => {
  it("expands tabs to four spaces", () => {
    expect(sanitizePaste("a\tb")).toBe("a    b");
  });

  it("keeps newlines and printable characters", () => {
    expect(sanitizePaste("line1\nline2 😀")).toBe("line1\nline2 😀");
  });
});

it.prop(
  "the cursor stays within the code point count after any edit",
  { text: permittedTextArbitrary, input: editorInputArbitrary },
  ({ text, input }) => {
    const edits = [
      editorInsert(editorFromText(text), input),
      editorDelete(editorFromText(text)),
      editorBackspace(editorFromText(text)),
    ];
    for (const state of edits) {
      assert.isAtLeast(state.cursor, 0);
      assert.isAtMost(state.cursor, Array.from(state.text).length);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "backspace after inserting at the end returns the original text",
  { text: permittedTextArbitrary, input: singleCodePointArbitrary },
  ({ text, input }) => {
    assert.strictEqual(editorBackspace(editorInsert(editorFromText(text), input)).text, text);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "insert splices the input at the cursor and advances the cursor by its code point count",
  { text: permittedTextArbitrary, input: editorInputArbitrary, cursorSeed: cursorSeedArbitrary },
  ({ text, input, cursorSeed }) => {
    const chars = Array.from(text);
    const at = cursorSeed % (chars.length + 1);
    const next = editorInsert({ text, cursor: at }, input);
    const inserted = Array.from(input).length;
    assert.strictEqual(Array.from(next.text).length, chars.length + inserted);
    assert.strictEqual(next.cursor, at + inserted);
    assert.strictEqual(
      next.text,
      EffectArray.join(chars.slice(0, at), "") + input + EffectArray.join(chars.slice(at), ""),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "movement clamps at both ends",
  { text: permittedTextArbitrary, steps: stepsArbitrary },
  ({ text, steps }) => {
    const count = Array.from(text).length;
    let left = editorFromText(text);
    let right = { text, cursor: 0 };
    for (let step = 0; step < steps; step += 1) {
      const movedLeft = editorMoveLeft(left);
      assert.strictEqual(movedLeft.cursor, left.cursor === 0 ? 0 : left.cursor - 1);
      left = movedLeft;
      const movedRight = editorMoveRight(right);
      assert.strictEqual(movedRight.cursor, right.cursor === count ? count : right.cursor + 1);
      right = movedRight;
    }
    assert.isAtLeast(left.cursor, 0);
    assert.isAtMost(right.cursor, count);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "sanitizing a paste leaves no carriage return or control character and is idempotent",
  { text: pasteTextArbitrary },
  ({ text }) => {
    const once = sanitizePaste(text);
    assert.strictEqual(sanitizePaste(once), once);
    assert(!EffectString.includes(once, "\r"));
    for (const character of once) {
      const codePoint = Option.getOrElse(EffectString.codePointAt(character, 0), () => 0);
      assert(codePoint === 0x0a || codePoint >= 0x20);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
