import { assert, describe, it } from "@effect/vitest";
import { String as EffectString } from "effect";
import { BootFailed, crashDetailOf, describeFailure } from "./main.ts";
import { DETAIL_LIMIT } from "../runtime/log.ts";

describe("the child's crash line", () => {
  it("names a tagged error's own detail, which its empty message would drop", () => {
    const failed = BootFailed.make({ detail: "lock failed", exitCode: 1 });

    assert.strictEqual(failed.message, "", "the message is empty, so the field is the only text");
    assert.strictEqual(describeFailure(failed), "BootFailed: lock failed");
  });

  it("names an ordinary error's message", () => {
    assert.strictEqual(describeFailure(new TypeError("sock closed")), "TypeError: sock closed");
  });

  it("carries a value that is not an error at all", () => {
    assert.strictEqual(describeFailure("refused"), "refused");
  });

  it("passes a short reason through untouched, which is every real boot failure", () => {
    const short = BootFailed.make({ detail: "lock failed", exitCode: 1 });

    assert.strictEqual(crashDetailOf(short), "BootFailed: lock failed");
  });

  it("names an empty cause rather than logging an empty detail", () => {
    assert.strictEqual(crashDetailOf(""), "(no detail)");
  });

  it("bounds the logged detail the way every other detail field is bounded", () => {
    const long = new Error(`${EffectString.repeat("h", 300)}tail-marker`);
    const detail = crashDetailOf(long);

    assert.isAtMost(detail.length, DETAIL_LIMIT, "the line stays inside the documented bound");
    assert.ok(
      EffectString.startsWith(detail, "Error: hhh"),
      "the head survives, which names the status",
    );
    assert.ok(
      EffectString.endsWith(detail, "tail-marker"),
      "the tail survives, which names the cause",
    );
    assert.ok(EffectString.includes(detail, "..."), "the elision marks what was dropped");
  });
});
