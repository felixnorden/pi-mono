/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../test-support/platform.ts";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Array as EffectArray, Context, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import { countingRuntime } from "../../test-support/counting-runtime.ts";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { createCatalogue } from "../domain/definitions.ts";
import type { GateRecord } from "../domain/orchestration/gates.ts";
import type { RequestRecord } from "../domain/orchestration/requests.ts";
import { RequestDoc, RequestIndexDoc, requestKey } from "../domain/orchestration/requests.ts";
import { launch } from "../domain/orchestration/launch.ts";
import type { ChildView, RunStatus, RunView, SessionView } from "../domain/view.ts";
import { viewSession } from "../domain/view.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";

import type { RunActivity } from "./activity.ts";
import {
  GATE_INDEX_ADDRESS,
  Inspector,
  REQUEST_INDEX_ADDRESS,
  RUN_INDEX_ADDRESS,
  TASK_GRAPH_ADDRESS,
  liveAddress,
  runAddress,
  type InspectorReadFailed,
} from "./inspector.ts";
import type { InspectorDeps } from "./inspector.ts";
import type { InspectorSnapshot } from "./snapshot.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";

const host = { model: { provider: "stub", modelId: "stub-1" }, thinkingLevel: "low" } as const;

const recordingLog = (): {
  readonly sink: LogSink;
  readonly entries: { level: LogLevel; code: string; fields: LogFields }[];
} => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  return {
    entries,
    sink: {
      write: (level, code, fields = {}) => {
        entries.push({ level, code, fields });
      },
    },
  };
};

const openRuntime = async (log?: LogSink): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-inspector-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const withRuntime = <A, E, R>(
  use: (runtime: TestSession) => Effect.Effect<A, E, R>,
  log?: LogSink,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => openRuntime(log)),
    use,
    (runtime) => Effect.promise(() => runtime.close()),
  );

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
  lanes: [],
  gates,
  reviews: [],
  requests,
});

const scriptedViews = (
  sequence: readonly SessionView[],
): { readonly read: () => Promise<SessionView>; readonly reads: () => number } => {
  let reads = 0;
  return {
    read: () => {
      const index = Math.min(reads, sequence.length - 1);
      reads += 1;
      return Promise.resolve(sequence[index] as SessionView);
    },
    reads: () => reads,
  };
};

interface Built {
  readonly inspector: Inspector["Service"];
  readonly scope: Scope.Closeable;
}

const build = Effect.fn("buildInspector")(function* (
  deps: InspectorDeps,
  scope?: Scope.Closeable,
): Effect.fn.Return<Built, InspectorReadFailed> {
  const own = scope ?? (yield* Scope.make("sequential"));
  const context = yield* Effect.provideService(
    Layer.build(Inspector.layer(deps)),
    Scope.Scope,
    own,
  );
  return { inspector: Context.get(context, Inspector), scope: own };
});

const close = (built: Built): Effect.Effect<void> => Scope.close(built.scope, Exit.void);

/** Let real promise work run, then fail the test rather than hang. */
const until = Effect.fn("until")(function* (
  predicate: () => boolean,
  label: string,
): Effect.fn.Return<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    // The predicate depends on a real Promise-shaped host double, whose work only
    // runs on a real timer turn: `Effect.sleep` sits on the test `TestClock`,
    // which never advances here, and a scheduler yield is not enough.
    // oxlint-disable-next-line effecttsgo/global-timers -- the poll must let a real host double run
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
  }
  return yield* Effect.die(new Error(`condition not reached: ${label}`));
});

const collect = Effect.fn("collectChanges")(function* (
  inspector: Inspector["Service"],
): Effect.fn.Return<{ readonly seen: InspectorSnapshot[]; readonly fiber: Fiber.Fiber<void> }> {
  const seen: InspectorSnapshot[] = [];
  const fiber = yield* Effect.forkChild(
    inspector.changes.pipe(Stream.runForEach((snapshot) => Effect.sync(() => seen.push(snapshot)))),
  );
  yield* until(() => seen.length > 0, "the change stream replayed");
  return { seen, fiber };
});

const oneRunningView = (): SessionView =>
  view([
    runView({
      runId: "run:a",
      status: "running",
      conversationId: 10,
      children: [childView({ child: 0, runId: "run:a", conversationId: 10 })],
    }),
  ]);

it.effect("building the owner publishes revision 1 with the session's rows", () => {
  const log = recordingLog();
  return withRuntime(
    (runtime) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          runIn(
            runtime,
            launch(
              { kind: "single", agent: "scout", task: "look" },
              { runtime, catalogue: createCatalogue(), host, waitMs: 10_000 },
            ),
          ),
        );
        const counted = countingRuntime(runtime);
        const fake = fakeObservations();
        const built = yield* build({ runtime: counted.runtime, observe: fake });
        const snapshot = yield* built.inspector.snapshot;
        assert.strictEqual(snapshot.revision, 1);
        assert.strictEqual(snapshot.rows.length, 1);
        assert.strictEqual(counted.count("delegates.run-index"), 1);
        yield* close(built);
      }),
    log.sink,
  );
});

it.effect("one push folds once and publishes one revision", () => {
  const views = scriptedViews([
    oneRunningView(),
    view([
      runView({
        runId: "run:a",
        status: "answered",
        conversationId: 10,
        children: [childView({ child: 0, runId: "run:a", conversationId: 10, status: "answered" })],
      }),
    ]),
  ]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read });
      const first = yield* built.inspector.snapshot;
      const { seen, fiber } = yield* collect(built.inspector);
      const before = views.reads();
      fake.push(RUN_INDEX_ADDRESS);
      yield* until(() => seen.length >= 2, "the pushed change published");
      assert.deepStrictEqual(
        EffectArray.map(seen, (snapshot) => snapshot.revision),
        [1, 2],
      );
      assert.notStrictEqual(seen[1], first);
      assert.strictEqual(views.reads(), before + 1);
      yield* Fiber.interrupt(fiber);
      yield* close(built);
    }),
  );
});

it.effect("an activity arrival publishes from memory without a read", () => {
  const views = scriptedViews([oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: views.read,
        now: () => 4_000,
      });
      const { seen, fiber } = yield* collect(built.inspector);
      const before = views.reads();
      fake.pushActivity(liveAddress(10), { tool: "bash", slot: "running", turns: 2, at: 1_000 });
      yield* until(() => seen.length >= 2, "the activity published");
      const latest = seen.at(-1);
      assert.strictEqual(latest?.revision, 2);
      assert.strictEqual(latest?.rows[0]?.tool, "bash");
      assert.strictEqual(latest?.rows[0]?.slot, "running");
      assert.strictEqual(latest?.rows[0]?.idleMs, 3_000);
      assert.strictEqual(views.reads(), before);
      yield* Fiber.interrupt(fiber);
      yield* close(built);
    }),
  );
});

it.effect("an unchanged projection publishes nothing and keeps the revision", () => {
  const views = scriptedViews([oneRunningView(), oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read });
      const before = yield* built.inspector.snapshot;
      const readsBefore = views.reads();
      fake.push(RUN_INDEX_ADDRESS);
      yield* until(() => views.reads() > readsBefore, "the pushed change read");
      const after = yield* built.inspector.snapshot;
      assert.strictEqual(after, before);
      assert.strictEqual(after.revision, 1);
      assert.strictEqual(views.reads(), readsBefore + 1);
      yield* close(built);
    }),
  );
});

it.effect("one observation per address the projection names", () => {
  const current = view(
    [
      runView({
        runId: "run:single",
        status: "running",
        conversationId: 100,
        children: [
          childView({ child: 0, runId: "run:single", status: "running", conversationId: 100 }),
        ],
      }),
      runView({
        runId: "run:parent",
        definition: "fanout",
        status: "running",
        children: [
          childView({ child: 0, runId: "run:child1", status: "running", conversationId: 101 }),
          childView({ child: 1, runId: "run:child2", status: "running", conversationId: 102 }),
        ],
      }),
      runView({
        runId: "run:queued",
        status: "queued",
        children: [childView({ child: 0, runId: "run:queued", status: "queued" })],
      }),
    ],
    [gateRecord({ runId: "run:single", gate: "deploy" })],
  );
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: async () => current });
      assert.deepStrictEqual(
        [...fake.attaches].sort(),
        [
          GATE_INDEX_ADDRESS,
          REQUEST_INDEX_ADDRESS,
          TASK_GRAPH_ADDRESS,
          RUN_INDEX_ADDRESS,
          liveAddress(100),
          liveAddress(101),
          liveAddress(102),
          runAddress("run:child1"),
          runAddress("run:child2"),
          runAddress("run:parent"),
          runAddress("run:queued"),
          runAddress("run:single"),
          "gate:run:single:deploy",
        ].sort(),
      );
      yield* close(built);
    }),
  );
});

it.effect("a request index commit publishes the pending request", () => {
  const record: RequestRecord = {
    runId: "run:one",
    childRunId: "run:one",
    conversationId: 12,
    requestId: "12:c1",
    prompt: "Which environment?",
    options: [{ label: "staging", description: null, recommended: false }],
    allowOther: true,
    status: "pending",
    taskIds: [7],
    requestedAt: 1_000,
    deadline: 9_000,
    answer: null,
    answeredBy: null,
    reason: null,
  };
  const run = runView({ runId: "run:one", status: "running", conversationId: 12 });
  const views = scriptedViews([view([run]), view([run], [], [record])]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: views.read,
        now: () => 1_500,
      });
      fake.push(REQUEST_INDEX_ADDRESS);
      yield* until(() => views.reads() >= 2, "the request index fold");
      const snapshot = yield* built.inspector.snapshot;
      assert.deepStrictEqual(
        EffectArray.map(snapshot.requests, (row) => row.requestId),
        ["12:c1"],
      );
      assert.strictEqual(snapshot.counts.requests, 1);
      yield* close(built);
    }),
  );
});

it.effect("a committed request reaches the inspector without a restart", () =>
  withRuntime((runtime) =>
    Effect.gen(function* () {
      let reads = 0;
      const existing = yield* Effect.promise(() => runtime.snapshot(RequestIndexDoc));
      assert.strictEqual(existing, undefined, "the request index exists at open");
      const built = yield* build({
        runtime,
        view: () => {
          reads += 1;
          return runIn(runtime, viewSession(runtime));
        },
        now: () => 1_500,
      });
      yield* until(() => reads >= 1, "the first read");
      // Let every signal the build produced drain, so the commit is the only cause left.
      let stable = reads;
      for (;;) {
        // The wait is real time on purpose: it lets every produced signal drain,
        // so the commit is the only cause left. A scheduler yield would not wait.
        // oxlint-disable-next-line effecttsgo/global-timers -- the loop waits out a real signal drain, not a fiber turn
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
        if (reads === stable) break;
        stable = reads;
      }
      const before = reads;
      const key = requestKey(12, "call_1");
      yield* Effect.promise(() =>
        runtime.run((context) =>
          runtime.harness.commit(async (tx) => {
            const index = await tx.doc(RequestIndexDoc);
            index.rows.push({
              key,
              runId: "run:one",
              requestId: key,
              requestedAt: 1_000,
              deadline: 9_000,
              status: "pending",
            });
            const doc = await tx.doc(RequestDoc, key, { requestId: key });
            doc.runId = "run:one";
            doc.childRunId = "run:one";
            doc.conversationId = 12;
            doc.requestId = key;
            doc.prompt = "Which environment?";
            doc.options = [{ label: "staging", description: null, recommended: false }];
            doc.requestedAt = 1_000;
            doc.deadline = 9_000;
          }, context),
        ),
      );
      let requests: readonly string[] = [];
      for (let attempt = 0; attempt < 2_000 && requests.length === 0; attempt += 1) {
        const snapshot = yield* built.inspector.snapshot;
        requests = EffectArray.map(snapshot.requests, (row) => row.requestId);
        if (requests.length === 0) {
          // oxlint-disable-next-line effecttsgo/global-timers -- the poll must let a real host double run
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        }
      }
      assert.deepStrictEqual(requests, [key]);
      assert.ok(reads > before, "the commit did not trigger a read");
      yield* close(built);
    }),
  ),
);

it.effect("a row that turns terminal loses its run address and keeps its row", () => {
  const both = (aStatus: RunStatus, withA: boolean): SessionView =>
    view([
      ...(withA
        ? [
            runView({
              runId: "run:a",
              status: aStatus,
              conversationId: 10,
              children: [
                childView({ child: 0, runId: "run:a", conversationId: 10, status: aStatus }),
              ],
            }),
          ]
        : []),
      runView({
        runId: "run:b",
        status: "running",
        conversationId: 11,
        children: [childView({ child: 0, runId: "run:b", conversationId: 11, status: "running" })],
      }),
    ]);
  const views = scriptedViews([
    both("running", true),
    both("answered", true),
    both("answered", false),
  ]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read });
      fake.push(RUN_INDEX_ADDRESS);
      yield* until(() => views.reads() >= 2, "the first fold read");
      const afterFirst = yield* built.inspector.snapshot;
      assert.deepStrictEqual(EffectArray.map(afterFirst.rows, (row) => row.id).sort(), [
        "run:run:a",
        "run:run:b",
      ]);
      assert.ok(fake.detaches.includes(runAddress("run:a")));
      assert.ok(fake.detaches.includes(liveAddress(10)));
      assert.ok(!fake.detaches.includes(TASK_GRAPH_ADDRESS));

      fake.push(RUN_INDEX_ADDRESS);
      yield* until(() => views.reads() >= 3, "the second fold read");
      const afterSecond = yield* built.inspector.snapshot;
      assert.deepStrictEqual(
        EffectArray.map(afterSecond.rows, (row) => row.id),
        ["run:run:b"],
      );
      assert.ok(!fake.detaches.includes(TASK_GRAPH_ADDRESS));
      yield* close(built);
    }),
  );
});

it.effect("an observation end is one more push", () => {
  const log = recordingLog();
  const views = scriptedViews([oneRunningView(), oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime(
    (runtime) =>
      Effect.gen(function* () {
        const built = yield* build({ runtime, observe: fake, view: views.read });
        const readsBefore = views.reads();
        fake.end(runAddress("run:a"), "ended");
        yield* until(() => views.reads() > readsBefore, "the end pushed a read");
        assert.ok(fake.detaches.includes(runAddress("run:a")));
        const ends = EffectArray.filter(
          log.entries,
          (entry) => entry.code === "inspector.observe_ended",
        );
        assert.strictEqual(ends.length, 1);
        assert.strictEqual(ends[0]?.fields.address, runAddress("run:a"));
        // The consumer still runs: another push folds.
        const afterEnd = views.reads();
        fake.push(RUN_INDEX_ADDRESS);
        yield* until(() => views.reads() > afterEnd, "the consumer survived the end");
        yield* close(built);
      }),
    log.sink,
  );
});

it.effect("an absent address is retried on the next fold", () => {
  const withGate = view(
    [runView({ runId: "run:one", status: "waiting" })],
    [gateRecord({ runId: "run:one", gate: "deploy" })],
  );
  const views = scriptedViews([withGate, withGate]);
  const fake = fakeObservations();
  fake.refuseOnce("gate:run:one:deploy");
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read });
      assert.deepStrictEqual(fake.refusals, ["gate:run:one:deploy"]);
      assert.ok(!fake.attached().includes("gate:run:one:deploy"));
      fake.push(GATE_INDEX_ADDRESS);
      yield* until(
        () => fake.attached().includes("gate:run:one:deploy"),
        "the absent address was retried",
      );
      yield* close(built);
    }),
  );
});

it.effect("a failed attach does not fail the layer", () => {
  const log = recordingLog();
  const withGate = view(
    [runView({ runId: "run:one", status: "waiting" })],
    [gateRecord({ runId: "run:one", gate: "deploy" })],
  );
  const fake = fakeObservations();
  fake.failOnce("gate:run:one:deploy", new Error("attach refused"));
  return withRuntime(
    (runtime) =>
      Effect.gen(function* () {
        const built = yield* build({ runtime, observe: fake, view: async () => withGate });
        const snapshot = yield* built.inspector.snapshot;
        assert.strictEqual(snapshot.revision, 1);
        assert.strictEqual(fake.failures.length, 1);
        assert.ok(fake.attached().includes(RUN_INDEX_ADDRESS));
        assert.ok(fake.attached().includes(TASK_GRAPH_ADDRESS));
        const entries = EffectArray.filter(
          log.entries,
          (entry) =>
            entry.code === "inspector.observe_failed" &&
            entry.fields.address === "gate:run:one:deploy",
        );
        assert.strictEqual(entries.length, 1);
        // The warn entry keeps the thrown text, not just the tag name.
        assert.strictEqual(entries[0]?.fields.detail, "attach refused");
        yield* close(built);
      }),
    log.sink,
  );
});

it.effect("closing the layer's scope shuts the queue and detaches every observation once", () => {
  const views = scriptedViews([oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read });
      const addresses = [...fake.attached()];
      const reads = views.reads();
      yield* close(built);
      assert.deepStrictEqual([...fake.detaches].sort(), [...addresses].sort());
      assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
      assert.deepStrictEqual(fake.attached(), []);

      // A refresh requested after the close is a no-op: the queue is shut.
      yield* built.inspector.refresh;
      assert.strictEqual(views.reads(), reads);
    }),
  );
});

it.effect("a second layer build starts at revision 1 with its own observations", () => {
  const views = scriptedViews([oneRunningView(), oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const deps = { runtime, observe: fake, view: views.read };
      const first = yield* build(deps);
      const addressCount = fake.attaches.length;
      yield* close(first);
      const firstDetaches = [...fake.detaches];

      const second = yield* build(deps);
      const snapshot = yield* second.inspector.snapshot;
      assert.strictEqual(snapshot.revision, 1);
      assert.strictEqual(fake.attaches.length, addressCount * 2);
      yield* close(second);
      assert.deepStrictEqual(fake.detaches.slice(0, addressCount), firstDetaches);
      assert.strictEqual(fake.detaches.length, addressCount * 2);
    }),
  );
});

it.effect("a burst of document pushes costs one pending read", () => {
  const first = oneRunningView();
  let reads = 0;
  const pending: Array<(value: SessionView) => void> = [];
  const read = (): Promise<SessionView> => {
    reads += 1;
    if (reads === 1) return Promise.resolve(first);
    return new Promise<SessionView>((resolve) => pending.push(resolve));
  };
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: read });
      fake.push(RUN_INDEX_ADDRESS);
      yield* until(() => reads === 2, "the first pushed read started");
      fake.push(RUN_INDEX_ADDRESS);
      fake.push(RUN_INDEX_ADDRESS);
      pending.shift()?.(first);
      yield* until(() => reads === 3, "the coalesced signal read once more");
      pending.shift()?.(first);
      assert.strictEqual(reads, 3);
      yield* close(built);
    }),
  );
});

it.effect("an activity burst reads nothing and publishes once", () => {
  const views = scriptedViews([oneRunningView()]);
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({ runtime, observe: fake, view: views.read, now: () => 4_000 });
      const before = views.reads();
      const activity: RunActivity = { tool: "bash", slot: "running", turns: 1, at: 3_000 };
      fake.pushActivity(liveAddress(10), activity);
      fake.pushActivity(liveAddress(10), activity);
      fake.pushActivity(liveAddress(10), activity);
      // The assertion is that no read arrives during a 30 ms window, so the wait
      // must be real time; a scheduler yield would prove almost nothing.
      // oxlint-disable-next-line effecttsgo/global-timers -- the test proves a quiet 30 ms window
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 30)));
      assert.strictEqual(views.reads(), before);
      const snapshot = yield* built.inspector.snapshot;
      assert.strictEqual(snapshot.revision, 2);
      assert.strictEqual(snapshot.rows[0]?.tool, "bash");
      yield* close(built);
    }),
  );
});
