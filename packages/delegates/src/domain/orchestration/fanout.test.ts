/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  Harness,
  MemoryStorage,
  type HarnessInspection,
  type RunningTask,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { jsonText, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, writeText } from "../../../test-support/platform.ts";
import { capArbitrary } from "../../../test-support/arbitraries.ts";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, presets } from "../definitions.ts";
import { DEFAULTS, type DelegatesConfig } from "../../runtime/config.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { type SessionIdentity, type SessionRuntime } from "../../runtime/session.ts";
import { DurableBridge, HarnessFailure, type HarnessClosed } from "../../runtime/bridge.ts";
import type { HandleAccessor } from "../../runtime/handle.ts";

import { launch, type HostDefaults } from "./launch.ts";
import { available, liveCounts, type AdmissionHost } from "./admission.ts";
import { createDelegatesRegistry, installRunTasks } from "../../runtime/extensions.ts";
import { SkillsCatalogue } from "../skills.ts";
import {
  createFanoutTask,
  type FanoutHooks,
  type FanoutInput,
  type FanoutState,
} from "./fanout.ts";
import { createRunTask, RunDoc, RunIndexDoc, type RunResult } from "../run-records.ts";
import { viewRun, viewSession } from "../view.ts";
import { waitFor } from "../../../test-support/wait.ts";
import { openTestSession, runIn } from "../../../test-support/seams.ts";
import { makeSettleSignal } from "../settlement.ts";
import { CommitService } from "../../runtime/commit.ts";
import { Array as EffectArray, Effect, Ref, Schema } from "effect";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const config = (overrides: Partial<Omit<DelegatesConfig, "diagnostics">>): DelegatesConfig => ({
  ...DEFAULTS,
  ...overrides,
  diagnostics: [],
});

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-fanout-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

/**
 * A session accessor for a harness a fixture opens itself: a fanout's phases read one
 * thing off the session — its bridge — so this one carries a bridge over the calls the
 * phase makes and nothing else. A real session fills the same slot from the graph.
 */
const sessionAccessor = (): Ref.Ref<HandleAccessor | undefined> => {
  const call = <A>(
    operation: (context: Context) => Promise<A>,
  ): Effect.Effect<A, HarnessClosed | HarnessFailure> =>
    Effect.tryPromise({
      try: () => operation(BACKGROUND_CONTEXT),
      catch: (cause) =>
        HarnessFailure.make({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  const bridge = DurableBridge.of({ call, closed: Effect.undefined });
  // Only `bridge` is read at commit time: this fixture has no graph around its harness.
  return Ref.makeUnsafe<HandleAccessor | undefined>({
    runtime: { bridge } as SessionRuntime,
    close: () => Promise.resolve(),
  });
};

const deferred = (): { readonly promise: Promise<void>; readonly release: () => void } => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const six = EffectArray.map(
  ["scout", "builder", "reviewer", "scout", "builder", "reviewer"],
  (agent, index) => ({
    agent,
    task: `task ${index}`,
  }),
);

it("a fanout of six runs at most four generations at once", async () => {
  const source = stubHostSource({ delayMs: 15 });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "review", agents: six },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(result.view.status, "answered");
    assert.strictEqual(result.view.children.length, 6);
    assert.deepStrictEqual(
      EffectArray.map(result.view.children, (child) => child.status),
      Array.from({ length: 6 }, () => "answered"),
    );
    assert.ok(source.maxConcurrent <= 4, String(source.maxConcurrent));
  } finally {
    await runtime.close();
  }
});

it("the session ceiling throttles two concurrent fanouts", async () => {
  const source = stubHostSource({ delayMs: 15 });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
    config: config({ laneCap: 10, sessionCeiling: 8 }),
  });
  try {
    const deps = { runtime, catalogue: createCatalogue(), host, waitMs: 30_000 };
    await Promise.all([
      runIn(runtime, launch({ kind: "fanout", lane: "a", agents: six }, deps)),
      runIn(runtime, launch({ kind: "fanout", lane: "b", agents: six }, deps)),
    ]);
    assert.ok(source.maxConcurrent <= 8, String(source.maxConcurrent));
  } finally {
    await runtime.close();
  }
  // Both launches share one budget of `waitMs`, so the wall must outlast that
  // budget: a stall then fails on the launch result, not as a bare timeout.
}, 40_000);

it("fail-fast aborts the other children and reports the failing child", async () => {
  const source = stubHostSource({ failAt: [2], delayAt: { 1: 0, 2: 0, 3: 2_000, 4: 2_000 } });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "review", agents: six, policy: "failFast" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(result.view.status, "failed");
    assert.ok(result.view.children.length < 6, String(result.view.children.length));
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.diagnostic?.includes("child 1"), result.view.diagnostic ?? "");
    assert.ok(
      EffectArray.some(result.view.children, (child) => child.status === "stopped"),
      jsonText(result.view.children),
    );
  } finally {
    await runtime.close();
  }
});

it("caps come from delegates.json and survive a reopen", async () => {
  const identity = await identityFor("s-1");
  await writeText(
    join(identity.agentDir, "delegates.json"),
    jsonText({ caps: { laneCap: 2, sessionCeiling: 3 } }),
  );
  const source = stubHostSource({ delayMs: 15 });
  const first = await openTestSession({
    identity,
    models: new HostModelAdapter(source),
  });
  try {
    assert.strictEqual(first.config.laneCap, 2);
    await runIn(
      first,
      launch(
        { kind: "fanout", lane: "review", agents: six },
        { runtime: first, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.ok(source.maxConcurrent <= 2, String(source.maxConcurrent));
  } finally {
    await first.close();
  }
  const second = await openTestSession({ identity, models: new HostModelAdapter(source) });
  try {
    assert.strictEqual(second.config.laneCap, 2);
    await runIn(
      second,
      launch(
        { kind: "fanout", lane: "review", agents: six },
        { runtime: second, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.ok(source.maxConcurrent <= 2, String(source.maxConcurrent));
  } finally {
    await second.close();
  }
});

it("fail-fast admits no child after the failing one", async () => {
  const source = stubHostSource({ failAt: [1] });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
    config: config({ laneCap: 1, sessionCeiling: 8 }),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "review", agents: six, policy: "failFast" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(result.view.status, "failed");
    assert.strictEqual(result.view.children.length, 1);
    assert.strictEqual(result.view.children[0]?.status, "failed");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.diagnostic?.includes("child 0"), result.view.diagnostic ?? "");
  } finally {
    await runtime.close();
  }
});

it("the policy defaults to allSettled", async () => {
  const source = stubHostSource({ failAt: [2] });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "review", agents: six },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(result.view.children.length, 6);
    assert.strictEqual(result.view.children[1]?.status, "failed");
    assert.strictEqual(result.view.status, "failed");
  } finally {
    await runtime.close();
  }
});

it("a single launch over the ceiling parks queued and is admitted later", async () => {
  const hold = deferred();
  const source = stubHostSource({ hold: () => hold.promise });
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
    config: config({ sessionCeiling: 1 }),
  });
  try {
    const first = runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "first" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    let firstRunId: string | undefined;
    for (let i = 0; i < 100; i += 1) {
      const index = await runtime.snapshot(RunIndexDoc);
      firstRunId = index?.runIds[0];
      if (firstRunId !== undefined) {
        const viewed = await runIn(runtime, viewRun(firstRunId, runtime));
        if (viewed.status === "running") break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(firstRunId !== undefined);
    const second = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "second" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 100 },
      ),
    );
    assert.strictEqual(second.view.status, "queued");
    const queuedDoc = await runtime.snapshot(RunDoc, second.view.runId);
    assert.notStrictEqual(queuedDoc?.taskId, null);

    hold.release();
    await first;
    const settled = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "second" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(settled.view.status, "answered");
    assert.strictEqual(settled.view.runId, second.view.runId);
    assert.ok(source.maxConcurrent <= 1, String(source.maxConcurrent));
    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 2);
  } finally {
    await runtime.close();
  }
}, 20_000);

it.prop(
  "admission never overshoots a cap",
  {
    laneCap: capArbitrary,
    laneLive: capArbitrary,
    sessionCeiling: capArbitrary,
    sessionLive: capArbitrary,
  },
  ({ laneCap, laneLive, sessionCeiling, sessionLive }) => {
    const room = available(laneCap, laneLive, sessionCeiling, sessionLive);
    assert.ok(room >= 0);
    assert.ok(room <= Math.max(0, laneCap - laneLive));
    assert.ok(room <= Math.max(0, sessionCeiling - sessionLive));
    if (laneCap - laneLive <= 0 || sessionCeiling - sessionLive <= 0) {
      assert.strictEqual(room, 0);
    } else {
      assert.strictEqual(room, Math.min(laneCap - laneLive, sessionCeiling - sessionLive));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("a fanout reserves another fanout's created-but-pending children", async () => {
  const record = (id: number, status: string) => ({
    id,
    kind: "delegates.run",
    input: { lane: "review" },
    state: { status },
  });
  const admission: AdmissionHost = {
    inspect: async () =>
      ({
        tasks: [{ record: record(1, "pending") }, { record: record(2, "pending") }],
      }) as unknown as HarnessInspection,
    caps: () => ({ laneCap: 2, sessionCeiling: 2 }),
    pollMs: 60_000,
  };
  const installed = createDelegatesRegistry({
    skills: SkillsCatalogue.make(),
    session: sessionAccessor(),
  });
  const tasks = installRunTasks(installed.registry, {
    admission,
    skills: SkillsCatalogue.make(),
    session: sessionAccessor(),
  });
  const registry = installed.registry;
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: new HostModelAdapter(stubHostSource()), registry },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { extensions: [], tools: [] },
    });
    harness.resume();
    const input: FanoutInput = {
      runId: "run:probe#1",
      lane: "review",
      children: [
        { agent: "scout", task: "first", definition: presets[0]!, maxTurns: 10 },
        { agent: "scout", task: "second", definition: presets[0]!, maxTurns: 10 },
      ],
      host,
      maxTurns: 10,
      policy: "allSettled",
      review: false,
    };
    const taskId = await harness.commit(
      async (tx) =>
        tx.createTask(tasks.fanout, input, {
          ownership: { kind: "conversation" },
          conversationId: root.id,
        }),
      BACKGROUND_CONTEXT,
    );
    let task = await harness.getTask(taskId, BACKGROUND_CONTEXT);
    for (let i = 0; i < 200; i += 1) {
      if (task?.state.status !== "pending" && task?.state.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
      task = await harness.getTask(taskId, BACKGROUND_CONTEXT);
    }
    assert.ok(task !== undefined);
    assert.strictEqual(task.state.status, "sleeping");
    const checkpoint = task.state.checkpoint as unknown as FanoutState;
    assert.strictEqual(checkpoint.admitted, 0);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}, 20_000);

it("a rejected admit commit surfaces one typed HarnessFailure", async () => {
  let attempts = 0;
  const failure = HarnessFailure.make({ reason: "disk", cause: new Error("disk") });
  const failingService = CommitService.of({
    commit: Effect.fn("CommitService.commit")(function* () {
      attempts += 1;
      return yield* failure;
    }),
  });
  const admission: AdmissionHost = {
    inspect: async () => ({ tasks: [] }) as unknown as HarnessInspection,
    caps: () => ({ laneCap: 0, sessionCeiling: 0 }),
    pollMs: 60_000,
  };
  const fanout = createFanoutTask(
    admission,
    createRunTask(admission, SkillsCatalogue.make(), () => failingService),
    () => failingService,
    makeSettleSignal(),
  );
  const input: FanoutInput = {
    runId: "run:fanout:failing",
    lane: "review",
    children: [{ agent: "scout", task: "only", definition: presets[0]!, maxTurns: 10 }],
    host,
    maxTurns: 10,
    policy: "allSettled",
    review: false,
  };
  // The admit phase reaches its commit with one runtime read; nothing else is mocked.
  const runtime = {
    ownedTasks: async () => [],
  } as unknown as TaskRuntime<FanoutInput, FanoutState, RunResult, FanoutHooks>;
  const stamp = {
    input,
    state: {
      status: "running",
      checkpoint: { phase: "admit", input, admitted: 1, childTaskIds: [null], childRunIds: [""] },
    },
  } as unknown as RunningTask<
    FanoutInput,
    Extract<FanoutState, { readonly phase: "admit" }>,
    RunResult
  >;

  const rejected = await fanout.definition.phases.admit(stamp, runtime, BACKGROUND_CONTEXT).then(
    () => undefined,
    (error: unknown) => error,
  );

  assert.ok(Schema.is(HarnessFailure)(rejected), jsonText(rejected));
  assert.strictEqual(attempts, 1);
});

it("live counts merge direct owned tasks without double counting", () => {
  const record = (id: number, lane: string, status: string) => ({
    id,
    kind: "delegates.run",
    input: { lane },
    state: { status, ...(status === "sleeping" ? { signals: [{}] } : {}) },
  });
  const inspection = {
    tasks: [{ record: record(1, "review", "running") }],
  } as unknown as Parameters<typeof liveCounts>[0];
  assert.deepStrictEqual(
    liveCounts(inspection, "review", {
      ownedTasks: [
        record(1, "review", "running"),
        record(2, "review", "sleeping"),
      ] as unknown as NonNullable<NonNullable<Parameters<typeof liveCounts>[2]>["ownedTasks"]>,
    }),
    { laneLive: 2, sessionLive: 2 },
  );
});

it("admission arithmetic never exceeds either difference", () => {
  const values = [0, 1, 2, 3, 5, 8];
  for (const laneCap of values) {
    for (const laneLive of values) {
      for (const sessionCeiling of values) {
        for (const sessionLive of values) {
          const room = available(laneCap, laneLive, sessionCeiling, sessionLive);
          assert.ok(room >= 0);
          assert.ok(room <= Math.max(0, laneCap - laneLive));
          assert.ok(room <= Math.max(0, sessionCeiling - sessionLive));
          if (laneCap - laneLive <= 0 || sessionCeiling - sessionLive <= 0) {
            assert.strictEqual(room, 0);
          } else {
            assert.strictEqual(room, Math.min(laneCap - laneLive, sessionCeiling - sessionLive));
          }
        }
      }
    }
  }
});

it("status reports one row per child and lane counts", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "review", agents: six },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    const run = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.deepStrictEqual(
      EffectArray.map(run.children, (child) => child.status),
      Array.from({ length: 6 }, () => "answered"),
    );
    const session = await runIn(runtime, viewSession(runtime));
    assert.deepStrictEqual(session.lanes, [{ name: "review", running: 0, queued: 0, answered: 6 }]);
    assert.strictEqual(result.text, `Run ${result.view.runId}: 6 children answered`);
  } finally {
    await runtime.close();
  }
});

it("a run with a missing toolkit name reports the diagnostic", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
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
    const view = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.deepStrictEqual(view.missing, ["gone-extension"]);
  } finally {
    await runtime.close();
  }
});

it("a detached fanout returns one entry per child with an empty answer", async () => {
  const held = deferred();
  const source = stubHostSource({ text: "done", hold: () => held.promise, holdAt: [1, 2] });
  const runtime = await openTestSession({
    identity: await identityFor("s-detached"),
    models: new HostModelAdapter(source),
    storage: new MemoryStorage(),
  });
  const settled: string[] = [];
  runtime.settle.on((event) => settled.push(event.runId));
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
    assert.ok(
      result.view.status === "queued" ||
        result.view.status === "running" ||
        result.view.status === "waiting",
      result.view.status,
    );
    assert.strictEqual(result.view.children.length, 2);
    // A detached group is at work, not blocked on a decision: the launch text says so.
    assert.match(result.text, /^Run .* is (queued|running)\.$/, result.text);
    for (const child of result.view.children) {
      assert.strictEqual(child.answer, null);
      assert.ok(child.status === "queued" || child.status === "running", child.status);
    }
    const parent = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(parent?.execution, "detached");
    assert.strictEqual(parent?.childRunIds.length, 2);
    for (const runId of parent?.childRunIds ?? []) {
      const child = await runtime.snapshot(RunDoc, runId);
      assert.strictEqual(child?.execution, "detached");
      // The notice marks a child with ` · parent <run id>`; the group is that parent.
      assert.strictEqual(child?.parentRunId, result.view.runId);
    }
    held.release();
    await waitFor(
      async () => (await runIn(runtime, viewRun(result.view.runId, runtime))).status === "answered",
      "the detached fanout settles",
      10_000,
    );
    // The group is a run of its own: its resolution admits it to the settle notice.
    const group = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(group?.resolution, "answered");
    assert.strictEqual(group?.failure, null);
    assert.ok(settled.includes(result.view.runId), EffectArray.join(settled, ","));
  } finally {
    await runtime.close();
  }
}, 20_000);

it("per-child budgets resolve per child inside one group", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-budget"),
    models: new HostModelAdapter(stubHostSource({ text: "ok" })),
    storage: new MemoryStorage(),
    config: config({ maxTurnsCeiling: 150 }),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          maxTurns: 200,
          agents: [
            { agent: "scout", task: "first", maxTurns: 60 },
            { agent: "scout", task: "second" },
          ],
        },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    const parent = await runtime.snapshot(RunDoc, result.view.runId);
    const docs = [];
    for (const runId of parent?.childRunIds ?? []) {
      docs.push(await runtime.snapshot(RunDoc, runId));
    }
    assert.deepStrictEqual(
      EffectArray.map(docs, (doc) => doc?.maxTurns),
      [60, 150],
    );
    for (const doc of docs) {
      assert.ok(doc?.childConversationId !== null && doc?.childConversationId !== undefined);
      const agent = await runtime.harness.snapshot(
        AgentDoc,
        doc.childConversationId as never,
        BACKGROUND_CONTEXT,
      );
      assert.strictEqual(agent?.maxTurns, doc.maxTurns);
    }
  } finally {
    await runtime.close();
  }
}, 20_000);
