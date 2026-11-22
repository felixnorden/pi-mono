import { assert, it } from "@effect/vitest";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import type { ChildView, RunStatus, RunView, SessionView } from "../domain/view.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSessionRuntime, type SessionRuntime } from "../runtime/session.ts";
import {
  Inspector,
  liveAddress,
  REPAINT_INTERVAL_MS,
  type InspectorDeps,
  type InspectorService,
} from "./inspector.ts";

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

const openRuntime = async (log?: LogSink): Promise<SessionRuntime> => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-repaint-"));
  return openSessionRuntime({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const withRuntime = <A, E, R>(
  use: (runtime: SessionRuntime) => Effect.Effect<A, E, R>,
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
  lane: "default",
  conversationId: null,
  taskId: null,
  answer: null,
  children: [],
  missing: [],
  gates: [],
  diagnostic: null,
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
  ...input,
});

const view = (runs: readonly RunView[]): SessionView => ({
  runs,
  lanes: [],
  gates: [],
  reviews: [],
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

interface Built {
  readonly inspector: InspectorService;
  readonly scope: Scope.Closeable;
}

const build = Effect.fn("buildInspector")(function* (
  deps: InspectorDeps,
): Effect.fn.Return<Built, unknown> {
  const scope = yield* Scope.make("sequential");
  try {
    const context = yield* Effect.provideService(
      Layer.build(Inspector.layer(deps)),
      Scope.Scope,
      scope,
    );
    return { inspector: Context.get(context, Inspector), scope };
  } catch (error) {
    yield* Scope.close(scope, Exit.fail(error));
    throw error;
  }
});

const close = (built: Built): Effect.Effect<void> => Scope.close(built.scope, Exit.void);

it.effect("building the owner reads once and arms the repaint interval", () => {
  const clock = inspectorClock();
  const views = { reads: 0 };
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: () => {
          views.reads += 1;
          return Promise.resolve(oneRunningView());
        },
        now: () => 4_000,
        timers: clock,
      });
      const snapshot = yield* built.inspector.snapshot;
      assert.strictEqual(snapshot.revision, 1);
      assert.deepStrictEqual(clock.delays, [REPAINT_INTERVAL_MS]);
      assert.strictEqual(views.reads, 1);
      yield* close(built);
    }),
  );
});

it.effect("a fired repaint reads nothing", () => {
  const clock = inspectorClock();
  let reads = 0;
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: () => {
          reads += 1;
          return Promise.resolve(oneRunningView());
        },
        now: () => 4_000,
        timers: clock,
      });
      const before = reads;
      yield* clock.fire;
      assert.strictEqual(reads, before);
      assert.deepStrictEqual(clock.delays, [REPAINT_INTERVAL_MS, REPAINT_INTERVAL_MS]);
      yield* close(built);
    }),
  );
});

it.effect("a fired repaint publishes when an age crosses a second", () => {
  const clock = inspectorClock();
  let now = 1_999;
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: async () => oneRunningView(),
        now: () => now,
        timers: clock,
      });
      fake.pushActivity(liveAddress(10), { tool: "bash", slot: "running", turns: 1, at: 1_000 });
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      const afterActivity = yield* built.inspector.snapshot;
      assert.strictEqual(afterActivity.revision, 2);
      assert.strictEqual(afterActivity.rows[0]?.idleMs, 999);

      now = 2_001;
      yield* clock.fire;
      const afterRepaint = yield* built.inspector.snapshot;
      assert.strictEqual(afterRepaint.revision, 3);
      assert.strictEqual(afterRepaint.rows[0]?.idleMs, 1_001);
      yield* close(built);
    }),
  );
});

it.effect("a fired repaint publishes nothing when no age is rendered", () => {
  const clock = inspectorClock();
  let reads = 0;
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: () => {
          reads += 1;
          return Promise.resolve(oneRunningView());
        },
        now: () => 4_000,
        timers: clock,
      });
      const before = reads;
      yield* clock.fire;
      yield* clock.fire;
      const snapshot = yield* built.inspector.snapshot;
      assert.strictEqual(snapshot.revision, 1);
      assert.strictEqual(reads, before);
      yield* close(built);
    }),
  );
});

it.effect("closing the scope clears the armed timer", () => {
  const clock = inspectorClock();
  const fake = fakeObservations();
  return withRuntime((runtime) =>
    Effect.gen(function* () {
      const built = yield* build({
        runtime,
        observe: fake,
        view: async () => oneRunningView(),
        now: () => 4_000,
        timers: clock,
      });
      const callback = clock.current();
      assert.strictEqual(clock.armed, 1);
      yield* close(built);
      assert.strictEqual(clock.armed, 0);
      callback?.();
      const snapshot = yield* built.inspector.snapshot;
      assert.strictEqual(snapshot.revision, 1);
      assert.strictEqual(clock.armed, 0);
    }),
  );
});

it.effect("a repaint after the runtime closed publishes nothing and does not throw", () => {
  const log = recordingLog();
  const clock = inspectorClock();
  const fake = fakeObservations();
  return withRuntime(
    (runtime) =>
      Effect.gen(function* () {
        const built = yield* build({
          runtime,
          observe: fake,
          view: async () => oneRunningView(),
          now: () => 4_000,
          timers: clock,
        });
        yield* Effect.promise(() => runtime.close());
        // Slice 10: the runtime end interrupts the age clock, so no timer
        // survives the runtime it would read.
        for (let attempt = 0; attempt < 500 && clock.armed > 0; attempt += 1) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        }
        assert.strictEqual(clock.armed, 0);
        yield* clock.fire;
        const snapshot = yield* built.inspector.snapshot;
        assert.strictEqual(snapshot.revision, 1);
        const failures = log.entries.filter((entry) => entry.code === "inspector.refresh_failed");
        assert.deepStrictEqual(failures, []);
        yield* close(built);
      }),
    log.sink,
  );
});
