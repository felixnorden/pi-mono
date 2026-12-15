import { assert, it } from "@effect/vitest";
import { Result, Schema, String as EffectString } from "effect";
import {
  decodeInlineDefinition,
  DefinitionFieldNotAllowed,
  InlineDefinition,
} from "./definitions.ts";
import { ControlRequest } from "./orchestration/control.ts";
import { FanoutRequest } from "./orchestration/launch.ts";
import { ReviewRequest, SingleRequest } from "./orchestration/launch.ts";
import { ChildView, LaneView, RunView, SessionView } from "./view.ts";

/** The decoded value; a schema failure throws, as the sync decoder did. */
const decodeOrThrow = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeResult(schema);
  return (input: S["Encoded"]): S["Type"] => Result.getOrThrow(decode(input));
};

it("the request shapes decode their wire values", () => {
  assert.deepStrictEqual(
    decodeOrThrow(SingleRequest)({ kind: "single", agent: "scout", task: "look" }),
    {
      kind: "single",
      agent: "scout",
      task: "look",
    },
  );
  assert.deepStrictEqual(
    decodeOrThrow(FanoutRequest)({
      kind: "fanout",
      lane: "review",
      agents: [{ agent: "scout", task: "look" }],
      policy: "failFast",
    }),
    {
      kind: "fanout",
      lane: "review",
      agents: [{ agent: "scout", task: "look" }],
      policy: "failFast",
    },
  );
  assert.deepStrictEqual(
    decodeOrThrow(ReviewRequest)({
      kind: "review",
      task: "review",
      reviewers: [{ agent: "reviewer" }],
    }),
    { kind: "review", task: "review", reviewers: [{ agent: "reviewer" }] },
  );
  assert.deepStrictEqual(
    decodeOrThrow(ControlRequest)({ action: "steer", run: "r-1", message: "go on" }),
    { action: "steer", run: "r-1", message: "go on" },
  );
  assert.deepStrictEqual(
    decodeOrThrow(ControlRequest)({ action: "approve", run: "r-1", gate: "deploy" }),
    { action: "approve", run: "r-1", gate: "deploy" },
  );
});

it("the view shapes decode their values", () => {
  const child = decodeOrThrow(ChildView)({
    child: 0,
    runId: "r-1",
    conversationId: null,
    taskId: null,
    agent: "scout",
    status: "answered",
    answer: "done",
    durationMs: 3_000,
    maxTurns: null,
    failure: null,
  });
  const lane = decodeOrThrow(LaneView)({
    name: "default",
    running: 0,
    queued: 0,
    answered: 1,
  });
  const run = decodeOrThrow(RunView)({
    runId: "r-1",
    definition: "scout",
    mode: "single",
    lane: "default",
    conversationId: null,
    taskId: null,
    status: "answered",
    answer: "done",
    durationMs: 3_000,
    execution: "wait",
    maxTurns: null,
    failure: null,
    children: [child],
    missing: [],
    gates: [],
    requests: [],
    diagnostic: null,
  });
  assert.deepStrictEqual(
    decodeOrThrow(SessionView)({
      runs: [run],
      lanes: [lane],
      gates: [],
      requests: [],
      reviews: [],
    }),
    { runs: [run], lanes: [lane], gates: [], requests: [], reviews: [] },
  );
});

it("an inline definition decodes as part of a single request", () => {
  const definition = decodeInlineDefinition({
    name: "custom",
    role: "helper",
    prompt: { role: "help" },
    tools: ["read"],
  });
  assert.deepStrictEqual(
    decodeOrThrow(SingleRequest)({
      kind: "single",
      agent: "custom",
      task: "look",
      definition,
    }),
    { kind: "single", agent: "custom", task: "look", definition },
  );
});

const inlineValue = {
  name: "custom",
  role: "helper",
  prompt: { role: "help" },
  tools: ["read"],
};

it("an inline definition cannot carry extensions, approval or policy", () => {
  const forbidden = [
    ["extensions", ["coding"]],
    ["approval", { gates: [] }],
    ["policy", { paths: { deny: [], allow: [] } }],
  ] as const;
  for (const [field, value] of forbidden) {
    let caught: unknown;
    try {
      decodeInlineDefinition({ ...inlineValue, [field]: value });
    } catch (error) {
      caught = error;
    }
    assert.ok(
      Schema.is(DefinitionFieldNotAllowed)(caught) &&
        caught.field === field &&
        EffectString.includes(caught.message, field),
      `${field} was not refused`,
    );
  }
});

it("an inline definition strips other unknown keys", () => {
  const decoded = decodeInlineDefinition({ ...inlineValue, extra: true, nested: { value: 1 } });
  assert.deepStrictEqual(decoded, inlineValue);
});

it("a valid inline definition carries no extensions or approval", () => {
  const decoded = decodeOrThrow(InlineDefinition)({
    ...inlineValue,
    model: { provider: "stub", modelId: "stub-1" },
    thinkingLevel: "low",
    cwd: "/tmp/work",
  });
  assert.deepStrictEqual(decoded, {
    ...inlineValue,
    model: { provider: "stub", modelId: "stub-1" },
    thinkingLevel: "low",
    cwd: "/tmp/work",
  });
  assert.ok(!("extensions" in decoded));
  assert.ok(!("approval" in decoded));
});

it("an inline definition cannot declare a turn budget", () => {
  let caught: unknown;
  try {
    decodeInlineDefinition({ ...inlineValue, maxTurns: 500 });
  } catch (error) {
    caught = error;
  }
  assert.ok(
    Schema.is(DefinitionFieldNotAllowed)(caught) &&
      caught.field === "maxTurns" &&
      EffectString.includes(caught.message, "maxTurns"),
    "maxTurns was not refused",
  );
});
