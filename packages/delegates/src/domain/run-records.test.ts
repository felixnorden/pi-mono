/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { attemptListArbitrary } from "../../test-support/arbitraries.ts";
import { makeTempDir } from "../../test-support/platform.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { openTestSession, runIn } from "../../test-support/seams.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { CommitService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { operationContext } from "../runtime/context.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { presets } from "./definitions.ts";
import { createBoundChild, type BoundToolkit } from "./toolkit.ts";
import {
  announceOrLog,
  nextAttempt,
  recordNoticePending,
  RunDoc,
  type RunInput,
} from "./run-records.ts";
import { Array as EffectArray, Effect } from "effect";

it.prop(
  "attempt numbering is the next after every recorded one",
  {
    attempts: attemptListArbitrary,
  },
  ({ attempts }) => {
    const next = nextAttempt(EffectArray.map(attempts, (attempt) => ({ attempt })));
    assert.ok(next >= 1);
    const highest = EffectArray.reduce(attempts, 0, (value, attempt) => Math.max(value, attempt));
    assert.strictEqual(next, highest + 1);
    for (const attempt of attempts) assert.ok(next > attempt);
    assert.strictEqual(
      nextAttempt([...EffectArray.map(attempts, (attempt) => ({ attempt })), { attempt: next }]),
      next + 1,
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("an empty attempt list starts at one", () => {
  assert.strictEqual(nextAttempt([]), 1);
});

const settledDoc = (input: Record<string, unknown> = {}): Record<string, unknown> => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  requestedAgent: "scout",
  task: "look",
  requestId: "r",
  attempt: 1,
  childConversationId: null,
  taskId: 7,
  gateRunId: "r#1",
  parentRunId: null,
  childRunIds: [],
  diagnostics: [],
  execution: "wait",
  noticePending: false,
  maxTurns: null,
  resolution: "answered",
  failure: null,
  settledTaskId: null,
  retryCount: 0,
  ...input,
});

/** The two tags a marker/announcement needs, read off the runtime the double already holds. */
const runRecord = <A, E>(
  runtime: SessionRuntime,
  effect: Effect.Effect<A, E, DurableHarness | CommitService>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
      Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
    ),
  );

it("marking a run that settled before the marker emits its settle event", async () => {
  const fake = fakeDocRuntime({ docs: { "delegates.run:r#1": settledDoc() } });
  const events: string[] = [];
  const off = fake.runtime.settle.on((event) => events.push(event.runId));
  try {
    await runRecord(fake.runtime, recordNoticePending(fake.runtime, "r#1"));
    assert.deepStrictEqual(events, ["r#1"]);
    assert.strictEqual(
      (fake.doc("delegates.run:r#1") as { noticePending: boolean }).noticePending,
      true,
    );
  } finally {
    off();
  }
});

it("marking a group whose child already settled emits the child's event", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run:r#1": settledDoc({ resolution: null, childRunIds: ["r#1:child:0"] }),
      "delegates.run:r#1:child:0": settledDoc({ taskId: 8, parentRunId: "r#1" }),
    },
  });
  const events: string[] = [];
  const off = fake.runtime.settle.on((event) => events.push(event.runId));
  try {
    await runRecord(fake.runtime, recordNoticePending(fake.runtime, "r#1"));
    assert.deepStrictEqual(events, ["r#1:child:0"]);
  } finally {
    off();
  }
});

it("marking an unfinished run emits no settle event", async () => {
  const fake = fakeDocRuntime({
    docs: { "delegates.run:r#1": settledDoc({ resolution: null }) },
  });
  const events: string[] = [];
  const off = fake.runtime.settle.on((event) => events.push(event.runId));
  try {
    await runRecord(fake.runtime, recordNoticePending(fake.runtime, "r#1"));
    assert.deepStrictEqual(events, []);
    assert.strictEqual(
      (fake.doc("delegates.run:r#1") as { noticePending: boolean }).noticePending,
      true,
    );
  } finally {
    off();
  }
});

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

/** A runtime whose every commit is refused, as a store under pressure does. */
const refusingRuntime = (runtime: ReturnType<typeof fakeDocRuntime>["runtime"]) =>
  new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === "bridge") {
        return {
          call: () => Effect.die(new Error("the store refused the commit")),
          closed: Effect.undefined,
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

it("a marker commit that fails logs and leaves the run unmarked", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({
    docs: { "delegates.run:r#1": settledDoc({ resolution: null }) },
    log: recorder.sink,
  });
  const refusing = refusingRuntime(fake.runtime);
  await runRecord(refusing, recordNoticePending(refusing, "r#1"));
  assert.strictEqual(
    (fake.doc("delegates.run:r#1") as { noticePending: boolean }).noticePending,
    false,
  );
  assert.deepStrictEqual(
    EffectArray.map(recorder.entries, (entry) => [entry.code, entry.fields.runId]),
    [["settle.notify_failed", "r#1"]],
  );
});

it("an announcement that fails logs instead of failing the call", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({
    docs: { "delegates.run:r#1": settledDoc() },
    log: recorder.sink,
  });
  const refusing = refusingRuntime(fake.runtime);
  await runRecord(refusing, announceOrLog(refusing, "r#1", 7));
  assert.deepStrictEqual(
    EffectArray.map(recorder.entries, (entry) => [entry.level, entry.code, entry.fields.runId]),
    [["warn", "settle.notify_failed", "r#1"]],
  );
});

it.effect("a bound child records its conversation and its run document in one commit", () =>
  Effect.gen(function* () {
    const sessionDir = yield* Effect.promise(() => makeTempDir("delegates-run-records-"));
    const session = yield* Effect.promise(() =>
      openTestSession({
        identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
        models: new HostModelAdapter(stubHostSource({})),
      }),
    );
    try {
      const bound: BoundToolkit = {
        change: { extensions: [], tools: [], instructions: "" },
        names: { extensions: [], tools: [], skills: [] },
        approval: { gates: [] },
      };
      const runId = "run:bound#1";
      const child = yield* Effect.promise(() =>
        runIn(
          session,
          Effect.gen(function* () {
            const commit = yield* CommitService;
            const signal = yield* Effect.abortSignal;
            return yield* commit.commit(
              (change, context, options) => session.harness.commit(change, context, options),
              operationContext(signal),
              Effect.fnUntraced(function* (tx) {
                const input: RunInput = {
                  runId,
                  gateRunId: runId,
                  requestId: "request",
                  attempt: 1,
                  definition: presets[0]!,
                  task: "look",
                  host: { model: { provider: "stub", modelId: "stub-1" }, thinkingLevel: "low" },
                  lane: "default",
                  maxTurns: 5,
                  submissionKey: `${runId}:task`,
                };
                const taskId = yield* tx.createTask(session.tasks.run, input, {
                  ownership: { kind: "conversation" },
                  conversationId: session.root.id,
                });
                const doc = yield* tx.doc(RunDoc, runId, { definition: "scout", lane: "default" });
                doc.requestedAgent = "scout";
                doc.taskId = taskId;
                return yield* createBoundChild(tx, runId, runId, taskId, bound, presets[0]!, 5);
              }),
            );
          }).pipe(Effect.scoped),
        ),
      );
      const conversation = yield* Effect.promise(() =>
        runIn(
          session,
          Effect.flatMap(DurableHarness, (harness) => harness.conversation(child.id)),
        ),
      );
      const runDoc = yield* Effect.promise(() =>
        runIn(
          session,
          Effect.flatMap(DurableHarness, (harness) => harness.snapshot(RunDoc, runId)),
        ),
      );
      assert.ok(conversation !== undefined, "the child conversation is visible after the commit");
      assert.strictEqual(runDoc?.requestedAgent, "scout");
    } finally {
      yield* Effect.promise(() => session.close());
    }
  }),
);
