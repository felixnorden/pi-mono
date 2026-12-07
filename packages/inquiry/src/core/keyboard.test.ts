import { describe, expect, it } from "vitest";
import { Result, Schema } from "effect";
import { KeyEvent, KeyEventSchema } from "./keyboard.ts";

/** The decoded value; a schema failure throws, as the sync decoder did. */
const decodeOrThrow = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeResult(schema);
  return (input: S["Encoded"]): S["Type"] => Result.getOrThrow(decode(input));
};

describe("KeyEvent", () => {
  it("exports a canonical singleton for every tag-only variant", () => {
    const events = [
      KeyEvent.up,
      KeyEvent.down,
      KeyEvent.left,
      KeyEvent.right,
      KeyEvent.tab,
      KeyEvent.shiftTab,
      KeyEvent.enter,
      KeyEvent.shiftEnter,
      KeyEvent.escape,
      KeyEvent.backspace,
      KeyEvent.delete,
      KeyEvent.home,
      KeyEvent.end,
    ];
    expect(events).toHaveLength(13);
    expect(new Set(events).size).toBe(13); // distinct instances
    // each singleton survives a decode round-trip
    for (const event of events) {
      expect(decodeOrThrow(KeyEventSchema)(event)).toEqual(event);
    }
  });

  it("builds data-carrying variants through the char and paste factories", () => {
    const typed = KeyEvent.char("a");
    const pasted = KeyEvent.paste("hello\nworld");
    expect(typed).toEqual({ _tag: "char", char: "a" });
    expect(pasted).toEqual({ _tag: "paste", text: "hello\nworld" });
    expect(decodeOrThrow(KeyEventSchema)(typed)).toEqual(typed);
    expect(decodeOrThrow(KeyEventSchema)(pasted)).toEqual(pasted);
  });

  it("rejects unknown tags and missing payloads", () => {
    expect(Result.isFailure(Schema.decodeUnknownResult(KeyEventSchema)({ _tag: "nope" }))).toBe(
      true,
    );
    expect(Result.isFailure(Schema.decodeUnknownResult(KeyEventSchema)({ _tag: "char" }))).toBe(
      true,
    );
    expect(Result.isFailure(Schema.decodeUnknownResult(KeyEventSchema)({ _tag: "paste" }))).toBe(
      true,
    );
  });
});
