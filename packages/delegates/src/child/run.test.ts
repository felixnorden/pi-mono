/* oxlint-disable effecttsgo/unsafe-effect-type-assertion -- the fixtures are task records as the store writes them, which no public constructor builds */
import { assert, it } from "@effect/vitest";
import { Redacted } from "effect";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import type { BootstrapFrame } from "../transport/contract.ts";
import { lifecycleOf, openingInput, terminalPublishOf } from "./run.ts";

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

/** A frame whose definition names no model, as a preset's copy does. */
const frame = (definitionModel?: {
  readonly provider: string;
  readonly modelId: string;
}): BootstrapFrame => ({
  plan: {
    request: { kind: "single", agent: "scout", task: "inspect" },
    definition: {
      name: "scout",
      role: "explorer",
      prompt: { role: "explore" },
      tools: ["read"],
      extensions: [],
      approval: { gates: [] },
      ...(definitionModel === undefined ? {} : { model: definitionModel }),
    },
    toolkit: {
      definition: "scout",
      runId: "run-1",
      runTaskId: 1,
      childRunId: "run-1",
      approval: { gates: [] },
      skills: [],
    },
    maxTurns: 40,
    prompt: "inspect",
    policy: EMPTY_POLICY,
  },
  provider: { provider: "demo", model: "demo-1", apiKey: Redacted.make("test-key") },
  policy: EMPTY_POLICY,
  skills: [],
  resumeFrom: 0,
  lastAppliedControl: 0,
});

it("the child's opening input fills the frame's model into its definition", () => {
  const input = openingInput(frame(), "run-1");
  // A host launch fills the definition's model; a child that skips it settles
  // `no_model` and never answers, so the fill is pinned here.
  assert.deepStrictEqual(input.definition.model, { provider: "demo", modelId: "demo-1" });
  assert.deepStrictEqual(input.host.model, { provider: "demo", modelId: "demo-1" });
  assert.strictEqual(input.definition.thinkingLevel, "off");
  assert.strictEqual(input.runId, "run-1");
});

it("a definition's own model wins over the frame's", () => {
  const input = openingInput(frame({ provider: "own", modelId: "own-1" }), "run-1");
  assert.deepStrictEqual(input.definition.model, { provider: "own", modelId: "own-1" });
});
