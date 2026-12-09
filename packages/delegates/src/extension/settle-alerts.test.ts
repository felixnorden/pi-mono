/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
import { assert, it } from "@effect/vitest";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeTempDir } from "../../test-support/platform.ts";
import { waitFor } from "../../test-support/wait.ts";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { createCatalogue } from "../domain/definitions.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { recordAnnouncement, RunDoc } from "../domain/run-records.ts";
import { SETTLE_MAX_ROWS, type SettleNotice } from "../presentation/wording.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import {
  MARKER_RETRY_LIMIT,
  SETTLE_COALESCE_MS,
  SETTLE_SCAN_LIMIT,
  settleHostFor,
  startSettleAlerts,
  type SettleAlertHost,
} from "./settle-alerts.ts";
import { Array as EffectArray, Effect } from "effect";
import { DurableHarness } from "../runtime/harness.ts";
import { CommitService } from "../runtime/commit.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

/** Crosses once: `recordAnnouncement` reads and writes through the graph's services. */
const announceThrough =
  (runtime: TestSession) =>
  (run: string, task: number): Promise<void> =>
    Effect.runPromise(
      recordAnnouncement(run, task).pipe(
        Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
        Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
      ),
    );

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

const runDoc = (input: Record<string, unknown> = {}): Record<string, unknown> => ({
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
  execution: "detached",
  noticePending: true,
  maxTurns: null,
  resolution: "answered",
  failure: null,
  settledTaskId: null,
  retryCount: 0,
  ...input,
});

const spyHost = (options: { readonly refuse?: boolean } = {}) => {
  const notices: SettleNotice[] = [];
  const omitted: number[] = [];
  const spy: SettleAlertHost = {
    notifySettled: (notice, more = 0) => {
      if (options.refuse === true) throw new Error("the host refused the message");
      notices.push({ rows: [...notice.rows] });
      omitted.push(more);
    },
  };
  return { notices, omitted, host: spy };
};

const announceSpy = () => {
  const announced: [string, number][] = [];
  return {
    announced,
    announce: async (runId: string, taskId: number): Promise<void> => {
      announced.push([runId, taskId]);
    },
  };
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

it("one settled detached run is announced once, after the window", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({
        resolution: "failed",
        failure: { reason: "turn_limit", detail: "120 turns" },
      }),
    },
  });
  const recorder = recordingSink();
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recorder.sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    await flush();
    assert.strictEqual(spied.notices.length, 0);
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();

    assert.deepStrictEqual(spied.notices, [
      {
        rows: [
          {
            runId: "r#1",
            definition: "scout",
            outcome: "failed",
            failure: { reason: "turn_limit", detail: "120 turns" },
            parentRunId: null,
          },
        ],
      },
    ]);
    assert.deepStrictEqual(announced.announced, [["r#1", 7]]);
    assert.ok(
      fake.delays().includes(SETTLE_COALESCE_MS),
      EffectArray.join(EffectArray.map(fake.delays(), String), ","),
    );
  } finally {
    await watch.close();
  }
});

it("two detached runs inside one window arrive as one message", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1", "r#2"] },
      "delegates.run:r#1": runDoc(),
      "delegates.run:r#2": runDoc({
        taskId: 8,
        resolution: "failed",
        failure: { reason: "model_error", detail: "boom" },
      }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.runtime.settle.emit({ runId: "r#2" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();

    assert.strictEqual(spied.notices.length, 1);
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      spied.notices[0]?.rows.map((row) => row.runId),
      ["r#1", "r#2"],
    );
    assert.deepStrictEqual(announced.announced, [
      ["r#1", 7],
      ["r#2", 8],
    ]);
  } finally {
    await watch.close();
  }
});

it("a wait run that no caller holds is never noticed", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({ execution: "wait", noticePending: false }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(spied.notices, []);
    assert.strictEqual(announced.announced.length, 0);
  } finally {
    await watch.close();
  }
});

it("a wait run a caller still holds is noticed when it settles", async () => {
  // A launch or a control action returned before the run finished and kept the run id.
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({ execution: "wait" }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      spied.notices[0]?.rows.map((row) => row.runId),
      ["r#1"],
    );
    assert.deepStrictEqual(announced.announced, [["r#1", 7]]);
  } finally {
    await watch.close();
  }
});

it("a settlement a control result already announced is not noticed", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    await flush();
    // A control call that waited for the settlement commits the marker before the window.
    fake.commitDoc("delegates.run:r#1", runDoc({ settledTaskId: 7 }));
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(spied.notices, []);
    assert.strictEqual(announced.announced.length, 0);
  } finally {
    await watch.close();
  }
});

it("a notice whose marker fails is retried without a second notice", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
    },
  });
  const spied = spyHost();
  const attempts: [string, number][] = [];
  const announce = async (runId: string, taskId: number): Promise<void> => {
    attempts.push([runId, taskId]);
    if (attempts.length === 1) throw new Error("the store refused the commit");
  };
  const recorder = recordingSink();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce,
    log: recorder.sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.strictEqual(spied.notices.length, 1);
    assert.strictEqual(attempts.length, 1);
    assert.ok(EffectArray.some(recorder.entries, (entry) => entry.code === "settle.notify_failed"));

    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.strictEqual(spied.notices.length, 1);
    assert.deepStrictEqual(attempts, [
      ["r#1", 7],
      ["r#1", 7],
    ]);
  } finally {
    await watch.close();
  }
});

it("a control result for a group suppresses its children's rows too", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({ childRunIds: ["r#1:child:0"] }),
      "delegates.run:r#1:child:0": runDoc({ taskId: 8, parentRunId: "r#1" }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.runtime.settle.emit({ runId: "r#1:child:0" });
    await flush();
    // The control result carried the group and every child's outcome.
    fake.commitDoc("delegates.run:r#1", runDoc({ childRunIds: ["r#1:child:0"], settledTaskId: 7 }));
    fake.commitDoc(
      "delegates.run:r#1:child:0",
      runDoc({ taskId: 8, parentRunId: "r#1", settledTaskId: 8 }),
    );
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(spied.notices, []);
    assert.strictEqual(announced.announced.length, 0);
  } finally {
    await watch.close();
  }
});

it("a delivery read that fails keeps the rows for the next window", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  let fail = false;
  const runtime = new Proxy(fake.runtime, {
    get(target, property, receiver) {
      if (property === "snapshot") {
        return async (token: { readonly definition: { readonly kind: string } }, key?: string) => {
          if (fail && token.definition.kind === "delegates.run")
            throw new Error("the store failed");
          return (target.snapshot as (token: unknown, key?: string) => Promise<unknown>)(
            token,
            key,
          );
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const watch = startSettleAlerts({
    runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    await flush();
    fail = true;
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(spied.notices, []);

    fail = false;
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      spied.notices[0]?.rows.map((row) => row.runId),
      ["r#1"],
    );
    assert.deepStrictEqual(announced.announced, [["r#1", 7]]);
  } finally {
    await watch.close();
  }
});

it("a marker that keeps failing is retried three times", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
    },
  });
  const spied = spyHost();
  let attempts = 0;
  const announce = async (): Promise<void> => {
    attempts += 1;
    throw new Error("the store refused the commit");
  };
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    for (let window = 0; window < MARKER_RETRY_LIMIT; window += 1) {
      fake.fireDelay(SETTLE_COALESCE_MS);
      await flush();
    }
    assert.strictEqual(attempts, MARKER_RETRY_LIMIT);
    assert.strictEqual(spied.notices.length, 1);

    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.strictEqual(attempts, MARKER_RETRY_LIMIT);
  } finally {
    await watch.close();
  }
});

it("an already announced run is not announced again", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({ settledTaskId: 7 }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(spied.notices, []);
    assert.strictEqual(announced.announced.length, 0);
  } finally {
    await watch.close();
  }
});

it("a resumed run is announced again because its task changed", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({ settledTaskId: 7 }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    fake.commitDoc("delegates.run:r#1", runDoc({ taskId: 9, settledTaskId: 7 }));
    fake.runtime.settle.emit({ runId: "r#1" });
    await flush();
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(announced.announced, [["r#1", 9]]);
  } finally {
    await watch.close();
  }
});

it("child rows name their parent run id and more than twenty rows are capped", async () => {
  const runIds = Array.from({ length: 25 }, (_, index) => `r#${index + 1}`);
  const docs: Record<string, Record<string, unknown>> = {
    "delegates.run-index": { runIds },
  };
  for (const [index, runId] of runIds.entries()) {
    docs[`delegates.run:${runId}`] = runDoc({
      taskId: index + 1,
      parentRunId: "r#0",
      definition: "builder",
    });
  }
  const fake = fakeDocRuntime({ docs });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recordingSink().sink,
  });
  try {
    await flush();
    for (const runId of runIds) fake.runtime.settle.emit({ runId });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();

    assert.strictEqual(spied.notices.length, 1);
    assert.strictEqual(spied.notices[0]?.rows.length, SETTLE_MAX_ROWS);
    for (const row of spied.notices[0]?.rows ?? []) assert.strictEqual(row.parentRunId, "r#0");
    assert.strictEqual(spied.omitted[0], runIds.length - SETTLE_MAX_ROWS);
    assert.strictEqual(announced.announced.length, SETTLE_MAX_ROWS);

    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.strictEqual(spied.notices.length, 2);
    assert.strictEqual(spied.notices[1]?.rows.length, runIds.length - SETTLE_MAX_ROWS);
    assert.strictEqual(announced.announced.length, runIds.length);
  } finally {
    await watch.close();
  }
});

it("the start scan reaches a group child through its parent document", async () => {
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
        // The group's own notice already went out; only the child is unannounced.
        settledTaskId: 9,
      }),
      [`delegates.run:${childRunId}`]: runDoc({
        parentRunId: "g#1",
        gateRunId: "g#1",
        taskId: 7,
      }),
    },
  });
  const recorder = recordingSink();
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recorder.sink,
  });
  try {
    await flush();
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();

    assert.deepStrictEqual(
      EffectArray.flatMap(spied.notices, (notice) =>
        EffectArray.map(notice.rows, (row) => [row.runId, row.parentRunId]),
      ),
      [[childRunId, "g#1"]],
    );
    assert.deepStrictEqual(announced.announced, [[childRunId, 7]]);
  } finally {
    await watch.close();
  }
});

it("a host that refuses the message leaves the run unannounced", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
    },
  });
  const recorder = recordingSink();
  const spied = spyHost({ refuse: true });
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recorder.sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();

    assert.strictEqual(announced.announced.length, 0);
    const refusals = EffectArray.filter(
      recorder.entries,
      (entry) => entry.code === "settle.notify_failed",
    );
    assert.strictEqual(refusals.length, 1);
    assert.strictEqual(refusals[0]?.level, "warn");
    assert.strictEqual(refusals[0]?.fields.runs, "r#1");

    // The rows stay pending: the next window retries and still announces nothing.
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.strictEqual(announced.announced.length, 0);
  } finally {
    await watch.close();
  }
});

it("the start scan reads the newest 200 run ids and logs once at info when it truncates", async () => {
  const runIds = Array.from({ length: 250 }, (_, index) => `r#${index + 1}`);
  const docs: Record<string, Record<string, unknown>> = {
    "delegates.run-index": { runIds },
  };
  const newest = runIds.at(-1) ?? "r#250";
  docs[`delegates.run:${newest}`] = runDoc({ taskId: 250 });
  const fake = fakeDocRuntime({ docs });
  const recorder = recordingSink();
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: spied.host,
    announce: announced.announce,
    log: recorder.sink,
  });
  try {
    await flush();
    const truncations = EffectArray.filter(
      recorder.entries,
      (entry) => entry.code === "settle.scan_truncated",
    );
    assert.strictEqual(truncations.length, 1);
    assert.strictEqual(truncations[0]?.level, "info");
    assert.strictEqual(truncations[0]?.fields.omitted, runIds.length - SETTLE_SCAN_LIMIT);

    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      spied.notices[0]?.rows.map((row) => row.runId),
      [newest],
    );
    assert.deepStrictEqual(announced.announced, [[newest, 250]]);
  } finally {
    await watch.close();
  }
});

const open = async (identity: {
  readonly sessionId: string;
  readonly sessionDir: string;
}): Promise<TestSession> =>
  openTestSession({
    identity: { ...identity, cwd: identity.sessionDir, agentDir: identity.sessionDir },
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
  });

it("a detached run that settled while the host was closed is announced at start", async () => {
  const sessionDir = await makeTempDir("delegates-settle-");
  const identity = { sessionId: "s-settle", sessionDir };
  const first = await open(identity);
  let runId: string;
  let taskId: number;
  try {
    const result = await runIn(
      first,
      launch(
        { kind: "single", agent: "scout", task: "look", execution: "detached" },
        { runtime: first, catalogue: createCatalogue(), host, waitMs: 0 },
      ),
    );
    runId = result.view.runId;
    await waitFor(
      async () => (await first.snapshot(RunDoc, runId))?.resolution === "answered",
      "the detached run settles",
    );
    taskId = (await first.snapshot(RunDoc, runId))?.taskId ?? 0;
    assert.ok(taskId > 0);
  } finally {
    await first.close();
  }

  const second = await open(identity);
  const spied = spyHost();
  const watch = startSettleAlerts({
    runtime: second,
    host: spied.host,
    announce: announceThrough(second),
    log: recordingSink().sink,
    intervalMs: 10,
  });
  try {
    await waitFor(() => spied.notices.length === 1, "one notice after start");
    assert.strictEqual(spied.notices[0]?.rows.length, 1);
    assert.strictEqual(spied.notices[0]?.rows[0]?.runId, runId);
    await waitFor(async () => {
      const doc = await second.snapshot(RunDoc, runId ?? "");
      return doc?.settledTaskId === taskId;
    }, "the marker is committed");
  } finally {
    await watch.close();
  }

  const third = await open(identity);
  const again = spyHost();
  const secondWatch = startSettleAlerts({
    runtime: third,
    host: again.host,
    announce: announceThrough(third),
    log: recordingSink().sink,
    intervalMs: 10,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepStrictEqual(again.notices, []);
  } finally {
    await secondWatch.close();
    await third.close();
  }
}, 30_000);

it("a detached fanout is announced with its group and each child's parent", async () => {
  const sessionDir = await makeTempDir("delegates-settle-group-");
  const runtime = await open({ sessionId: "s-settle-group", sessionDir });
  const spied = spyHost();
  const watch = startSettleAlerts({
    runtime,
    host: spied.host,
    announce: announceThrough(runtime),
    log: recordingSink().sink,
    intervalMs: 10,
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          agents: [
            { agent: "scout", task: "first" },
            { agent: "scout", task: "second" },
          ],
          execution: "detached",
        },
        { runtime, catalogue: createCatalogue(), host, waitMs: 5_000 },
      ),
    );
    const group = result.view.runId;
    const children = EffectArray.map(result.view.children, (child) => child.runId);
    const rows = () => EffectArray.flatMap(spied.notices, (notice) => notice.rows);

    // Children and group may land in different windows; the set is what matters.
    await waitFor(
      () => new Set(EffectArray.map(rows(), (row) => row.runId)).size === 3,
      "the group and its children are announced",
      20_000,
    );
    const byRun = new Map(EffectArray.map(rows(), (row) => [row.runId, row]));
    assert.strictEqual(byRun.get(group)?.parentRunId, null);
    assert.strictEqual(byRun.get(group)?.outcome, "answered");
    for (const child of children) {
      assert.strictEqual(byRun.get(child)?.parentRunId, group);
      assert.strictEqual(byRun.get(child)?.outcome, "answered");
    }

    await waitFor(
      async () => {
        const docs = await Promise.all(
          EffectArray.map([group, ...children], (runId) => runtime.snapshot(RunDoc, runId)),
        );
        return EffectArray.every(
          docs,
          (doc) => doc !== undefined && doc.settledTaskId === doc.taskId,
        );
      },
      "every marker is committed",
      10_000,
    );
  } finally {
    await watch.close();
    await runtime.close();
  }
}, 30_000);

it("a headless host writes one info line per batch and calls no surface", async () => {
  const recorder = recordingSink();
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1", "r#2"] },
      "delegates.run:r#1": runDoc(),
      "delegates.run:r#2": runDoc({ taskId: 8 }),
    },
  });
  const spied = spyHost();
  const announced = announceSpy();
  const watch = startSettleAlerts({
    runtime: fake.runtime,
    host: settleHostFor("json", spied.host, recorder.sink),
    announce: announced.announce,
    log: recorder.sink,
  });
  try {
    await flush();
    fake.runtime.settle.emit({ runId: "r#1" });
    fake.runtime.settle.emit({ runId: "r#2" });
    fake.fireDelay(SETTLE_COALESCE_MS);
    await flush();
    const lines = EffectArray.filter(recorder.entries, (entry) => entry.code === "run.settled");
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0]?.level, "info");
    assert.strictEqual(lines[0]?.fields.runs, "r#1,r#2");
    assert.deepStrictEqual(spied.notices, []);
  } finally {
    await watch.close();
  }
});
