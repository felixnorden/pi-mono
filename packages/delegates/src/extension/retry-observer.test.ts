import { assert, it } from "@effect/vitest";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { waitFor } from "../../test-support/wait.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeTempDir } from "../../test-support/platform.ts";
import { createCatalogue } from "../domain/definitions.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { RunDoc } from "../domain/run-records.ts";
import { statusOf } from "../domain/view.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { taskId as toTaskId } from "../domain/ids.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import { RETRY_RECONCILE_MS, startRetryObserver } from "./retry-observer.ts";
import { Array as EffectArray } from "effect";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

// oxlint-disable-next-line effecttsgo/global-timers -- a flush needs a real macrotask turn, and there is no fiber to yield
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const runDoc = (input: Record<string, unknown> = {}): Record<string, unknown> => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  requestedAgent: "scout",
  task: "look",
  requestId: "r",
  attempt: 1,
  childConversationId: 12,
  taskId: 7,
  gateRunId: "r#1",
  parentRunId: null,
  childRunIds: [],
  diagnostics: [],
  execution: "wait",
  noticePending: false,
  maxTurns: null,
  resolution: null,
  failure: null,
  settledTaskId: null,
  retryCount: 0,
  ...input,
});

const live = (
  retry: { readonly at: number; readonly error: string } | undefined,
  text?: string,
): Record<string, unknown> => ({
  run: { turns: 1 },
  generation: {
    attempt: retry === undefined ? 1 : 2,
    ...(text === undefined ? {} : { message: { role: "assistant", content: [] } }),
    ...(retry === undefined ? {} : { retry }),
  },
});

const store = (retry: { readonly at: number; readonly error: string } | undefined) => ({
  "delegates.run-index": { runIds: ["r#1"] },
  "delegates.run:r#1": runDoc(),
  "pi.live:12": live(retry),
});

it("a scheduled retry writes one run.retry warning and one count", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({ docs: store({ at: 5_000, error: "429: rate limited" }) });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    assert.deepStrictEqual(
      EffectArray.map(recorder.entries, (entry) => [entry.level, entry.code, entry.fields]),
      [["warn", "run.retry", { runId: "r#1", attempt: 2, at: 5_000, detail: "429: rate limited" }]],
    );
    assert.strictEqual((fake.doc("delegates.run:r#1") as { retryCount: number }).retryCount, 1);
  } finally {
    await observer.close();
  }
});

it("one retry is counted once, not once per live change", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({ docs: store({ at: 5_000, error: "429: rate limited" }) });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    fake.commitDoc("pi.live:12", live({ at: 5_000, error: "429: rate limited" }, "partial"));
    await flush();
    fake.commitDoc("pi.live:12", live({ at: 5_000, error: "429: rate limited" }, "partial two"));
    await flush();
    fake.commitDoc("pi.live:12", live({ at: 9_000, error: "429: rate limited again" }));
    await flush();

    assert.strictEqual(recorder.entries.length, 2);
    assert.deepStrictEqual(
      EffectArray.map(recorder.entries, (entry) => entry.fields.at),
      [5_000, 9_000],
    );
    assert.strictEqual((fake.doc("delegates.run:r#1") as { retryCount: number }).retryCount, 2);
  } finally {
    await observer.close();
  }
});

it("the observer writes no count for a run it cannot find", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "pi.live:12": live({ at: 5_000, error: "429: rate limited" }),
    },
  });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    assert.deepStrictEqual(recorder.entries, []);
    assert.strictEqual(fake.doc("delegates.run:r#1"), undefined);
  } finally {
    await observer.close();
  }
});

it("a retry seen before its document is readable is counted once it appears", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({ docs: store({ at: 5_000, error: "429: rate limited" }) });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    assert.strictEqual(recorder.entries.length, 1);

    // The document vanishes while the second retry arrives: nothing to write to.
    fake.removeDoc("delegates.run:r#1");
    fake.commitDoc("pi.live:12", live({ at: 9_000, error: "429: rate limited again" }));
    await flush();
    assert.strictEqual(recorder.entries.length, 1);

    // The document is back: the same retry must still be countable, not written off.
    fake.commitDoc("delegates.run:r#1", runDoc({ retryCount: 1 }));
    fake.commitDoc("pi.live:12", live({ at: 9_000, error: "429: rate limited again" }, "retry"));
    await flush();
    assert.deepStrictEqual(
      EffectArray.map(recorder.entries, (entry) => entry.fields.at),
      [5_000, 9_000],
    );
    assert.strictEqual((fake.doc("delegates.run:r#1") as { retryCount: number }).retryCount, 2);
  } finally {
    await observer.close();
  }
});

it("a group child's retry is counted through its parent document", async () => {
  const recorder = recordingSink();
  // A fanout child is never indexed; the group document is the only way to reach it.
  const childRunId = "g#1:child:0";
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["g#1"] },
      "delegates.run:g#1": runDoc({
        definition: "fanout",
        mode: "fanout",
        requestedAgent: "fanout",
        childConversationId: null,
        gateRunId: "g#1",
        taskId: 9,
        childRunIds: [childRunId],
        maxTurns: null,
      }),
      [`delegates.run:${childRunId}`]: runDoc({
        parentRunId: "g#1",
        gateRunId: "g#1",
        taskId: 7,
        childConversationId: 12,
      }),
      "pi.live:12": live({ at: 5_000, error: "429: rate limited" }),
    },
  });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    assert.deepStrictEqual(
      EffectArray.map(recorder.entries, (entry) => [entry.code, entry.fields.runId]),
      [["run.retry", childRunId]],
    );
    assert.strictEqual(
      (fake.doc(`delegates.run:${childRunId}`) as { retryCount: number }).retryCount,
      1,
    );
  } finally {
    await observer.close();
  }
});

it("a child added after its parent was watched is still counted", async () => {
  const recorder = recordingSink();
  const childRunId = "w#1:child:0";
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["w#1"] },
      // A workflow run: it has a conversation, so the observer watches it, and its
      // fanout children reach it through childRunIds only after it starts.
      "delegates.run:w#1": runDoc({ childConversationId: 11, childRunIds: [] }),
      "pi.live:11": live(undefined),
    },
  });
  const observer = startRetryObserver({ runtime: fake.runtime, log: recorder.sink });
  try {
    await flush();
    assert.deepStrictEqual(fake.attached(), ["pi.live:11"]);
    fake.fireDelay(RETRY_RECONCILE_MS);
    await flush();
    assert.deepStrictEqual(fake.attached(), ["pi.live:11"]);

    // The script launches a child now, and the parent commits it to childRunIds.
    fake.setDoc(
      `delegates.run:${childRunId}`,
      runDoc({ parentRunId: "w#1", gateRunId: "w#1", taskId: 7, childConversationId: 12 }),
    );
    fake.setDoc("pi.live:12", live({ at: 5_000, error: "429: rate limited" }));
    fake.commitDoc(
      "delegates.run:w#1",
      runDoc({ childConversationId: 11, childRunIds: [childRunId] }),
    );
    await flush();
    fake.fireDelay(RETRY_RECONCILE_MS);
    await flush();

    assert.deepStrictEqual(
      EffectArray.map(recorder.entries, (entry) => [entry.code, entry.fields.runId]),
      [["run.retry", childRunId]],
    );
    assert.strictEqual(
      (fake.doc(`delegates.run:${childRunId}`) as { retryCount: number }).retryCount,
      1,
    );
  } finally {
    await observer.close();
  }
});

const open = async (log?: LogSink): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-retry-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(
      stubHostSource({ failAt: [1], failMessage: "429 rate limit exceeded", text: "ok" }),
    ),
    ...(log === undefined ? {} : { log }),
  });
};

it("an observed throttle leaves one retry line and a persisted count", async () => {
  const recorder = recordingSink();
  const runtime = await open(recorder.sink);
  const observer = startRetryObserver({ runtime, log: recorder.sink });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
      ),
    );

    const retries = EffectArray.filter(recorder.entries, (entry) => entry.code === "run.retry");
    assert.strictEqual(retries.length, 1);
    assert.strictEqual(retries[0]?.level, "warn");
    assert.strictEqual(retries[0]?.fields.runId, result.view.runId);

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.retryCount, 1);
    assert.strictEqual(result.text, "ok");
    assert.strictEqual(doc?.taskId !== null && doc?.taskId !== undefined, true);
    const taskNumber = doc?.taskId ?? 0;
    const task = await runtime.run((context) =>
      runtime.harness.getTask(toTaskId(taskNumber), context),
    );
    assert.strictEqual(statusOf(task), "answered");
    await waitFor(
      () =>
        EffectArray.filter(recorder.entries, (entry) => entry.code === "run.retry").length === 1,
      "one retry line",
    );
  } finally {
    await observer.close();
    await runtime.close();
  }
});
