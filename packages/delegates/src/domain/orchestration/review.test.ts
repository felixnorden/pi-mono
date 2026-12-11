/* oxlint-disable effecttsgo/prefer-effect-array -- the property corpora keep their plain fixtures */
import { assert, it } from "@effect/vitest";
import { String as EffectString } from "effect";
import { renderStatusText } from "../../extension/tools.ts";
import { viewOfRow } from "../view.ts";
import {
  aggregate,
  parseDisposition,
  reviewRecord,
  reviewRow,
  type Disposition as DispositionType,
} from "./review.ts";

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

it("the aggregate and both reviewer rows reach the status view when every row has a disposition", () => {
  // The group's terminal write parses each member's answer with `reviewRow` and
  // rolls the rows up with `reviewRecord`; the surface prints that record.
  const rows = [
    reviewRow({ child: 0, runId: "run-1:child:0", answer: '{"disposition":"accepted"}' }),
    reviewRow({
      child: 1,
      runId: "run-1:child:1",
      answer: '{"disposition":"changes_requested","note":"tighten the intro"}',
    }),
  ];
  const record = reviewRecord("run-1", rows);
  assert.strictEqual(record.aggregate, "changes_requested");

  const text = renderStatusText({
    runs: [
      viewOfRow({
        runId: "run-1",
        definition: "review",
        mode: "review",
        lane: "review",
        status: "answered",
        answer: record.aggregate,
        feedCursor: 1,
        appliedControl: 0,
        createdAt: 1,
        updatedAt: 2,
        terminalAt: 2,
      }),
    ],
    lanes: [],
    gates: [],
    requests: [],
    reviews: [record],
  });

  assert.ok(EffectString.includes(text, "review run-1 changes_requested"), text);
  assert.ok(EffectString.includes(text, "reviewer 0 run-1:child:0 accepted"), text);
  assert.ok(
    EffectString.includes(text, "reviewer 1 run-1:child:1 changes_requested: tighten the intro"),
    text,
  );
});
