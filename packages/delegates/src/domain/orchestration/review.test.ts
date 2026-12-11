/* oxlint-disable effecttsgo/prefer-effect-array -- the property corpora keep their plain fixtures */
import { assert, it } from "@effect/vitest";
import { aggregate, parseDisposition, type Disposition as DispositionType } from "./review.ts";

const cases: ReadonlyArray<readonly [readonly DispositionType[], DispositionType]> = [
  [["rejected", "accepted"], "rejected"],
  [["changes_requested", "accepted"], "changes_requested"],
  [["inconclusive", "accepted"], "inconclusive"],
  [["accepted", "accepted"], "accepted"],
];

it.each(cases)("aggregation follows the policy order: %j", (dispositions, expected) => {
  assert.strictEqual(aggregate(dispositions), expected);
});

it("ignores a disposition object followed by trailing prose", () => {
  assert.strictEqual(parseDisposition('{"disposition":"accepted"}\nthanks for reading'), undefined);
});

it("chooses the last valid object after prose with two objects", () => {
  const answer =
    'First I thought {"disposition":"inconclusive"}; then I decided ' +
    '{"disposition":"changes_requested","note":"fix it"}';
  assert.deepStrictEqual(parseDisposition(answer), {
    disposition: "changes_requested",
    note: "fix it",
  });
});
