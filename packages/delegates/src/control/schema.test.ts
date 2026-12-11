/* oxlint-disable effecttsgo/prefer-effect-string -- the fixtures build colon-bearing request ids, which read plainer as plain strings */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit/vitest";
import { textFrom } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Schema, String as EffectString } from "effect";
import { settleRefOf, settleRequestId } from "./schema.ts";

/** A run id as the plane writes it: a group's colon and hash both reach the request id. */
const runIdArbitrary = textFrom(EffectString.split("abc0189-_:.#", ""), {
  minLength: 1,
  maxLength: 24,
});

const sequenceArbitrary: Arbitrary.Arbitrary<number> = Arbitrary.schema(
  Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
);

it.prop(
  "a settle request id round-trips through the last colon",
  { runId: runIdArbitrary, sequence: sequenceArbitrary },
  ({ runId, sequence }) => {
    const ref = settleRefOf(settleRequestId(runId, sequence));
    assert.ok(ref !== undefined, `${runId} / ${sequence}`);
    assert.strictEqual(ref.settledRunId, runId);
    assert.strictEqual(ref.finishedSequence, sequence);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("a request id without a numeric tail names no settle", () => {
  const cases = ["settle:run-1", "settle:run-1:", "settle::4", "settle:run-1:four", "run-1:4", ""];
  for (const requestId of cases) assert.strictEqual(settleRefOf(requestId), undefined, requestId);
});

it("a fractional or negative tail names no settle", () => {
  // The writer only writes a non-negative integer, so these can never name a row.
  for (const requestId of ["settle:run-1:1.5", "settle:run-1:-1", "settle:run-1:1e3"]) {
    assert.strictEqual(settleRefOf(requestId), undefined, requestId);
  }
});
