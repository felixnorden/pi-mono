import { assert, it } from "@effect/vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type TaskRecord } from "@earendil-works/pi-durable";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { taskStateArbitrary, type TaskStateSample } from "../../test-support/arbitraries.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { createCatalogue } from "./definitions.ts";
import { launch, type HostDefaults } from "./orchestration/launch.ts";
import { registerDelegateTools, renderStatusText } from "../extension/tools.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSessionRuntime } from "../runtime/session.ts";
import {
  laneViews,
  statusOf,
  viewRun,
  viewSession,
  type RunView,
  type SessionView,
} from "./view.ts";
import { RunDoc } from "./run-records.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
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

it("status reports one row per child and lane counts", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-view-"));
  const runtime = await openSessionRuntime({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const agents = Array.from({ length: 6 }, (_, index) => ({
      agent: "scout",
      task: `task ${index}`,
    }));
    const result = await launch(
      { kind: "fanout", lane: "review", agents },
      { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
    );
    const run = await viewRun(result.view.runId, runtime);
    assert.deepStrictEqual(
      run.children.map((child) => child.status),
      Array.from({ length: 6 }, () => "answered"),
    );
    assert.deepStrictEqual(laneViews([run]), [
      { name: "review", running: 0, queued: 0, answered: 6 },
    ]);

    const stub = makeStubPi({ settings: { packages: [] } });
    registerDelegateTools(stub.api, {
      runtime: () => runtime,
      catalogue: createCatalogue(),
      host,
      launchWaitMs: () => 20_000,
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
    assert.strictEqual(statusResult.details.runs.length, 1);
    assert.strictEqual(statusResult.details.runs[0]?.children.length, 6);
    assert.deepStrictEqual(statusResult.details.lanes, [
      { name: "review", running: 0, queued: 0, answered: 6 },
    ]);

    const session: SessionView = await viewSession(runtime);
    assert.strictEqual(session.runs.length, 1);
    assert.strictEqual(session.runs[0]?.runId, result.view.runId);
  } finally {
    await runtime.close();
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
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-view-"));
  const runtime = await openSessionRuntime({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look" },
      { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId as never;
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, childId);
      agent.extensions = ["gone-extension"];
    }, BACKGROUND_CONTEXT);

    const run = await viewRun(result.view.runId, runtime);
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
    lane: "review",
    status: "waiting",
    answer: null,
    children: [
      { child: 0, runId: "run-1:child:0", agent: "scout", status: "waiting", answer: null },
    ],
    missing: ["coding-tools"],
    gates: ["deploy"],
    diagnostic: null,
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
    "gates: deploy",
    "missing: coding-tools",
    "child 0 run-1:child:0 scout waiting",
    "review run-1 changes_requested",
    "reviewer 0",
  ]) {
    assert.ok(text.includes(part), `${part}\n${text}`);
  }
});
