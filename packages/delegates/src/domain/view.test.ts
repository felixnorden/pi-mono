/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { makeTempDir } from "../../test-support/platform.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type TaskRecord } from "@earendil-works/pi-durable";
import { taskStateArbitrary, type TaskStateSample } from "../../test-support/arbitraries.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { createCatalogue } from "./definitions.ts";
import { launch, type HostDefaults } from "./orchestration/launch.ts";
import { registerDelegateTools, renderStatusText } from "../extension/tools.ts";
import { nullLogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { countingHarness } from "../../test-support/counting-runtime.ts";
import { supervisorHandleFor } from "../../test-support/supervisor-handle.ts";
import { type SessionRuntime } from "../runtime/session.ts";
import { Array as EffectArray, Effect, String as EffectString, Option, Result } from "effect";

import {
  laneViews,
  sessionViewOf,
  statusOf,
  viewOf,
  viewOfRow,
  viewRun,
  viewSession,
  type RunStatus,
  type RunView,
  type SessionView,
} from "./view.ts";
import type { GroupMemberRow, RunRow } from "../control/schema.ts";
import { ControlPlane } from "../control/plane.ts";
import { RunRouter } from "../runtime/router.ts";
import { RunDoc, RunIndexDoc } from "./run-records.ts";
import {
  RequestDecided,
  RequestDoc,
  RequestIndexDoc,
  requestState,
} from "./orchestration/requests.ts";
import {
  RunDocV1,
  RunDocV1WithMode,
  RunDocV2,
  RunDocV3,
} from "../../test-support/run-doc-fixtures.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import type { GraphOverlay } from "../layers.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

/** A router that refuses every crossing: a plane-backed status read needs none of them. */
const routerStub: RunRouter["Service"] = {
  claim: () => Effect.succeed(Result.fail({ code: "test", detail: "no claim scripted" })),
  read: () => Effect.succeedNone,
  rehydrate: () => Effect.succeedNone,
  act: () => Effect.succeed(Result.fail({ code: "test", detail: "no act scripted" })),
};

const recordOf = (sample: TaskStateSample): TaskRecord<unknown, unknown, unknown> => {
  const signals =
    sample.signals > 0
      ? Array.from({ length: sample.signals }, (_, index) => ({
          signal: "delegates.signal",
          key: `k${index}`,
        }))
      : undefined;
  const outcome =
    sample.outcome === "none"
      ? undefined
      : sample.outcome === "completed_answered"
        ? { status: "completed", result: { status: "answered", answer: "yes" } }
        : sample.outcome === "completed_failed"
          ? { status: "completed", result: { status: "failed", diagnostic: "why" } }
          : sample.outcome === "completed_denied"
            ? { status: "completed", result: { status: "denied" } }
            : sample.outcome === "completed_stopped"
              ? { status: "completed", result: { status: "stopped" } }
              : sample.outcome === "aborted"
                ? { status: "aborted" }
                : sample.outcome === "failed"
                  ? { status: "failed", error: { message: "failed" } }
                  : sample.outcome === "faulted"
                    ? { status: "faulted", error: { message: "faulted" } }
                    : { status: "orphaned", reason: "missing" };

  const base = { id: 1, input: {}, kind: "delegates.run" };
  const state =
    sample.status === "pending"
      ? { status: "pending", checkpoint: { phase: "bind" } }
      : sample.status === "running"
        ? { status: "running", checkpoint: { phase: "bind" } }
        : sample.status === "waiting"
          ? { status: "waiting", checkpoint: { phase: "settle" }, on: [2], policy: "allSettled" }
          : sample.status === "sleeping"
            ? {
                status: "sleeping",
                checkpoint: { phase: "settle" },
                ...(signals === undefined ? { until: 10 } : { signals }),
              }
            : sample.status === "completing"
              ? { status: "completing", outcome: outcome ?? { status: "aborted" } }
              : { status: "terminal", outcome: outcome ?? { status: "aborted" } };
  return { ...base, state } as unknown as TaskRecord<unknown, unknown, unknown>;
};

it.prop(
  "the status mapping is total",
  { sample: taskStateArbitrary },
  ({ sample }) => {
    const record = recordOf(sample);
    const status = statusOf(record);
    assert.ok(
      ["queued", "running", "waiting", "answered", "failed", "stopped", "denied"].includes(status),
      status,
    );
    if (status === "answered") {
      assert.strictEqual(sample.outcome, "completed_answered");
    }
    if (record.state.status === "terminal" && record.state.outcome.status === "aborted") {
      assert.strictEqual(status, "stopped");
    }
    if (sample.status === "pending") assert.strictEqual(status, "queued");
    if (sample.status === "terminal" && sample.outcome === "faulted") {
      assert.strictEqual(status, "failed");
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("a terminal view reports the fixed task duration", () => {
  const task = {
    ...recordOf({ status: "terminal", signals: 0, outcome: "completed_answered" }),
    startedAt: 1_000,
    endedAt: 4_000,
  };
  const view = viewOf({
    runId: "run:one",
    definition: "scout",
    mode: "single",
    lane: "default",
    requestedAgent: "scout",
    conversationId: null,
    taskId: 1,
    task,
    missing: [],
    gates: [],
    execution: "wait",
    maxTurns: null,
    failure: null,
  });
  assert.strictEqual(view.durationMs, 3_000);
  assert.strictEqual(view.children[0]?.durationMs, 3_000);
});

it("a live view has no fixed duration", () => {
  const view = viewOf({
    runId: "run:one",
    definition: "scout",
    mode: "single",
    lane: "default",
    requestedAgent: "scout",
    conversationId: null,
    taskId: 1,
    task: recordOf({ status: "running", signals: 0, outcome: "none" }),
    missing: [],
    gates: [],
    execution: "wait",
    maxTurns: null,
    failure: null,
  });
  assert.strictEqual(view.durationMs, null);
  assert.strictEqual(view.children[0]?.durationMs, null);
});

it("status reports one row per child and lane counts", async () => {
  // A fanout reports one lane row per child; the view literal states the six
  // answered children a group produces, without running a group.
  const run = viewOf({
    runId: "run:fan",
    definition: "scout",
    mode: "fanout",
    lane: "review",
    requestedAgent: "scout",
    conversationId: null,
    taskId: null,
    task: undefined,
    missing: [],
    children: Array.from({ length: 6 }, (_, index) => ({
      child: index,
      runId: `run:fan:child:${index}`,
      conversationId: null,
      taskId: null,
      agent: "scout",
      status: "answered" as const,
      answer: "done",
      durationMs: 1,
      maxTurns: 120,
      failure: null,
    })),
    execution: "wait",
    maxTurns: null,
    failure: null,
  });
  assert.deepStrictEqual(laneViews([run]), [
    { name: "review", running: 0, queued: 0, answered: 6 },
  ]);

  // The tool reads the plane: one row per child, and the lane summary counts
  // the six answered children the group would have produced.
  const handle = supervisorHandleFor({ router: routerStub });
  try {
    for (const [index, child] of run.children.entries()) {
      const row: RunRow = {
        runId: child.runId,
        lane: "review",
        definition: "scout",
        mode: "single",
        execution: "wait",
        status: "answered",
        feedCursor: index,
        appliedControl: 0,
        createdAt: index,
        updatedAt: index + 1,
        terminalAt: index + 1,
        answer: "done",
      };
      await Effect.runPromise(
        handle.run(Effect.flatMap(ControlPlane, (plane) => plane.upsertRun(row))),
      );
    }
    const stub = makeStubPi({ settings: { packages: [] } });
    registerDelegateTools(stub.api, {
      supervisor: () => handle,
      catalogue: createCatalogue(),
      host,
      launchWaitMs: () => 0,
      log: () => nullLogSink,
    });
    const status = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ details: { runs: RunView[]; lanes: SessionView["lanes"] } }>;
    };
    const statusResult = await status.execute("", {}, undefined, undefined, stub.context);
    assert.strictEqual(statusResult.details.runs.length, 6);
    assert.deepStrictEqual(statusResult.details.lanes, [
      { name: "review", running: 0, queued: 0, answered: 6 },
    ]);
  } finally {
    await handle.close();
  }
});

it("the status mapping covers every durable state", () => {
  const cases: ReadonlyArray<readonly [Parameters<typeof recordOf>[0], string]> = [
    [{ status: "pending", signals: 0, outcome: "none" }, "queued"],
    [{ status: "running", signals: 0, outcome: "none" }, "running"],
    [{ status: "waiting", signals: 0, outcome: "none" }, "waiting"],
    [{ status: "sleeping", signals: 0, outcome: "none" }, "queued"],
    [{ status: "sleeping", signals: 1, outcome: "none" }, "running"],
    [{ status: "terminal", signals: 0, outcome: "completed_answered" }, "answered"],
    [{ status: "terminal", signals: 0, outcome: "completed_failed" }, "failed"],
    [{ status: "terminal", signals: 0, outcome: "completed_denied" }, "denied"],
    [{ status: "terminal", signals: 0, outcome: "completed_stopped" }, "stopped"],
    [{ status: "terminal", signals: 0, outcome: "aborted" }, "stopped"],
    [{ status: "terminal", signals: 0, outcome: "faulted" }, "failed"],
  ];
  for (const [sample, expected] of cases) {
    assert.strictEqual(statusOf(recordOf(sample)), expected);
  }
  const gated = recordOf({ status: "sleeping", signals: 1, outcome: "none" });
  if (gated.state.status === "sleeping") {
    (gated.state.signals as Array<{ signal: string; key: string }>)[0] = {
      signal: "delegates.gate-decision",
      key: "run-1:deploy",
    };
  }
  assert.strictEqual(statusOf(gated), "waiting");
});

it("a run with a missing toolkit name reports the diagnostic", async () => {
  const sessionDir = await makeTempDir("delegates-view-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
      ),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId as never;
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, childId);
      agent.extensions = ["gone-extension"];
    }, BACKGROUND_CONTEXT);

    const run = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.strictEqual(run.status, "answered");
    assert.deepStrictEqual(run.missing, ["gone-extension"]);
    assert.ok(await runtime.harness.getTask(doc!.taskId as never, BACKGROUND_CONTEXT));
  } finally {
    await runtime.close();
  }
});

it("status text shows gates, missing names, children and reviews", () => {
  const run: RunView = {
    runId: "run-1",
    definition: "fanout",
    mode: "fanout",
    lane: "review",
    conversationId: null,
    taskId: null,
    status: "waiting",
    answer: null,
    durationMs: null,
    children: [
      {
        child: 0,
        runId: "run-1:child:0",
        conversationId: null,
        taskId: null,
        agent: "scout",
        status: "waiting",
        answer: null,
        durationMs: null,
        maxTurns: null,
        failure: null,
      },
    ],
    missing: ["coding-tools"],
    gates: ["deploy"],
    requests: [],
    diagnostic: null,
    execution: "wait",
    maxTurns: null,
    failure: null,
  };
  const text = renderStatusText({
    runs: [run],
    lanes: [{ name: "review", running: 1, queued: 0, answered: 0 }],
    gates: [
      {
        runId: "run-1",
        gate: "deploy",
        status: "pending",
        tool: "bash",
        taskId: 1,
        taskIds: [1],
        childRunIds: ["run-1:child:0"],
        requestedAt: 0,
        deadline: 1,
        decision: null,
        decidedBy: null,
        reason: null,
      },
    ],
    requests: [],
    reviews: [
      {
        runId: "run-1",
        reviewers: [
          {
            child: 0,
            runId: "run-1:child:0",
            disposition: "changes_requested",
            note: "fix it",
            diagnostic: null,
          },
        ],
        aggregate: "changes_requested",
      },
    ],
  });
  for (const part of [
    "waiting on gate deploy",
    "missing: coding-tools",
    "child 0 run-1:child:0 scout waiting",
    "review run-1 changes_requested",
    "reviewer 0",
  ]) {
    assert.ok(EffectString.includes(text, part), `${part}\n${text}`);
  }
});

const openView = async (overlay?: GraphOverlay): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-view-");
  return openTestSession(
    {
      identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
      models: new HostModelAdapter(stubHostSource()),
    },
    overlay,
  );
};

const snapshotSpy = (runtime: SessionRuntime) => {
  const calls = { count: 0 };
  const proxy = new Proxy(runtime, {
    get(target, property) {
      if (property === "registry") {
        const registry = target.registry;
        return new Proxy(registry, {
          get(reg, regProperty) {
            if (regProperty === "snapshot") {
              return () => {
                calls.count += 1;
                return registry.snapshot();
              };
            }
            const value = Reflect.get(reg, regProperty, reg) as unknown;
            return typeof value === "function" ? value.bind(reg) : value;
          },
        });
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SessionRuntime;
  return { runtime: proxy, calls };
};

it("a fanout with six children builds one resolver", async () => {
  const runtime = await openView();
  try {
    // The group coordinator owns execution; the view reads the documents it
    // would have written: one parent naming six children, and their run docs.
    const parentId = "run:fan";
    const childRunIds = Array.from({ length: 6 }, (_, index) => `run:fan:child:${index}`);
    await runtime.harness.commit(async (tx) => {
      const parent = await tx.doc(RunDoc, parentId, {
        definition: "scout",
        lane: "review",
        mode: "fanout",
      });
      parent.requestedAgent = "scout";
      parent.childRunIds = childRunIds;
      for (const id of childRunIds) {
        const child = await tx.doc(RunDoc, id, {
          definition: "scout",
          lane: "review",
          parentRunId: parentId,
        });
        child.requestedAgent = "scout";
      }
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push(parentId, ...childRunIds);
    }, BACKGROUND_CONTEXT);

    const spied = snapshotSpy(runtime);
    const session = await runIn(runtime, viewSession(spied.runtime));
    assert.strictEqual(spied.calls.count, 1);
    const run = Option.getOrUndefined(
      EffectArray.findFirst(session.runs, (entry) => entry.runId === parentId),
    );
    assert.strictEqual(run?.children.length, 6);
  } finally {
    await runtime.close();
  }
});

it("a listing reads the harness service and not the runtime's snapshot accessor", async () => {
  const counted = countingHarness();
  const runtime = await openView({ harness: counted.layer });
  try {
    const snapshotAccesses = { count: 0 };
    const port = new Proxy(runtime, {
      get(target, property) {
        if (property === "snapshot") snapshotAccesses.count += 1;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const session = await runIn(runtime, viewSession(port));
    assert.deepStrictEqual(session.runs, []);
    assert.strictEqual(counted.count("delegates.run-index"), 1);
    assert.strictEqual(snapshotAccesses.count, 0);
  } finally {
    await runtime.close();
  }
});

it("the session view makes one pass over the run index", async () => {
  const counted = countingHarness();
  const runtime = await openView({ harness: counted.layer });
  try {
    for (let index = 0; index < 5; index += 1) {
      await runIn(
        runtime,
        launch(
          { kind: "single", agent: "scout", task: `task ${index}` },
          { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
        ),
      );
    }

    const session = await runIn(runtime, viewSession(runtime));
    assert.strictEqual(session.runs.length, 5);
    assert.strictEqual(counted.count("delegates.run-index"), 1);
  } finally {
    await runtime.close();
  }
});

it("the session status returns the newest 50 runs and counts the rest", async () => {
  const handle = supervisorHandleFor({ router: routerStub });
  try {
    const ids = Array.from({ length: 60 }, (_, index) => `run:seed:${index}`);
    for (const [index, id] of ids.entries()) {
      const row: RunRow = {
        runId: id,
        lane: "default",
        definition: "scout",
        mode: "single",
        execution: "wait",
        status: "answered",
        feedCursor: index,
        appliedControl: 0,
        createdAt: index,
        updatedAt: index + 1,
        terminalAt: index + 1,
        answer: "done",
      };
      await Effect.runPromise(
        handle.run(Effect.flatMap(ControlPlane, (plane) => plane.upsertRun(row))),
      );
    }

    const stub = makeStubPi({ settings: { packages: [] } });
    registerDelegateTools(stub.api, {
      supervisor: () => handle,
      catalogue: createCatalogue(),
      host,
      launchWaitMs: () => 0,
      log: () => nullLogSink,
    });
    const tool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{
        details?: { readonly runs: readonly RunView[]; readonly omitted?: number };
      }>;
    };
    const result = await tool.execute("", {}, undefined, undefined, stub.context);
    assert.strictEqual(result.details?.runs.length, 50);
    assert.strictEqual(result.details?.omitted, 10);
  } finally {
    await handle.close();
  }
});

it("an old run document reads with mode single and no parent", async () => {
  const runtime = await openView();
  try {
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(RunDocV1, "run:old", { definition: "scout", lane: "default" });
      doc.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:old");
    }, BACKGROUND_CONTEXT);

    const view = await runIn(runtime, viewRun("run:old", runtime));
    assert.strictEqual(view.mode, "single");

    const doc = await runtime.snapshot(RunDoc, "run:old");
    assert.strictEqual(doc?.mode, "single");
    assert.strictEqual(doc?.parentRunId, null);
    assert.strictEqual(doc?.execution, "wait");
    assert.strictEqual(doc?.maxTurns, null);
    assert.strictEqual(doc?.resolution, null);
    assert.strictEqual(doc?.failure, null);
    assert.strictEqual(doc?.settledTaskId, null);
    assert.strictEqual(doc?.retryCount, 0);
    assert.strictEqual(doc?.noticePending, false);
  } finally {
    await runtime.close();
  }
});

it("a version 1 workflow run keeps its mode and parent", async () => {
  const runtime = await openView();
  try {
    await runtime.harness.commit(async (tx) => {
      const parent = await tx.doc(RunDocV1WithMode, "run:wf", {
        definition: "composer",
        lane: "workflow",
        mode: "workflow",
      });
      parent.requestedAgent = "composer";
      parent.childRunIds = ["run:wf#1"];
      const child = await tx.doc(RunDocV1WithMode, "run:wf#1", {
        definition: "scout",
        lane: "workflow",
        parentRunId: "run:wf",
      });
      child.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:wf", "run:wf#1");
    }, BACKGROUND_CONTEXT);

    const view = await runIn(runtime, viewRun("run:wf", runtime));
    assert.strictEqual(view.mode, "workflow");
    assert.strictEqual(view.children.length, 1);
    const child = await runtime.snapshot(RunDoc, "run:wf#1");
    assert.strictEqual(child?.parentRunId, "run:wf");
    assert.strictEqual(child?.mode, "single");
    assert.strictEqual(child?.execution, "wait");
    assert.strictEqual(child?.resolution, null);
    assert.strictEqual(child?.retryCount, 0);
    const session = await runIn(runtime, viewSession(runtime));
    assert.deepStrictEqual(
      EffectArray.map(session.runs, (run) => run.runId),
      ["run:wf"],
    );
  } finally {
    await runtime.close();
  }
});

it("an older run document reads with the new facts absent", async () => {
  const runtime = await openView();
  try {
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(RunDocV2, "run:v2", { definition: "scout", lane: "default" });
      doc.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:v2");
    }, BACKGROUND_CONTEXT);

    const doc = await runtime.snapshot(RunDoc, "run:v2");
    assert.strictEqual(doc?.maxTurns, null);
    assert.strictEqual(doc?.resolution, null);
    assert.strictEqual(doc?.failure, null);
    assert.strictEqual(doc?.settledTaskId, null);
    assert.strictEqual(doc?.retryCount, 0);
    assert.strictEqual(doc?.execution, "wait");
    assert.strictEqual(doc?.noticePending, false);
    const view = await runIn(runtime, viewRun("run:v2", runtime));
    assert.strictEqual(view.status, "queued");
  } finally {
    await runtime.close();
  }
});

it("a version 3 detached run keeps its settle notice and a wait run gains none", async () => {
  const runtime = await openView();
  try {
    await runtime.harness.commit(async (tx) => {
      const detached = await tx.doc(RunDocV3, "run:v3-detached", {
        definition: "scout",
        lane: "default",
        execution: "detached",
      });
      detached.requestedAgent = "scout";
      const awaited = await tx.doc(RunDocV3, "run:v3-wait", {
        definition: "scout",
        lane: "default",
      });
      awaited.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:v3-detached", "run:v3-wait");
    }, BACKGROUND_CONTEXT);

    const detached = await runtime.snapshot(RunDoc, "run:v3-detached");
    assert.strictEqual(detached?.execution, "detached");
    assert.strictEqual(detached?.noticePending, true);
    const awaited = await runtime.snapshot(RunDoc, "run:v3-wait");
    assert.strictEqual(awaited?.execution, "wait");
    assert.strictEqual(awaited?.noticePending, false);
  } finally {
    await runtime.close();
  }
});

const viewRow = (runId: string, status: RunStatus): RunView => ({
  runId,
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
  status,
  answer: null,
  durationMs: null,
  children: [],
  missing: [],
  gates: [],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: null,
  failure: null,
});

it("status lists waiting runs before finished ones", () => {
  const view: SessionView = {
    runs: [
      viewRow("run:answered", "answered"),
      viewRow("run:running", "running"),
      viewRow("run:waiting", "waiting"),
    ],
    lanes: [{ name: "default", running: 1, queued: 0, answered: 1 }],
    gates: [],
    reviews: [],
    requests: [],
  };
  const lines = EffectString.split(renderStatusText(view), "\n");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.startsWith("run:waiting"), lines[0]);
  const answered = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.startsWith(line, "run:answered")),
    () => -1,
  );
  const lane = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.startsWith(line, "default:")),
    () => -1,
  );
  assert.ok(answered >= 0 && lane > answered, EffectArray.join(lines, "\n"));
});

it("a waiting row names the gate it waits on", () => {
  const view: SessionView = {
    runs: [{ ...viewRow("run:abc", "waiting"), gates: ["approve-deploy"] }],
    lanes: [],
    gates: [],
    reviews: [],
    requests: [],
  };
  const text = renderStatusText(view);
  assert.ok(EffectString.includes(text, "waiting on gate approve-deploy"), text);
  assert.ok(!EffectString.includes(text, "gates:"), text);
});

it("the status text reports omitted runs", () => {
  const view: SessionView = {
    runs: [viewRow("run:one", "answered")],
    lanes: [],
    gates: [],
    reviews: [],
    requests: [],
    omitted: 3,
  };
  const text = renderStatusText(view);
  assert.ok(EffectString.endsWith(text, "3 older runs not shown."), text);
});

it("the status text shows a run's mode except for single", () => {
  const single = renderStatusText({
    runs: [viewRow("run:one", "answered")],
    lanes: [],
    gates: [],
    reviews: [],
    requests: [],
  });
  assert.ok(EffectString.includes(single, "run:one scout · answered"), single);
  assert.ok(!EffectString.includes(single, "single"), single);

  const workflow = renderStatusText({
    runs: [{ ...viewRow("run:two", "answered"), definition: "composer", mode: "workflow" }],
    lanes: [],
    gates: [],
    reviews: [],
    requests: [],
  });
  assert.ok(EffectString.includes(workflow, "run:two composer · workflow · answered"), workflow);
});

it("a launched run row names its child conversation", async () => {
  const runtime = await openView();
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
      ),
    );
    const row = await runIn(runtime, viewRun(result.view.runId, runtime));
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(row.conversationId, doc?.childConversationId);
    assert.strictEqual(typeof row.conversationId, "number");
  } finally {
    await runtime.close();
  }
});

it("a fanout child row names its own child conversation", async () => {
  const runtime = await openView();
  try {
    const parentId = "run:fan";
    const childRunIds = ["run:fan:child:0", "run:fan:child:1"];
    await runtime.harness.commit(async (tx) => {
      const parent = await tx.doc(RunDoc, parentId, {
        definition: "scout",
        lane: "review",
        mode: "fanout",
      });
      parent.requestedAgent = "scout";
      parent.childRunIds = childRunIds;
      for (const [index, id] of childRunIds.entries()) {
        const child = await tx.doc(RunDoc, id, {
          definition: "scout",
          lane: "review",
          parentRunId: parentId,
        });
        child.requestedAgent = "scout";
        child.childConversationId = 100 + index;
      }
    }, BACKGROUND_CONTEXT);

    const row = await runIn(runtime, viewRun(parentId, runtime));
    assert.strictEqual(row.children.length, 2);
    for (const child of row.children) assert.strictEqual(typeof child.conversationId, "number");
    assert.notStrictEqual(row.children[0]?.conversationId, row.children[1]?.conversationId);
  } finally {
    await runtime.close();
  }
});

it("a run row names its task and a missing conversation stays nullable", async () => {
  const runtime = await openView();
  try {
    const runId = "run:unsown#1";
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, runId, { definition: "scout", lane: "default" });
      doc.requestedAgent = "scout";
    }, BACKGROUND_CONTEXT);

    const row = await runIn(runtime, viewRun(runId, runtime));
    assert.strictEqual(row.conversationId, null);
    assert.strictEqual(row.taskId, null);

    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
      ),
    );
    const launched = await runIn(runtime, viewRun(result.view.runId, runtime));
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(launched.taskId, doc?.taskId);
    assert.strictEqual(typeof launched.taskId, "number");
    assert.strictEqual(launched.children[0]?.taskId, doc?.taskId);
  } finally {
    await runtime.close();
  }
});

it("a request-parked run reads waiting", () => {
  const task = {
    id: 1,
    kind: "delegates.run",
    input: {},
    state: {
      status: "sleeping",
      checkpoint: { phase: "settle" },
      signals: [{ signal: RequestDecided.name, key: "12:c1" }],
      until: 10,
    },
  } as unknown as TaskRecord<unknown, unknown, unknown>;
  assert.strictEqual(statusOf(task), "waiting");

  const view = viewOf({
    runId: "run:r1",
    definition: "scout",
    mode: "single",
    lane: "default",
    requestedAgent: "scout",
    conversationId: 12,
    taskId: 1,
    task,
    missing: [],
    gates: [],
    requests: ["12:c1"],
    execution: "wait",
    maxTurns: null,
    failure: null,
  });
  assert.strictEqual(view.status, "waiting");
  assert.deepStrictEqual(view.requests, ["12:c1"]);
});

it("the view lists a run's pending requests", async () => {
  const runtime = await openView();
  try {
    const now = runtime.now();
    await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        await tx.doc(RunDoc, "run:r1", { definition: "scout", lane: "default" });
        const record = await tx.doc(RequestDoc, "12:c1", { requestId: "12:c1" });
        record.runId = "run:r1";
        record.childRunId = "run:r1";
        record.conversationId = 12;
        record.prompt = "Which environment?";
        record.status = "pending";
        record.requestedAt = now;
        record.deadline = now + 60_000;
        const index = await tx.doc(RequestIndexDoc);
        index.rows.push({
          key: "12:c1",
          runId: "run:r1",
          requestId: "12:c1",
          requestedAt: now,
          deadline: now + 60_000,
          status: "pending",
        });
      }, context),
    );

    const view = await runIn(runtime, viewRun("run:r1", runtime));
    assert.deepStrictEqual(view.requests, ["12:c1"]);
    assert.strictEqual(requestState({ status: "pending", deadline: now + 60_000 }, now), "pending");
  } finally {
    await runtime.close();
  }
});

it("a plane row becomes the unchanged run view without opening a store", () => {
  const row: RunRow = {
    runId: "run-1",
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "answered",
    feedCursor: 4,
    appliedControl: 1,
    createdAt: 100,
    updatedAt: 300,
    terminalAt: 300,
    answer: "hello",
  };

  const view = viewOfRow(row);

  assert.strictEqual(view.runId, "run-1");
  assert.strictEqual(view.status, "answered");
  assert.strictEqual(view.answer, "hello");
  assert.strictEqual(view.durationMs, 200);
  assert.deepStrictEqual(view.children, []);
  assert.deepStrictEqual(view.gates, []);
});

it("a session view from plane rows keeps the lane summary and the omitted count", () => {
  const row = (runId: string, status: RunRow["status"], lane: string): RunRow => ({
    runId,
    lane,
    status,
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 1,
  });

  const session = sessionViewOf([row("a", "parked", "audit"), row("b", "answered", "audit")]);

  assert.deepStrictEqual(
    EffectArray.map(session.runs, (run) => run.status),
    ["waiting", "answered"],
  );
  assert.deepStrictEqual(session.lanes, [{ name: "audit", running: 1, queued: 0, answered: 1 }]);
  assert.deepStrictEqual(session.gates, []);
  assert.strictEqual(session.omitted, undefined);

  const bounded = sessionViewOf([row("a", "running", "x"), row("b", "running", "x")], [], 1);
  assert.strictEqual(bounded.runs.length, 1);
  assert.strictEqual(bounded.omitted, 1);
});

it("a session view folds a group's members under the group row", () => {
  const member = (
    position: number,
    childRunId: string,
    groupRunId: string,
    status: GroupMemberRow["status"],
    answer?: string,
  ): GroupMemberRow => ({
    groupId: `group:${groupRunId}`,
    groupRunId,
    position,
    childRunId,
    agent: "scout",
    task: `task ${position}`,
    status,
    ...(answer === undefined ? {} : { answer }),
  });
  const groupRun: RunRow = {
    runId: "run:group",
    lane: "audit",
    definition: "fanout",
    mode: "fanout",
    execution: "wait",
    status: "answered",
    feedCursor: 2,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 2,
    terminalAt: 2,
    answer: "2 children answered",
  };
  const childRow = (runId: string): RunRow => ({
    runId,
    lane: "audit",
    parentRunId: "run:group",
    status: "answered",
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 1,
    updatedAt: 2,
  });
  const members = [
    member(1, "run:child:0", "run:group", "answered", "alpha"),
    member(2, "run:child:1", "run:group", "answered", "beta"),
  ];

  const session = sessionViewOf(
    [groupRun, childRow("run:child:0"), childRow("run:child:1")],
    members,
  );

  // The members are the group's children, not runs of their own.
  assert.deepStrictEqual(
    EffectArray.map(session.runs, (run) => run.runId),
    ["run:group"],
  );
  assert.deepStrictEqual(
    EffectArray.map(session.runs[0]?.children ?? [], (child) => [child.child, child.answer]),
    [
      [0, "alpha"],
      [1, "beta"],
    ],
  );
  // The lane counts follow the children, not the group row.
  assert.deepStrictEqual(session.lanes, [{ name: "audit", running: 0, queued: 0, answered: 2 }]);
  assert.deepStrictEqual(session.reviews, []);
});

it("a review group's session view carries the aggregate and its reviewer rows", () => {
  const reviewRun: RunRow = {
    runId: "run:review",
    lane: "review",
    definition: "review",
    mode: "review",
    status: "answered",
    feedCursor: 2,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 2,
    terminalAt: 2,
    answer: "changes_requested",
  };
  const members: readonly GroupMemberRow[] = [
    {
      groupId: "group:review",
      groupRunId: "run:review",
      position: 1,
      childRunId: "run:r0",
      agent: "reviewer",
      task: "check alpha",
      status: "answered",
      answer: '{"disposition":"accepted"}',
    },
    {
      groupId: "group:review",
      groupRunId: "run:review",
      position: 2,
      childRunId: "run:r1",
      agent: "reviewer",
      task: "check beta",
      status: "answered",
      answer: '{"disposition":"changes_requested"}',
    },
  ];

  const session = sessionViewOf([reviewRun], members);

  assert.deepStrictEqual(
    EffectArray.map(session.reviews, (review) => [review.runId, review.aggregate]),
    [["run:review", "changes_requested"]],
  );
  assert.deepStrictEqual(
    EffectArray.map(session.reviews[0]?.reviewers ?? [], (row) => [row.child, row.disposition]),
    [
      [0, "accepted"],
      [1, "changes_requested"],
    ],
  );
});

it("statusOf reports failed when a terminal outcome is orphaned", () => {
  assert.strictEqual(
    statusOf(recordOf({ status: "terminal", signals: 0, outcome: "orphaned" })),
    "failed",
  );
  assert.strictEqual(
    statusOf(recordOf({ status: "sleeping", signals: 0, outcome: "none" })),
    "queued",
  );
});
