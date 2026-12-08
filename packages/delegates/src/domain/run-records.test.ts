/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { attemptListArbitrary } from "../../test-support/arbitraries.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { announceOrLog, nextAttempt, recordNoticePending } from "./run-records.ts";
import { Array as EffectArray } from "effect";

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

it("marking a run that settled before the marker emits its settle event", async () => {
  const fake = fakeDocRuntime({ docs: { "delegates.run:r#1": settledDoc() } });
  const events: string[] = [];
  const off = fake.runtime.settle.on((event) => events.push(event.runId));
  try {
    await recordNoticePending(fake.runtime, "r#1");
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
    await recordNoticePending(fake.runtime, "r#1");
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
    await recordNoticePending(fake.runtime, "r#1");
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
      if (property === "run") {
        return async (): Promise<never> => {
          throw new Error("the store refused the commit");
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
  await recordNoticePending(refusingRuntime(fake.runtime), "r#1");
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
  await announceOrLog(refusingRuntime(fake.runtime), "r#1", 7);
  assert.deepStrictEqual(
    EffectArray.map(recorder.entries, (entry) => [entry.level, entry.code, entry.fields.runId]),
    [["warn", "settle.notify_failed", "r#1"]],
  );
});
