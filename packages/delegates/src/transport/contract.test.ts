/* oxlint-disable effecttsgo/global-json, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/prefer-effect-record -- assertions over plain fixtures; the Effect-native forms add no coverage */
/* oxlint-disable effecttsgo/strict-effect-provide -- the settle delivery case provides the harness and commit doubles this one test needs, and builds no entry point */
import { assert, describe, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Effect, Match, Option, Redacted, Result, Schema } from "effect";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { applyControl } from "../child/control.ts";
import { waitForSettle } from "../child/settle.ts";
import {
  BootstrapFrame,
  CONTRACT_VERSION,
  ControlMessage,
  PublishBatch,
  PublishedRecord,
  ResumeControls,
  SiblingLaunch,
  SpawnIdentity,
} from "./contract.ts";

const decode = <A, I>(schema: Schema.Codec<A, I>, value: unknown) =>
  Schema.decodeResult(schema as Schema.Codec<A, unknown>)(value);

const encode = <A, I>(schema: Schema.Codec<A, I>, value: A) => Schema.encodeResult(schema)(value);

const frame = (apiKey: string): BootstrapFrame => ({
  plan: {
    request: { kind: "single", agent: "scout", task: "inspect the tree" },
    definition: {
      name: "scout",
      role: "explorer",
      prompt: { role: "explore" },
      tools: ["read"],
      extensions: [],
      approval: { gates: [] },
    },
    toolkit: {
      definition: "scout",
      runId: "run-1",
      runTaskId: 7,
      childRunId: "run-1",
      approval: { gates: [] },
      skills: [],
    },
    maxTurns: 40,
    prompt: "explore the tree",
  },
  provider: {
    provider: "demo",
    model: "demo-model",
    apiKey: Redacted.make(apiKey),
  },
  resumeFrom: 3,
  lastAppliedControl: 5,
});

const apiKeyArbitrary = Arbitrary.schema(
  Schema.String.check(Schema.isMinLength(24), Schema.isMaxLength(48)),
);

it.prop(
  "the bootstrap frame round-trips and never stringifies its credential",
  { apiKey: apiKeyArbitrary },
  ({ apiKey }) => {
    const input = frame(apiKey);
    const encoded = encode(BootstrapFrame, input);
    assert.ok(Result.isSuccess(encoded), String(encoded));
    const decoded = decode(BootstrapFrame, encoded.success);
    assert.ok(Result.isSuccess(decoded), String(decoded));
    assert.deepStrictEqual(decoded.success, input);
    assert.ok(!JSON.stringify(input).includes(apiKey));
    assert.ok(!JSON.stringify(input).includes(apiKey.slice(0, 8)));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

const controlSamples: readonly ControlMessage[] = [
  { kind: "steer", id: 1, runId: "run-1", requestId: "c-1", message: "narrow it" },
  { kind: "pause", id: 2, runId: "run-1", requestId: "c-2" },
  { kind: "stop", id: 3, runId: "run-1", requestId: "c-3" },
  {
    kind: "gate",
    id: 4,
    runId: "run-1",
    requestId: "c-4",
    gate: "vault-access",
    decision: "approve",
  },
  { kind: "answer", id: 5, runId: "run-1", requestId: "c-5", askId: "a-1", answer: "staging" },
  { kind: "decline", id: 7, runId: "run-1", requestId: "c-7", askId: "a-1" },
  {
    kind: "settle",
    id: 6,
    runId: "run-1",
    requestId: "c-6",
    settledRunId: "run-2",
    sequence: 9,
    outcome: { status: "answered", answer: "hello" },
  },
];

const kindOf = (message: ControlMessage): string =>
  Match.value(message).pipe(
    Match.discriminators("kind")({
      steer: () => "steer",
      pause: () => "pause",
      stop: () => "stop",
      gate: () => "gate",
      answer: () => "answer",
      decline: () => "decline",
      settle: () => "settle",
    }),
    Match.exhaustive,
  );

it("every control message decodes to its own arm", () => {
  for (const sample of controlSamples) {
    const decoded = decode(ControlMessage, sample);
    assert.ok(Result.isSuccess(decoded), `${sample.kind}: ${String(decoded)}`);
    assert.strictEqual(kindOf(decoded.success), sample.kind);
  }
});

const publishedSamples: readonly PublishedRecord[] = [
  { kind: "state", runId: "run-1", sequence: 1, at: 10, status: "running" },
  { kind: "heartbeat", runId: "run-1", sequence: 2, at: 11 },
  { kind: "log", runId: "run-1", sequence: 3, at: 12, level: "info", code: "child.boot" },
  { kind: "usage", runId: "run-1", sequence: 4, at: 13, input: 1, output: 2, cost: 0.5 },
  {
    kind: "gate",
    runId: "run-1",
    sequence: 5,
    at: 14,
    gate: "vault-access",
    requestedAt: 14,
    deadline: 100,
    childRunIds: [],
  },
  {
    kind: "request",
    runId: "run-1",
    sequence: 6,
    at: 15,
    requestId: "a-1",
    questions: "[]",
    requestedAt: 15,
    deadline: 100,
  },
  {
    kind: "controlApplied",
    runId: "run-1",
    sequence: 7,
    at: 16,
    controlId: 2,
    requestId: "c-2",
  },
];

it("a published record keeps its kind and sequence, and there are exactly seven kinds", () => {
  assert.strictEqual(new Set(publishedSamples.map((sample) => sample.kind)).size, 7);
  for (const sample of publishedSamples) {
    const decoded = decode(PublishedRecord, sample);
    assert.ok(Result.isSuccess(decoded), `${sample.kind}: ${String(decoded)}`);
    assert.strictEqual(decoded.success.sequence, sample.sequence);
    assert.strictEqual(decoded.success.kind, sample.kind);
  }
  assert.ok(Result.isFailure(decode(PublishedRecord, { kind: "absent" })));
});

it("a terminal state record carries the run's result or its fault text", () => {
  const answered = decode(PublishedRecord, {
    kind: "state",
    runId: "run-1",
    sequence: 8,
    at: 17,
    status: "answered",
    outcome: { status: "answered", answer: "hello" },
  });
  assert.ok(Result.isSuccess(answered));
  assert.strictEqual(
    answered.success.kind === "state" ? answered.success.outcome?.status : undefined,
    "answered",
  );

  const failed = decode(PublishedRecord, {
    kind: "state",
    runId: "run-1",
    sequence: 9,
    at: 18,
    status: "failed",
    diagnostic: "the child faulted",
  });
  assert.ok(Result.isSuccess(failed));
  // A live state carries neither field, so an older child still decodes.
  assert.ok(
    Result.isSuccess(
      decode(PublishedRecord, {
        kind: "state",
        runId: "run-1",
        sequence: 10,
        at: 19,
        status: "running",
      }),
    ),
  );
});

it("a refusal crosses as a value after the transport succeeded", () => {
  const refusal = { code: "not_workflow", detail: "only a workflow run may launch" };
  const decoded = decode(
    Schema.Result(Schema.String, Schema.Struct({ code: Schema.String, detail: Schema.String })),
    Result.fail(refusal),
  );
  assert.ok(Result.isSuccess(decoded), String(decoded));
  assert.ok(Result.isFailure(decoded.success));
  assert.deepStrictEqual(decoded.success.failure, refusal);
});

describe("every call payload carries the run id and the generation token", () => {
  const cases: readonly {
    readonly name: string;
    readonly schema: Schema.Codec<unknown, unknown>;
    readonly value: Readonly<Record<string, unknown>>;
  }[] = [
    {
      name: "spawn identity",
      schema: SpawnIdentity,
      value: {
        version: CONTRACT_VERSION,
        runId: "run-1",
        sessionId: "s-1",
        token: "token-1",
        cwd: "/tmp",
        storePath: "/tmp/run.sqlite",
        lockPath: "/tmp/run.sqlite.lock",
      },
    },
    {
      name: "publish batch",
      schema: PublishBatch,
      value: { runId: "run-1", token: "token-1", records: [] },
    },
    {
      name: "sibling launch",
      schema: SiblingLaunch,
      value: {
        runId: "run-1",
        token: "token-1",
        request: { kind: "single", agent: "scout", task: "inspect" },
        host: { model: { provider: "demo", modelId: "m" }, thinkingLevel: "low" },
      },
    },
    {
      name: "control subscribe",
      schema: ResumeControls,
      value: { runId: "run-1", token: "token-1", from: 2 },
    },
  ];

  it("each payload decodes with both fields", () => {
    for (const sample of cases) {
      const decoded = decode(sample.schema, sample.value);
      assert.ok(Result.isSuccess(decoded), String(decoded));
    }
  });

  it("each payload is refused with either field missing", () => {
    for (const sample of cases) {
      for (const field of ["runId", "token"] as const) {
        const rest = Object.fromEntries(
          Object.entries(sample.value).filter(([key]) => key !== field),
        );
        const decoded = decode(sample.schema, rest);
        assert.ok(Result.isFailure(decoded), `${sample.name} without ${field} decoded`);
      }
    }
  });
});

it.effect(
  "a repeated settle delivery answers duplicate when the same run and sequence arrive twice",
  () => {
    const fake = fakeDocRuntime({ signalResult: "duplicate" });
    const message: ControlMessage = {
      kind: "settle",
      id: 6,
      runId: "run-1",
      requestId: "settle:run-2:9",
      settledRunId: "run-2",
      sequence: 9,
      outcome: { status: "answered", answer: "hello" },
    };
    return Effect.gen(function* () {
      // The waiting task parks on the sibling's run id before the delivery arrives.
      const parked = yield* waitForSettle(fake.runtime, { siblingRunId: "run-2", taskId: 7 });
      assert.ok(Option.isNone(parked));

      const first = yield* applyControl(message, fake.runtime);
      const second = yield* applyControl(message, fake.runtime);
      assert.strictEqual(first, "duplicate");
      assert.strictEqual(second, "duplicate");

      // One signal: the second delivery finds the committed outcome and re-commits nothing.
      assert.deepStrictEqual(fake.signals(), [{ taskId: 7, key: "run-2" }]);
    }).pipe(Effect.provide(fake.services));
  },
);
