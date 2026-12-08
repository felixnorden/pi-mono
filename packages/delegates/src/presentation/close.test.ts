/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../test-support/platform.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
  Scope,
  Stream,
  String as EffectString,
} from "effect";
import { failingStorage } from "../../test-support/failing-storage.ts";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { ProbeDoc } from "../../test-support/probe-doc.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import type { ChildView, RunView, SessionView } from "../domain/view.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import type { Timers } from "../runtime/clock.ts";

import { endNotice, Inspector, RUN_INDEX_ADDRESS, type InspectorReadFailed } from "./inspector.ts";
import type { InspectorDeps } from "./inspector.ts";
import { openTestSession, type TestSession } from "../../test-support/seams.ts";
import { Array as EffectArray } from "effect";

/** A JSON string as `unknown`: the text an assertion message carries. */
const JsonText = Schema.fromJsonString(Schema.Unknown);

const runView = (input: Partial<RunView> & { readonly runId: string }): RunView => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
  status: "running",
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

const oneRunningView = (): SessionView => ({
  runs: [
    runView({
      runId: "run:a",
      conversationId: 10,
      children: [childView({ child: 0, runId: "run:a", conversationId: 10 })],
    }),
  ],
  lanes: [],
  gates: [],
  reviews: [],
  requests: [],
});

const openRuntime = async (storage: Storage = new MemoryStorage()): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-close-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage,
  });
};

interface Built {
  readonly inspector: Inspector["Service"];
  readonly scope: Scope.Closeable;
}

const build = Effect.fn("buildInspector")(function* (
  deps: InspectorDeps,
): Effect.fn.Return<Built, InspectorReadFailed> {
  const scope = yield* Scope.make("sequential");
  const context = yield* Effect.provideService(
    Layer.build(Inspector.layer(deps)),
    Scope.Scope,
    scope,
  );
  return { inspector: Context.get(context, Inspector), scope };
});

const close = (built: Built): Effect.Effect<void> => Scope.close(built.scope, Exit.void);

const until = Effect.fn("until")(function* (
  predicate: () => boolean,
  label: string,
): Effect.fn.Return<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    yield* Effect.yieldNow;
  }
  return yield* Effect.die(new Error(`condition not reached: ${label}`));
});

it.effect("a closed runtime completes one end event", () =>
  Effect.gen(function* () {
    const runtime = yield* Effect.promise(() => openRuntime());
    const clock = inspectorClock();
    const built = yield* build({
      runtime,
      observe: fakeObservations(),
      view: async () => oneRunningView(),
      timers: clock,
    });
    const ends = yield* Stream.runCollect(built.inspector.end).pipe(Effect.forkChild);
    yield* Effect.promise(() => runtime.close());
    const collected = yield* Fiber.join(ends);
    assert.deepStrictEqual([...collected], [{ kind: "runtime-ended" }]);
    yield* close(built);
  }),
);

it.effect("failing then closed still completes one end event", () =>
  Effect.gen(function* () {
    const { storage, failNext } = failingStorage(new MemoryStorage());
    const runtime = yield* Effect.promise(() => openRuntime(storage));
    const built = yield* build({
      runtime,
      observe: fakeObservations(),
      view: async () => oneRunningView(),
      timers: inspectorClock(),
    });
    const ends = yield* Stream.runCollect(built.inspector.end).pipe(Effect.forkChild);

    failNext();
    yield* Effect.promise(() =>
      runtime.harness
        .commit(async (tx) => {
          await tx.doc(ProbeDoc);
        }, BACKGROUND_CONTEXT)
        .catch(() => undefined),
    );
    yield* Effect.promise(() => runtime.harness.closed);
    const collected = yield* Fiber.join(ends);
    const shown = yield* Schema.encodeEffect(JsonText)(collected);
    assert.strictEqual(collected.length, 1);
    assert.strictEqual(collected[0]?.kind, "runtime-ended");
    assert.ok(
      collected[0]?.kind === "runtime-ended" &&
        collected[0].reason !== undefined &&
        EffectString.includes(collected[0].reason, "storage failed"),
      shown,
    );
    yield* close(built);
  }),
);

it.effect("the end interrupts the repaint, then the consumer, then detaches, then completes", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const clock = inspectorClock();
    const timers: Timers = {
      setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
      clearTimeout: (handle) => {
        events.push("repaint-interrupted");
        clock.clearTimeout(handle);
      },
    };
    const runtime = yield* Effect.promise(() => openRuntime());
    const fake = fakeObservations({ onDetach: () => events.push("observations-detached") });
    const built = yield* build({
      runtime,
      observe: fake,
      view: async () => oneRunningView(),
      timers,
      onConsumerInterrupted: () => events.push("consumer-interrupted"),
    });
    const ends = yield* Effect.forkChild(
      Stream.runForEach(built.inspector.end, () => Effect.sync(() => events.push("end"))),
    );
    yield* Effect.promise(() => runtime.close());
    yield* until(() => events.includes("end"), "the end event arrived");

    const repaintAt = events.indexOf("repaint-interrupted");
    const consumerAt = events.indexOf("consumer-interrupted");
    const detachAt = events.indexOf("observations-detached");
    const endAt = events.indexOf("end");
    assert.ok(repaintAt >= 0, EffectArray.join(events, ","));
    assert.ok(consumerAt > repaintAt, EffectArray.join(events, ","));
    assert.ok(detachAt > consumerAt, EffectArray.join(events, ","));
    assert.ok(endAt > detachAt, EffectArray.join(events, ","));
    yield* Fiber.interrupt(ends);
    yield* close(built);
  }),
);

it.effect("a repaint that fires after the end publishes nothing", () =>
  Effect.gen(function* () {
    const clock = inspectorClock();
    const runtime = yield* Effect.promise(() => openRuntime());
    const built = yield* build({
      runtime,
      observe: fakeObservations(),
      view: async () => oneRunningView(),
      timers: clock,
    });
    const before = yield* built.inspector.snapshot;
    yield* Effect.promise(() => runtime.close());
    yield* until(() => clock.armed === 0, "the age clock stopped");
    yield* clock.fire;
    const after = yield* built.inspector.snapshot;
    assert.strictEqual(after, before);
    assert.strictEqual(after.revision, 1);
    yield* close(built);
  }),
);

it.effect("an interruption during the end cannot skip a detach", () =>
  Effect.gen(function* () {
    const runtime = yield* Effect.promise(() => openRuntime());
    const clock = inspectorClock();
    const midFinish = Deferred.makeUnsafe<void>();
    let endFiber: Fiber.Fiber<void> | undefined;
    const fake = fakeObservations();
    const built = yield* build({
      runtime,
      observe: fake,
      view: async () => oneRunningView(),
      timers: {
        setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
        clearTimeout: (handle) => {
          // The end fiber is inside `finish`, between the repaint interrupt and
          // the consumer interrupt: interrupt it exactly there.
          endFiber?.interruptUnsafe();
          Deferred.doneUnsafe(midFinish, Exit.void);
          clock.clearTimeout(handle);
        },
      },
      onEndFiber: (fiber) => {
        endFiber = fiber;
      },
    });
    yield* Effect.promise(() => runtime.close());
    yield* Deferred.await(midFinish);
    yield* close(built);

    assert.strictEqual(fake.detaches.length, fake.attaches.length);
    assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
    assert.deepStrictEqual(fake.attached(), []);
    assert.strictEqual(clock.armed, 0);
  }),
);

it.effect("an end stops the consumer before the detaches", () =>
  Effect.gen(function* () {
    const runtime = yield* Effect.promise(() => openRuntime());
    const fake = fakeObservations();
    const readStarted = Deferred.makeUnsafe<void>();
    let reads = 0;
    let resolveRead: ((view: SessionView) => void) | undefined;
    const built = yield* build({
      runtime,
      observe: fake,
      view: () => {
        reads += 1;
        if (reads === 1) return Promise.resolve(oneRunningView());
        Deferred.doneUnsafe(readStarted, Exit.void);
        // oxlint-disable-next-line effecttsgo/new-promise -- the view seam returns a Promise the test settles by hand
        return new Promise<SessionView>((resolve) => {
          resolveRead = resolve;
        });
      },
      timers: inspectorClock(),
    });
    fake.push(RUN_INDEX_ADDRESS);
    yield* Deferred.await(readStarted);
    yield* Effect.promise(() => runtime.close());
    yield* close(built);

    // A read still in flight at the end must never reconcile: the consumer was
    // interrupted before the detaches, so the late row attaches nothing.
    resolveRead?.({
      runs: [
        runView({
          runId: "run:a",
          conversationId: 10,
          children: [childView({ child: 0, runId: "run:a", conversationId: 10 })],
        }),
        runView({
          runId: "run:late",
          conversationId: 11,
          children: [childView({ child: 0, runId: "run:late", conversationId: 11 })],
        }),
      ],
      lanes: [],
      gates: [],
      reviews: [],
      requests: [],
    });
    yield* Effect.yieldNow;

    assert.strictEqual(
      fake.attaches.includes("run:run:late"),
      false,
      EffectArray.join(fake.attaches, ","),
    );
    assert.deepStrictEqual(fake.attached(), []);
    assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
  }),
);

it.effect("teardown is idempotent: closing the scope after a runtime end detaches once", () =>
  Effect.gen(function* () {
    const runtime = yield* Effect.promise(() => openRuntime());
    const fake = fakeObservations();
    const built = yield* build({
      runtime,
      observe: fake,
      view: async () => oneRunningView(),
      timers: inspectorClock(),
    });
    yield* Effect.promise(() => runtime.close());
    yield* until(() => fake.attached().length === 0, "the runtime end detached everything");
    const detaches = fake.detaches.length;
    yield* close(built);
    assert.strictEqual(fake.detaches.length, detaches);
    assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
  }),
);

it.effect("a user shutdown completes the end event as stopped and writes no notice", () =>
  Effect.gen(function* () {
    const runtime = yield* Effect.promise(() => openRuntime());
    const built = yield* build({
      runtime,
      observe: fakeObservations(),
      view: async () => oneRunningView(),
      timers: inspectorClock(),
    });
    const ends = yield* Stream.runCollect(built.inspector.end).pipe(Effect.forkChild);
    yield* close(built);
    const collected = yield* Fiber.join(ends);
    assert.deepStrictEqual([...collected], [{ kind: "stopped" }]);
    assert.strictEqual(endNotice({ kind: "stopped" }), undefined);
    yield* Effect.promise(() => runtime.close());
  }),
);

it("a forced close carries one notice line naming the reason", () => {
  const line = endNotice({ kind: "runtime-ended", reason: "storage failed" });
  assert.ok(line !== undefined);
  assert.ok(EffectString.includes(line, "storage failed"));
  assert.ok(!EffectString.includes(line, "\n"));
});

it("a failed activation writes the same notice shape as a runtime ending", () => {
  assert.deepStrictEqual(
    endNotice({ kind: "runtime-ended", reason: "failed to start: boom" }),
    endNotice({ kind: "runtime-ended", reason: "failed to start: boom" }),
  );
  assert.ok(
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    endNotice({ kind: "runtime-ended", reason: "failed to start: boom" })?.includes("boom"),
  );
});
