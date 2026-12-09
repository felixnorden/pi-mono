/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { MemoryStorage, type TaskGraph } from "@earendil-works/pi-durable";
import { Array as EffectArray, String as EffectString } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { makeTempDir } from "../../test-support/platform.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { waitFor } from "../../test-support/wait.ts";
import { createCatalogue, defineAgent } from "../domain/definitions.ts";
import { CODING_EXTENSION } from "../domain/names.ts";
import { control } from "../domain/orchestration/control.ts";
import { GateDoc } from "../domain/orchestration/gates.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import { viewRun } from "../domain/view.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { observeFamilyDoc, observeSessionDoc, observeTaskGraph } from "../runtime/observe.ts";

import { watchActivity, type RunActivity } from "./activity.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const catalogue = createCatalogue([deployer]);

const openRuntime = async (): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-activity-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(
      stubHostSource({
        text: "deployed",
        toolCall: { name: "bash", arguments: { command: "echo deploy" } },
      }),
    ),
    storage: new MemoryStorage(),
  });
};

interface ParkedRun {
  readonly runtime: TestSession;
  readonly runId: string;
  readonly childId: number;
  readonly taskId: number;
}

/** The shared Arrange: a real runtime, a gated run, and the ids a watch needs. */
const parkedRun = async (): Promise<ParkedRun> => {
  const runtime = await openRuntime();
  const result = await runIn(
    runtime,
    launch(
      { kind: "single", agent: "deployer", task: "deploy it" },
      { runtime, catalogue, host, waitMs: 10_000 },
    ),
  );
  const doc = await runtime.snapshot(RunDoc, result.view.runId);
  assert.ok(doc?.childConversationId !== null && doc?.childConversationId !== undefined);
  assert.ok(doc?.taskId !== null && doc?.taskId !== undefined);
  return {
    runtime,
    runId: result.view.runId,
    childId: doc.childConversationId,
    taskId: doc.taskId,
  };
};

const approve = async (run: ParkedRun): Promise<void> => {
  await runIn(
    run.runtime,
    control(
      { action: "approve", run: run.runId, gate: "deploy" },
      { runtime: run.runtime, wait: { policy: "settle", waitMs: 10_000 } },
    ),
  );
};

it("a parked tool call reports its name and slot status as activity", async () => {
  const run = await parkedRun();
  try {
    const activities: RunActivity[] = [];
    await watchActivity(run.runtime, run.childId, (activity) => activities.push(activity));
    const first = activities[0];
    assert.ok(first !== undefined, "the watch must report the value at attach");
    assert.strictEqual(first.tool, "bash");
    assert.strictEqual(first.slot, "sleeping");
    assert.strictEqual(first.turns, 1);
    assert.strictEqual(typeof first.at, "number");
  } finally {
    await run.runtime.close();
  }
});

it("activity arrives when the call resumes", async () => {
  const run = await parkedRun();
  const activities: RunActivity[] = [];
  try {
    await watchActivity(run.runtime, run.childId, (activity) => activities.push(activity));
    await approve(run);
    await waitFor(
      () => EffectArray.some(activities, (activity) => activity.slot === "done"),
      "the resumed call reported done",
    );
    const slots = EffectArray.dedupeAdjacent(
      EffectArray.map(
        EffectArray.filter(activities, (activity) => activity.tool === "bash"),
        (activity) => activity.slot,
      ),
    );
    assert.deepStrictEqual(slots, ["sleeping", "running", "done"]);
    assert.strictEqual(slots.at(-1), "done");
  } finally {
    await run.runtime.close();
  }
});

it("activity never carries transcript text", async () => {
  const run = await parkedRun();
  const activities: RunActivity[] = [];
  try {
    await watchActivity(run.runtime, run.childId, (activity) => activities.push(activity));
    await approve(run);
    for (const activity of activities) {
      for (const key of ["output", "details", "message", "answer"]) {
        assert.ok(!(key in activity), `activity owns ${key}`);
      }
    }
    const serialized = jsonText(activities);
    assert.ok(!EffectString.includes(serialized, "echo deploy"), serialized);
    assert.ok(!EffectString.includes(serialized, "deployed"), serialized);
  } finally {
    await run.runtime.close();
  }
});

it("detaching stops the watch", async () => {
  const run = await parkedRun();
  const activities: RunActivity[] = [];
  const ends: string[] = [];
  try {
    const detach = await watchActivity(
      run.runtime,
      run.childId,
      (activity) => activities.push(activity),
      (kind) => ends.push(kind),
    );
    detach();
    const before = activities.length;
    assert.doesNotThrow(() => detach());
    await approve(run);
    await waitFor(
      async () => (await runIn(run.runtime, viewRun(run.runId, run.runtime))).status === "answered",
      "the run settled after approval",
    );
    assert.strictEqual(activities.length, before);
    assert.deepStrictEqual(ends, []);
  } finally {
    await run.runtime.close();
  }
});

it("the watch ends once when the runtime closes", async () => {
  const run = await parkedRun();
  const activities: RunActivity[] = [];
  const ends: { readonly kind: string; readonly reason?: string }[] = [];
  let atEnd = 0;
  try {
    await watchActivity(
      run.runtime,
      run.childId,
      (activity) => activities.push(activity),
      (kind, reason) => {
        atEnd = activities.length;
        ends.push({ kind, ...(reason === undefined ? {} : { reason }) });
      },
    );
    await run.runtime.close();
    await waitFor(() => ends.length === 1, "the watch ended once");
    assert.strictEqual(ends[0]?.kind, "failed");
    assert.strictEqual(activities.length, atEnd);
  } finally {
    await run.runtime.close().catch(() => undefined);
  }
});

it("a conversation with no live document can still be watched", async () => {
  const run = await parkedRun();
  try {
    const activities: RunActivity[] = [];
    await watchActivity(run.runtime, run.runtime.root.id as unknown as number, (activity) =>
      activities.push(activity),
    );
    assert.deepStrictEqual(
      { tool: activities[0]?.tool, slot: activities[0]?.slot, turns: activities[0]?.turns },
      { tool: null, slot: null, turns: 0 },
    );
  } finally {
    await run.runtime.close();
  }
});

interface Recorded<T> {
  readonly values: Readonly<T>[];
  readonly ends: { readonly kind: "ended" | "failed"; readonly reason?: string }[];
}

const recorder = <T>(): Recorded<T> & {
  sink: {
    advance: (value: Readonly<T>) => void;
    end: (kind: "ended" | "failed", reason?: string) => void;
  };
} => {
  const values: Readonly<T>[] = [];
  const ends: { kind: "ended" | "failed"; reason?: string }[] = [];
  return {
    values,
    ends,
    sink: {
      advance: (value) => values.push(value),
      end: (kind, reason) => ends.push({ kind, ...(reason === undefined ? {} : { reason }) }),
    },
  };
};

it("a session-document observation delivers the value at attach", async () => {
  const run = await parkedRun();
  try {
    const recorded = recorder<{ runIds: string[] }>();
    const detach = await observeSessionDoc(run.runtime, RunIndexDoc, recorded.sink);
    assert.ok(recorded.values[0]?.runIds.includes(run.runId));
    assert.strictEqual(typeof detach, "function");
  } finally {
    await run.runtime.close();
  }
});

it("a family observation addresses one run by key", async () => {
  const run = await parkedRun();
  try {
    const recorded = recorder<{ definition: string; childConversationId: number | null }>();
    await observeFamilyDoc(run.runtime, RunDoc, run.runId, recorded.sink);
    assert.strictEqual(recorded.values[0]?.definition, "deployer");
    assert.strictEqual(recorded.values[0]?.childConversationId, run.childId);

    const absent = recorder<{ definition: string }>();
    const refused = await observeFamilyDoc(run.runtime, RunDoc, "run-absent#1", absent.sink);
    assert.strictEqual(refused, undefined);
  } finally {
    await run.runtime.close();
  }
});

it("an index observation pushes once per committed change", async () => {
  const run = await parkedRun();
  try {
    const recorded = recorder<{ runIds: string[] }>();
    await observeSessionDoc(run.runtime, RunIndexDoc, recorded.sink);
    const before = recorded.values.length;

    const second = await runIn(
      run.runtime,
      launch(
        { kind: "single", agent: "deployer", task: "deploy again" },
        { runtime: run.runtime, catalogue, host, waitMs: 100 },
      ),
    );
    await waitFor(() => recorded.values.length > before, "the index observation saw the new run");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(recorded.values.length, before + 1);
    assert.ok(recorded.values.at(-1)?.runIds.includes(second.view.runId));

    // An unrelated family write at another address must not push the index.
    const afterIndex = recorded.values.length;
    await run.runtime.harness.commit(async (tx) => {
      const gate = await tx.doc(GateDoc, "run:unrelated:deploy", {
        runId: "run:unrelated",
        gate: "deploy",
      });
      gate.status = "pending";
      gate.requestedAt = 1_000;
    }, BACKGROUND_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(recorded.values.length, afterIndex);
  } finally {
    await run.runtime.close();
  }
});

it("an absent address is refused, not invented", async () => {
  const run = await parkedRun();
  try {
    const recorded = recorder<{ gate: string }>();
    const detach = await observeFamilyDoc(run.runtime, GateDoc, "absent:none", recorded.sink);
    assert.strictEqual(detach, undefined);
    assert.deepStrictEqual(recorded.values, []);
  } finally {
    await run.runtime.close();
  }
});

const observeGraph = async (
  run: ParkedRun,
  sink: (graph: Readonly<TaskGraph>) => void,
): Promise<() => void> => observeTaskGraph(run.runtime, { advance: sink, end: () => {} });

it("a task-graph observation reports the parked task at attach", async () => {
  const run = await parkedRun();
  try {
    let attached: Readonly<TaskGraph> | undefined;
    await observeGraph(run, (graph) => {
      attached = graph;
    });
    assert.ok(attached !== undefined);
    const node = attached.tasks[String(run.taskId)];
    assert.ok(node !== undefined, "the parked task is in the graph");
    assert.strictEqual(node.state.status, "sleeping");
    // The run task lives in the root conversation and owns the child one.
    assert.strictEqual(node.conversationId, run.runtime.root.id);
    assert.ok(node.conversations.includes(run.childId as never));
  } finally {
    await run.runtime.close();
  }
});

it("a task-graph observation pushes on the park and on the resume", async () => {
  const run = await parkedRun();
  const graphs: Readonly<TaskGraph>[] = [];
  try {
    await observeGraph(run, (graph) => graphs.push(graph));
    const first = graphs.length;
    await approve(run);
    await waitFor(
      () => graphs.length >= first + 2 && graphs.at(-1)?.tasks[String(run.taskId)] === undefined,
      "the graph dropped the settled task",
    );
    assert.ok(graphs.length >= 3);
    for (let index = 1; index < graphs.length; index += 1) {
      assert.notDeepEqual(graphs[index], graphs[index - 1]);
    }
    assert.strictEqual(graphs.at(-1)?.tasks[String(run.taskId)], undefined);
  } finally {
    await run.runtime.close();
  }
});

it("a task-graph observation is never absent and ends once when the session closes", async () => {
  const run = await parkedRun();
  const ends: string[] = [];
  let advances = 0;
  try {
    const detach = await observeTaskGraph(run.runtime, {
      advance: () => {
        advances += 1;
      },
      end: (kind) => ends.push(kind),
    });
    assert.strictEqual(typeof detach, "function");
    const before = advances;
    await run.runtime.close();
    await waitFor(() => ends.length === 1, "the graph observation ended once");
    assert.strictEqual(ends[0], "failed");
    assert.strictEqual(advances, before);
  } finally {
    await run.runtime.close().catch(() => undefined);
  }
});

it("an observation carries no transcript text", async () => {
  const run = await parkedRun();
  const activities: RunActivity[] = [];
  const values: unknown[] = [];
  try {
    await watchActivity(run.runtime, run.childId, (activity) => activities.push(activity));
    await observeFamilyDoc(run.runtime, RunDoc, run.runId, {
      advance: (value) => values.push(value),
      end: () => {},
    });
    await approve(run);
    const serialized = jsonText({ activities, values });
    assert.ok(!EffectString.includes(serialized, "echo deploy"), serialized);
    assert.ok(!EffectString.includes(serialized, "deployed"), serialized);
  } finally {
    await run.runtime.close();
  }
});
