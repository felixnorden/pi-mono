// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { Nudger, NudgerLayer, type Nudge, type NudgeInput } from "./nudge.ts";

/** Build a fresh nudger and run one plan, or two with `twice`. */
const plan = (
  input: NudgeInput,
  twice = false,
): Effect.Effect<ReadonlyArray<Option.Option<Nudge>>> =>
  Effect.gen(function* () {
    const nudger = yield* Nudger;
    const first = yield* nudger.plan(input);
    if (!twice) return [first];
    return [first, yield* nudger.plan(input)];
  }).pipe(Effect.provide(NudgerLayer));

it.effect("a fresh key returns one nudge with message and notice text", () =>
  Effect.gen(function* () {
    const [nudge] = yield* plan({
      markerRef: "Work:2",
      band: "at-or-above-nudge",
      groupOrdinal: 1,
      openRefs: ["Work:2", "Work:3"],
      percent: 78,
    });
    assert.isTrue(Option.isSome(nudge!));
    const delivered = Option.getOrThrow(nudge!);
    assert.strictEqual(
      delivered.message,
      "The context is at 78% and group ‹1› still has 2 open items: #2, #3; nothing was compacted. Finish them, or clear the group edges with groups: [], before the window fills.",
    );
    assert.strictEqual(delivered.notice, "Context at 78% — group ‹1› has 2 items left.");
  }),
);

it.effect("the message names the groups field instead of a blocking action", () =>
  Effect.gen(function* () {
    const [nudge] = yield* plan({
      markerRef: "Work:1",
      band: "at-or-above-nudge",
      groupOrdinal: 1,
      openRefs: ["Work:1"],
      percent: 91,
    });
    const delivered = Option.getOrThrow(nudge!);
    assert.include(delivered.message, "groups: []");
    assert.notInclude(delivered.message, "block");
  }),
);

it.effect("a second plan with the same marker ref and band returns null", () =>
  Effect.gen(function* () {
    const [first, second] = yield* plan(
      {
        markerRef: "Work:2",
        band: "at-or-above-nudge",
        groupOrdinal: 1,
        openRefs: ["Work:2", "Work:3"],
        percent: 78,
      },
      true,
    );
    assert.isTrue(Option.isSome(first!));
    assert.isTrue(Option.isNone(second!));
  }),
);

it.effect("a changed marker re-arms the nudge", () =>
  Effect.gen(function* () {
    const results = yield* Effect.gen(function* () {
      const nudger = yield* Nudger;
      const first = yield* nudger.plan({
        markerRef: "Work:2",
        band: "at-or-above-nudge",
        groupOrdinal: 1,
        openRefs: ["Work:2"],
        percent: 78,
      });
      const second = yield* nudger.plan({
        markerRef: "Work:3",
        band: "at-or-above-nudge",
        groupOrdinal: 1,
        openRefs: ["Work:3"],
        percent: 78,
      });
      return [first, second];
    }).pipe(Effect.provide(NudgerLayer));
    assert.isTrue(Option.isSome(results[0]!));
    assert.isTrue(Option.isSome(results[1]!));
  }),
);

it.effect("the same marker and band stay suppressed even as the count and percent move", () =>
  Effect.gen(function* () {
    const results = yield* Effect.gen(function* () {
      const nudger = yield* Nudger;
      const first = yield* nudger.plan({
        markerRef: "Work:2",
        band: "at-or-above-nudge",
        groupOrdinal: 1,
        openRefs: ["Work:2"],
        percent: 78,
      });
      const second = yield* nudger.plan({
        markerRef: "Work:2",
        band: "at-or-above-nudge",
        groupOrdinal: 1,
        openRefs: ["Work:2", "Work:3"],
        percent: 91,
      });
      return [first, second];
    }).pipe(Effect.provide(NudgerLayer));
    assert.isTrue(Option.isSome(results[0]!));
    assert.isTrue(Option.isNone(results[1]!));
  }),
);

it.effect("the message names the open refs and the notice the count", () =>
  Effect.gen(function* () {
    const [nudge] = yield* plan({
      markerRef: "Work:1",
      band: "at-or-above-nudge",
      groupOrdinal: 3,
      openRefs: ["Work:1", "Work:2", "Work:4"],
      percent: 91,
    });
    const delivered = Option.getOrThrow(nudge!);
    assert.include(delivered.message, "group ‹3› still has 3 open items: #1, #2, #4");
    assert.include(delivered.message, "nothing was compacted");
    assert.strictEqual(delivered.notice, "Context at 91% — group ‹3› has 3 items left.");
  }),
);
