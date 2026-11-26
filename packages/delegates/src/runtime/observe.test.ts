import { assert, it } from "@effect/vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { endOf, sinkObserver } from "./observe.ts";

it("a permanent source failure folds to failed with its message", () => {
  assert.deepStrictEqual(endOf({ kind: "failed", error: new Error("boom") }), {
    kind: "failed",
    reason: "boom",
  });
  assert.deepStrictEqual(endOf({ kind: "listener_error", error: new Error("listener") }), {
    kind: "failed",
    reason: "listener",
  });
  assert.deepStrictEqual(endOf({ kind: "failed", error: "plain text" }), {
    kind: "failed",
    reason: "plain text",
  });
});

it("a retirement folds to ended, whatever retired the watch", () => {
  for (const kind of ["stopped", "aborted", "ended"] as const) {
    assert.deepStrictEqual(endOf({ kind }), { kind: "ended" });
  }
});

it("the observer forwards a value and drops a recoverable failure", () => {
  const values: string[] = [];
  const observer = sinkObserver<string>({
    advance: (value) => values.push(value),
    end: () => assert.fail("the sink ended before the watch did"),
  });

  observer.advance({ kind: "value", value: "one", ops: [], retired: false }, BACKGROUND_CONTEXT);
  observer.advance({ kind: "failed", error: new Error("later") }, BACKGROUND_CONTEXT);

  assert.deepStrictEqual(values, ["one"]);
});

it("the observer ends the sink with the folded kind and reason", () => {
  const ends: Array<{ readonly kind: string; readonly reason?: string }> = [];
  const observer = sinkObserver<string>({
    advance: () => assert.fail("an end must not advance the sink"),
    end: (kind, reason) => ends.push({ kind, ...(reason === undefined ? {} : { reason }) }),
  });

  observer.end({ kind: "failed", error: new Error("boom") });
  observer.end({ kind: "stopped" });

  assert.deepStrictEqual(ends, [{ kind: "failed", reason: "boom" }, { kind: "ended" }]);
});
