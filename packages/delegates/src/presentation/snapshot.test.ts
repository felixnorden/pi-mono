import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString, Option } from "effect";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import type { GateRecord } from "../domain/orchestration/gates.ts";
import type { RequestRecord } from "../domain/orchestration/requests.ts";
import {
  laneViews,
  STATUS_RUN_LIMIT,
  type ChildView,
  type RunStatus,
  type RunView,
  type SessionView,
} from "../domain/view.ts";
import type { RunActivity } from "./activity.ts";
import { InspectorSnapshotEquivalence, projectSnapshot } from "./snapshot.ts";

const runView = (
  input: Partial<RunView> & { readonly runId: string; readonly status: RunStatus },
): RunView => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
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
  ...input,
});

const childView = (
  input: Partial<ChildView> & { readonly child: number; readonly runId: string },
): ChildView => ({
  conversationId: null,
  taskId: null,
  agent: "scout",
  status: "running",
  answer: null,
  durationMs: null,
  maxTurns: null,
  failure: null,
  ...input,
});

const gateRecord = (input: Partial<GateRecord> & { readonly gate: string }): GateRecord => ({
  runId: "run:one",
  status: "pending",
  tool: "bash",
  taskId: null,
  taskIds: [],
  childRunIds: [],
  requestedAt: 1_000,
  deadline: 0,
  decision: null,
  decidedBy: null,
  reason: null,
  ...input,
});

const view = (
  runs: readonly RunView[],
  gates: readonly GateRecord[] = [],
  requests: readonly RequestRecord[] = [],
): SessionView => ({
  runs,
  lanes: laneViews(runs),
  gates,
  requests,
  reviews: [],
});

const noActivity = new Map<string, RunActivity>();

it("the projection lists one parent row and its children, newest run first", () => {
  const fanout = runView({
    runId: "run:fanout",
    definition: "fanout",
    status: "running",
    children: [
      childView({ child: 0, runId: "run:fanout:child:0" }),
      childView({ child: 1, runId: "run:fanout:child:1" }),
    ],
  });
  const single = runView({ runId: "run:single", status: "answered" });

  const snapshot = projectSnapshot({
    view: view([single, fanout]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });

  assert.deepStrictEqual(
    EffectArray.map(snapshot.rows, (row) => row.id),
    ["run:run:fanout", "child:run:fanout:child:1", "child:run:fanout:child:0", "run:run:single"],
  );
  assert.deepStrictEqual(snapshot.rows[0], {
    id: "run:run:fanout",
    runId: "run:fanout",
    parentId: null,
    childCount: 2,
    label: "fanout",
    lane: "default",
    status: "running",
    conversationId: null,
    taskId: null,
    gates: [],
    requests: [],
    tool: null,
    slot: null,
    idleMs: null,
    durationMs: null,
    diagnostic: null,
  });
  assert.strictEqual(snapshot.rows[1]?.parentId, "run:run:fanout");
  assert.strictEqual(snapshot.rows[1]?.childCount, 0);
  assert.strictEqual(snapshot.rows[3]?.childCount, 0);
});

it("a single run whose definition is named fanout stays one row", () => {
  const named = runView({
    runId: "run:named",
    definition: "fanout",
    status: "running",
    children: [childView({ child: 0, runId: "run:named" })],
  });
  const snapshot = projectSnapshot({
    view: view([named]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.deepStrictEqual(
    EffectArray.map(snapshot.rows, (row) => row.id),
    ["run:run:named"],
  );
  assert.strictEqual(snapshot.rows[0]?.childCount, 0);
  assert.strictEqual(snapshot.rows[0]?.parentId, null);
});

it("a projected row carries the committed status, not a live busy marker", () => {
  const snapshot = projectSnapshot({
    view: view([runView({ runId: "run:one", status: "waiting" })]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.strictEqual(snapshot.rows[0]?.status, "waiting");
  assert.ok(!("busy" in snapshot));
});

it("a projected row carries tool activity and an age", () => {
  const running = runView({ runId: "run:one", status: "running" });
  const snapshot = projectSnapshot({
    view: view([running]),
    activity: new Map<string, RunActivity>([
      ["run:one", { tool: "bash", slot: "running", turns: 2, at: 1_000 }],
    ]),
    now: 4_000,
    revision: 1,
  });
  const row = snapshot.rows[0];
  assert.strictEqual(row?.tool, "bash");
  assert.strictEqual(row?.slot, "running");
  assert.strictEqual(row?.idleMs, 3_000);
});

it("a projected row without activity is explicit", () => {
  const snapshot = projectSnapshot({
    view: view([runView({ runId: "run:one", status: "running" })]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  const row = snapshot.rows[0];
  assert.strictEqual(row?.tool, null);
  assert.strictEqual(row?.slot, null);
  assert.strictEqual(row?.idleMs, null);
});

it("a finished row carries a fixed duration and drops stale activity", () => {
  const snapshot = projectSnapshot({
    view: view([runView({ runId: "run:one", status: "stopped", durationMs: 12_000 })]),
    activity: new Map<string, RunActivity>([
      ["run:one", { tool: "bash", slot: "running", turns: 2, at: 1_000 }],
    ]),
    now: 4_000,
    revision: 1,
  });
  const row = snapshot.rows[0];
  assert.strictEqual(row?.durationMs, 12_000);
  assert.strictEqual(row?.tool, null);
  assert.strictEqual(row?.slot, null);
  assert.strictEqual(row?.idleMs, null);
});

it("a projected row carries the detail the expansion block reads", () => {
  const snapshot = projectSnapshot({
    view: view([
      runView({
        runId: "run:one",
        definition: "deployer",
        lane: "coding",
        status: "waiting",
        conversationId: 7,
        taskId: 12,
        gates: ["deploy"],
        diagnostic: "missing deployer",
      }),
    ]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  const row = snapshot.rows[0];
  assert.deepStrictEqual(row?.gates, ["deploy"]);
  assert.strictEqual(row?.diagnostic, "missing deployer");
  assert.strictEqual(row?.conversationId, 7);
  assert.strictEqual(row?.taskId, 12);
  assert.strictEqual(row?.label, "deployer");
  assert.strictEqual(row?.lane, "coding");
});

it("a projection carries no answer text", () => {
  const snapshot = projectSnapshot({
    view: view([
      runView({
        runId: "run:one",
        status: "answered",
        answer: "deployed",
        children: [
          childView({ child: 0, runId: "run:one", status: "answered", answer: "deployed" }),
        ],
      }),
    ]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  for (const row of snapshot.rows) assert.ok(!("answer" in row));
  assert.ok(!EffectString.includes(jsonText(snapshot), "deployed"));
});

it("lane counters in the snapshot equal the existing lane derivation", () => {
  const runs = [
    runView({
      runId: "run:coding",
      lane: "coding",
      status: "running",
      children: [childView({ child: 0, runId: "run:coding", status: "running" })],
    }),
    runView({ runId: "run:review", lane: "review", status: "answered" }),
  ];
  const snapshot = projectSnapshot({
    view: view(runs),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.deepStrictEqual(snapshot.lanes, laneViews(runs));
});

it("counters name running, queued, waiting and pending gates", () => {
  const runs = [
    runView({
      runId: "run:fanout",
      definition: "fanout",
      status: "running",
      children: [
        childView({ child: 0, runId: "run:fanout:0", status: "running" }),
        childView({ child: 1, runId: "run:fanout:1", status: "queued" }),
        childView({ child: 2, runId: "run:fanout:2", status: "waiting" }),
      ],
    }),
  ];
  const gates = [
    gateRecord({ runId: "run:fanout", gate: "deploy", requestedAt: 1_000 }),
    gateRecord({ runId: "run:fanout", gate: "smoke", requestedAt: 2_000 }),
  ];
  const snapshot = projectSnapshot({
    view: view(runs, gates),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.deepStrictEqual(snapshot.counts, {
    running: 1,
    queued: 1,
    waiting: 1,
    gates: 2,
    requests: 0,
  });
  const visible = (counts: typeof snapshot.counts): boolean =>
    counts.running + counts.queued + counts.waiting + counts.gates > 0;
  assert.strictEqual(visible(snapshot.counts), true);
});

it("a terminal run stays a row and stops keeping the strip visible", () => {
  const snapshot = projectSnapshot({
    view: view([runView({ runId: "run:one", status: "answered" })]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.strictEqual(snapshot.rows.length, 1);
  assert.deepStrictEqual(snapshot.counts, {
    running: 0,
    queued: 0,
    waiting: 0,
    gates: 0,
    requests: 0,
  });
  const visible =
    snapshot.counts.running +
      snapshot.counts.queued +
      snapshot.counts.waiting +
      snapshot.counts.gates >
    0;
  assert.strictEqual(visible, false);
});

it("a pending gate carries the fields the expansion block reads", () => {
  const runs = [runView({ runId: "run:one", lane: "coding", status: "waiting" })];
  const snapshot = projectSnapshot({
    view: view(runs, [
      gateRecord({
        runId: "run:one",
        gate: "deploy",
        tool: "bash",
        requestedAt: 1_000,
        childRunIds: ["run:child"],
      }),
    ]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  const gate = snapshot.gates[0];
  assert.strictEqual(gate?.id, "gate:run:one:deploy");
  assert.strictEqual(gate?.runId, "run:one");
  assert.strictEqual(gate?.gate, "deploy");
  assert.strictEqual(gate?.lane, "coding");
  assert.strictEqual(gate?.tool, "bash");
  assert.deepStrictEqual(gate?.childRunIds, ["run:child"]);
  assert.strictEqual(gate?.idleMs, 3_000);
  for (const key of ["decision", "decidedBy", "reason"]) {
    assert.ok(!(key in (gate as object)), `gate row owns ${key}`);
  }
});

it("a child row carries only the gates whose record names that child", () => {
  const runs = [
    runView({
      runId: "run:fanout",
      definition: "fanout",
      lane: "coding",
      status: "waiting",
      gates: ["deploy"],
      children: [
        childView({ child: 0, runId: "run:fanout:child:0", status: "waiting" }),
        childView({ child: 1, runId: "run:fanout:child:1", status: "running" }),
      ],
    }),
  ];
  const snapshot = projectSnapshot({
    view: view(runs, [
      gateRecord({
        runId: "run:fanout",
        gate: "deploy",
        childRunIds: ["run:fanout:child:0"],
      }),
    ]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  const waitingChild = Option.getOrUndefined(
    EffectArray.findFirst(snapshot.rows, (row) => row.runId === "run:fanout:child:0"),
  );
  const runningChild = Option.getOrUndefined(
    EffectArray.findFirst(snapshot.rows, (row) => row.runId === "run:fanout:child:1"),
  );
  assert.deepStrictEqual(waitingChild?.gates, ["deploy"]);
  assert.deepStrictEqual(runningChild?.gates, []);
});

it("a view larger than the live window keeps the newest rows and reports the omitted count", () => {
  const runs = Array.from({ length: STATUS_RUN_LIMIT }, (_, index) =>
    runView({ runId: `run:${index}`, status: "answered" }),
  );
  const snapshot = projectSnapshot({
    view: { ...view(runs), omitted: 5 },
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });
  assert.strictEqual(snapshot.rows.length, STATUS_RUN_LIMIT);
  assert.strictEqual(snapshot.omitted, 5);
});

it("two projections of the same state are equivalent", () => {
  const runs = [runView({ runId: "run:one", status: "running" })];
  const input = {
    view: view(runs),
    activity: new Map<string, RunActivity>([
      ["run:one", { tool: "bash", slot: "running", turns: 1, at: 1_000 }],
    ]),
    now: 4_000,
    revision: 1,
  };
  assert.strictEqual(
    InspectorSnapshotEquivalence(projectSnapshot(input), projectSnapshot(input)),
    true,
  );
});

it("one changed age is not equivalent", () => {
  const input = {
    view: view([runView({ runId: "run:one", status: "running" })]),
    activity: new Map<string, RunActivity>([
      ["run:one", { tool: "bash", slot: "running", turns: 1, at: 1_000 }],
    ]),
    revision: 1,
  };
  assert.strictEqual(
    InspectorSnapshotEquivalence(
      projectSnapshot({ ...input, now: 4_000 }),
      projectSnapshot({ ...input, now: 5_000 }),
    ),
    false,
  );
});

it("a revision alone is not a change", () => {
  const input = {
    view: view([runView({ runId: "run:one", status: "running" })]),
    activity: noActivity,
    now: 4_000,
  };
  assert.strictEqual(
    InspectorSnapshotEquivalence(
      projectSnapshot({ ...input, revision: 1 }),
      projectSnapshot({ ...input, revision: 2 }),
    ),
    true,
  );
});

const requestRecord = (
  input: Partial<RequestRecord> & { readonly requestId: string },
): RequestRecord => ({
  runId: "run:one",
  childRunId: "run:one",
  conversationId: 12,
  prompt: "Which environment?",
  options: [
    { label: "staging", description: null, recommended: false },
    { label: "production", description: null, recommended: false },
  ],
  allowOther: true,
  status: "pending",
  taskIds: [7],
  requestedAt: 1_000,
  deadline: 9_000,
  answer: null,
  answeredBy: null,
  reason: null,
  ...input,
});

it("the inspector lists a pending request", () => {
  const record = requestRecord({ requestId: "12:c1" });
  const snapshot = projectSnapshot({
    view: view(
      [runView({ runId: "run:one", status: "waiting", requests: ["12:c1"] })],
      [],
      [record],
    ),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });

  assert.deepStrictEqual(snapshot.rows[0]?.requests, ["12:c1"]);
  assert.strictEqual(snapshot.requests.length, 1);
  assert.strictEqual(snapshot.requests[0]?.prompt, "Which environment?");
  assert.strictEqual(snapshot.requests[0]?.deadline, 9_000);
  assert.deepStrictEqual(snapshot.requests[0]?.options, ["staging", "production"]);
  assert.strictEqual(snapshot.counts.requests, 1);
});

it("a decided request leaves the fanout child row", () => {
  const record = requestRecord({
    requestId: "12:c1",
    childRunId: "run:fanout:0",
    status: "answered",
    answer: "staging",
  });
  const snapshot = projectSnapshot({
    view: view(
      [
        runView({
          runId: "run:fanout",
          definition: "fanout",
          status: "running",
          children: [childView({ child: 0, runId: "run:fanout:0", status: "running" })],
        }),
      ],
      [],
      [record],
    ),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });

  const child = Option.getOrUndefined(
    EffectArray.findFirst(snapshot.rows, (row) => row.id === "child:run:fanout:0"),
  );
  assert.deepStrictEqual(child?.requests, []);
  assert.strictEqual(snapshot.requests.length, 0);
});

it("an expired request leaves the surfaces", () => {
  const record = requestRecord({ requestId: "12:c1", deadline: 3_000 });
  const snapshot = projectSnapshot({
    view: view([runView({ runId: "run:one", status: "waiting" })], [], [record]),
    activity: noActivity,
    now: 4_000,
    revision: 1,
  });

  assert.deepStrictEqual(snapshot.rows[0]?.requests, []);
  assert.strictEqual(snapshot.requests.length, 0);
  assert.strictEqual(snapshot.counts.requests, 0);
});
