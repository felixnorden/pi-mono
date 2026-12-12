/* oxlint-disable effecttsgo/unsafe-effect-type-assertion -- the fixtures are task records as the store writes them, which no public constructor builds */
import { assert, it } from "@effect/vitest";
import { lifecycleOf, terminalPublishOf } from "./run.ts";

/** The record shape the run publishes: read from the function, so it cannot drift. */
type RunTaskRecord = NonNullable<Parameters<typeof terminalPublishOf>[0]>;

/** One committed task record, as the store holds it after the harness settled the task. */
const recordOf = (state: unknown): RunTaskRecord => ({ id: 7, state }) as unknown as RunTaskRecord;

it("a task that faulted publishes the state and the text it faulted on", () => {
  // The live defect this covers: the run task died at submission, wrote this record
  // and committed nothing else, so the plane's row stayed `running` for a dead run.
  const final = terminalPublishOf(
    recordOf({
      status: "terminal",
      outcome: {
        status: "faulted",
        error: { message: "The delegation runtime is not ready; start a session first." },
      },
    }),
  );

  assert.deepStrictEqual(final, {
    status: "failed",
    diagnostic: "The delegation runtime is not ready; start a session first.",
  });
});

it("a task that completed publishes its result as the answer", () => {
  const final = terminalPublishOf(
    recordOf({
      status: "terminal",
      outcome: { status: "completed", result: { status: "answered", answer: "42" } },
    }),
  );

  assert.deepStrictEqual(final, {
    status: "answered",
    outcome: { status: "answered", answer: "42" },
  });
});

it("a live task and a missing record publish nothing", () => {
  assert.strictEqual(terminalPublishOf(recordOf({ status: "running" })), undefined);
  assert.strictEqual(terminalPublishOf(undefined), undefined);
});

it("a wait is a park only when the same commit published a park fact", () => {
  // The harness sleeps on the submissions it owns while a model answers. Calling that
  // a park made the supervisor exit the child in the middle of its turn, and the run
  // was left parked with no child and nothing a person could answer.
  const waiting = { status: "waiting" } as never;
  const sleeping = { status: "sleeping" } as never;

  assert.strictEqual(lifecycleOf(waiting, false), "running");
  assert.strictEqual(lifecycleOf(sleeping, false), "running");
  assert.strictEqual(lifecycleOf(waiting, true), "parked");
  assert.strictEqual(lifecycleOf(sleeping, true), "parked");
  assert.strictEqual(lifecycleOf({ status: "running" } as never, false), "running");
  assert.strictEqual(
    lifecycleOf(
      {
        status: "terminal",
        outcome: { status: "completed", result: { status: "answered", answer: "42" } },
      } as never,
      true,
    ),
    "answered",
  );
});
