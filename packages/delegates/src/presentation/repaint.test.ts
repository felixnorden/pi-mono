/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as Arr, String as Str } from "effect";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  PlatformError,
  Scope,
  Stream,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import type { ChildView, RunStatus, RunView, SessionView } from "../domain/view.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";

import {
  Inspector,
  liveAddress,
  REPAINT_INTERVAL_MS,
  type InspectorDeps,
  type InspectorReadFailed,
  InspectorLayer,
} from "./inspector.ts";
import { openTestSession, type TestSession } from "../../test-support/seams.ts";

/** One platform scope for every scenario: teardown is @effect/vitest's internal close. */
const SuiteLayer = it.layer(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer));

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

const openRuntime = async (sessionDir: string, log?: LogSink): Promise<TestSession> =>
  openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });

const withRuntime = <A, E, R>(
  use: (runtime: TestSession) => Effect.Effect<A, E, R>,
  log?: LogSink,
): Effect.Effect<A, E | PlatformError.PlatformError, R | FileSystem.FileSystem | Scope.Scope> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Scoped: the directory is removed when the test's scope closes.
      const sessionDir = yield* fs.makeTempDirectoryScoped({ prefix: "delegates-repaint-" });
      return yield* Effect.promise(() => openRuntime(sessionDir, log));
    }),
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

const view = (runs: readonly RunView[]): SessionView => ({
  runs,
  lanes: [],
  gates: [],
  reviews: [],
  requests: [],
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
  readonly inspector: Inspector["Service"];
  readonly scope: Scope.Closeable;
}

const build = Effect.fn("buildInspector")(function* (
  deps: InspectorDeps,
): Effect.fn.Return<Built, InspectorReadFailed> {
  const scope = yield* Scope.make("sequential");
  return yield* InspectorLayer(deps).pipe(
    Layer.build,
    Effect.provideService(Scope.Scope, scope),
    Effect.map((context) => ({ inspector: Context.get(context, Inspector), scope })),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  );
});

const close = (built: Built): Effect.Effect<void> => Scope.close(built.scope, Exit.void);

SuiteLayer((it) => {
  it.effect(
    "the SuiteLayer resolves the platform services when the platform layer is provided",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "delegates-platform-probe-",
        });
        const file = path.join(directory, "probe.txt");
        yield* fs.writeFileString(file, "probe");
        const entries = yield* fs.readDirectory(directory);
        assert.deepStrictEqual(entries, ["probe.txt"]);
      }),
  );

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
        const subscribed = Deferred.makeUnsafe<void>();
        const changes = yield* Stream.map(built.inspector.changes, (snapshot) => {
          Deferred.doneUnsafe(subscribed, Exit.void);
          return snapshot;
        }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(subscribed);
        fake.pushActivity(liveAddress(10), { tool: "bash", slot: "running", turns: 1, at: 1_000 });
        const collected = yield* Fiber.join(changes);
        const afterActivity = [...collected].at(-1);
        assert.ok(afterActivity !== undefined);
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
          const ends = yield* Stream.runCollect(built.inspector.end).pipe(Effect.forkChild);
          yield* Effect.promise(() => runtime.close());
          const collected = yield* Fiber.join(ends);
          assert.deepStrictEqual([...collected], [{ kind: "runtime-ended" }]);
          // Slice 10: the runtime end interrupts the age clock, so no timer
          // survives the runtime it would read.
          assert.strictEqual(clock.armed, 0);
          yield* clock.fire;
          const snapshot = yield* built.inspector.snapshot;
          assert.strictEqual(snapshot.revision, 1);
          const failures = Arr.filter(
            log.entries,
            (entry) =>
              Str.startsWith(entry.code, "inspector.") && Str.endsWith(entry.code, "_failed"),
          );
          assert.deepStrictEqual(failures, []);
          yield* close(built);
        }),
      log.sink,
    );
  });

  it.effect("a failed refresh logs its cause and keeps the published snapshot", () => {
    const log = recordingLog();
    const clock = inspectorClock();
    const fake = fakeObservations();
    let failing = false;
    return withRuntime(
      (runtime) =>
        Effect.gen(function* () {
          const built = yield* build({
            runtime,
            observe: fake,
            view: async () => {
              if (failing) throw new Error("boom");
              return oneRunningView();
            },
            now: () => 4_000,
            timers: clock,
          });
          const before = yield* built.inspector.snapshot;
          failing = true;
          yield* built.inspector.refresh;
          const after = yield* built.inspector.snapshot;
          assert.strictEqual(after.revision, before.revision);
          // The name is free to change: unwrapping at the log site or giving the
          // error a message both keep the detail, and the detail is the subject.
          const failures = Arr.filter(
            log.entries,
            (entry) => entry.code === "inspector.refresh_failed",
          );
          assert.strictEqual(failures.length, 1);
          assert.strictEqual(failures[0]?.level, "warn");
          assert.strictEqual(failures[0]?.fields.detail, "boom");
          assert.strictEqual(typeof failures[0]?.fields.error, "string");
          assert.notStrictEqual(failures[0]?.fields.error, "");
          yield* close(built);
        }),
      log.sink,
    );
  });
});
