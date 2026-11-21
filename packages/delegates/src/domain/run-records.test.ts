import { it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { attemptListArbitrary } from "../../test-support/arbitraries.ts";
import assert from "node:assert/strict";
import { nextAttempt } from "./run-records.ts";

it.prop(
  "attempt numbering is the next after every recorded one",
  {
    attempts: attemptListArbitrary,
  },
  ({ attempts }) => {
    const next = nextAttempt(attempts.map((attempt) => ({ attempt })));
    assert.ok(next >= 1);
    const highest = attempts.reduce((value, attempt) => Math.max(value, attempt), 0);
    assert.strictEqual(next, highest + 1);
    for (const attempt of attempts) assert.ok(next > attempt);
    assert.strictEqual(
      nextAttempt([...attempts.map((attempt) => ({ attempt })), { attempt: next }]),
      next + 1,
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("an empty attempt list starts at one", () => {
  assert.strictEqual(nextAttempt([]), 1);
});
