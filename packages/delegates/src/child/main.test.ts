import { assert, describe, it } from "@effect/vitest";
import { BootFailed, describeFailure } from "./main.ts";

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
});
