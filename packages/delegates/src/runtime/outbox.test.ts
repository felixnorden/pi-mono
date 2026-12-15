/* oxlint-disable effecttsgo/yield-in-call-argument, effecttsgo/prefer-effect-array -- a fixture asserts yielded values inline and collects plain ids */
/* oxlint-disable effecttsgo/strict-effect-provide -- a recording double is provided at the test's own entry point */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Fiber, Layer, Result, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ControlPlane, ControlPlaneTestLayer } from "../control/plane.ts";
import { ClockService, ClockServiceLayer } from "./clock.ts";
import { LogSinkService, type LogSink, LogSinkServiceLayer } from "./log.ts";
import { ControlOutbox, type ControlDraft, ControlOutboxLayer } from "./outbox.ts";
import { MergePlatformLayer } from "../../test-support/layer-kit.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

let now = 1_000;
const BaseLayer = Layer.mergeAll(
  ControlPlaneTestLayer(),
  LogSinkServiceLayer(log),
  ClockServiceLayer(() => now),
);
const outbox = ControlOutboxLayer({ feedDepth: 2, ackTimeoutMs: 1_000 }).pipe(
  Layer.provideMerge(BaseLayer),
);
const PerTestLayer = it.layer(MergePlatformLayer(outbox), { buildPerTest: true });

const steer = (requestId: string): ControlDraft => ({
  kind: "steer",
  runId: "run-1",
  requestId,
  message: "narrow it",
});

const ids = (messages: readonly { readonly id: number }[]): readonly number[] =>
  messages.map((message) => message.id);

PerTestLayer("enqueue", (it) => {
  it.effect("the row exists before the stream carries the message", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const box = yield* ControlOutbox;

      const id = yield* box.enqueue(steer("c-1"));

      assert.ok(Result.isSuccess(id));
      const buffered = yield* plane.countPendingControls("run-1");
      assert.strictEqual(buffered, 1);
      const served = yield* box.stream("run-1", 0).pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(ids(served), [id.success]);
      assert.strictEqual(yield* plane.countPendingControls("run-1"), 1);
    }),
  );

  it.effect(
    "an enqueue is refused when the queue is full, and the buffered rows keep their order",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const box = yield* ControlOutbox;

        yield* box.enqueue(steer("c-1"));
        yield* box.enqueue(steer("c-2"));
        const third = yield* box.enqueue(steer("c-3"));

        assert.ok(Result.isFailure(third));
        assert.strictEqual(third.failure.code, "full");
        const pending = yield* plane.allPendingControls();
        assert.deepStrictEqual(
          pending.map((row) => row.requestId),
          ["c-1", "c-2"],
        );
      }),
  );

  it.effect("a message enqueued between the read and the subscription is still served", () => {
    // A recording plane: it takes the replay snapshot, then publishes the next row
    // before answering, which is the gap the old subscribe-after-read left open.
    let publish: (() => Effect.Effect<void>) | undefined;
    const innerPlane = ControlPlaneTestLayer();
    const recordingPlane = Layer.effect(
      ControlPlane,
      Effect.gen(function* () {
        const real = yield* ControlPlane;
        return ControlPlane.of({
          ...real,
          pendingControls: Effect.fnUntraced(function* (runId: string, from: number) {
            const rows = yield* real.pendingControls(runId, from);
            const fire = publish;
            publish = undefined;
            if (fire !== undefined) yield* fire();
            return rows;
          }),
        });
      }),
    ).pipe(Layer.provide(innerPlane));
    const outboxLayer = ControlOutboxLayer({ feedDepth: 8, ackTimeoutMs: 1_000 }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          recordingPlane,
          LogSinkServiceLayer(log),
          ClockServiceLayer(() => now),
        ),
      ),
    );
    return Effect.gen(function* () {
      const box = yield* ControlOutbox;
      publish = () => box.enqueue(steer("c-live")).pipe(Effect.asVoid);

      const served = yield* box.stream("run-1", 0).pipe(Stream.take(1), Stream.runCollect);

      assert.deepStrictEqual(
        served.map((message) => message.requestId),
        ["c-live"],
      );
    }).pipe(Effect.provide(outboxLayer), Effect.scoped);
  });

  it.effect("the stream replays pending rows and then the live ones, once each", () =>
    Effect.gen(function* () {
      const box = yield* ControlOutbox;
      yield* box.enqueue(steer("c-1"));

      const fiber = yield* Effect.forkChild(
        box.stream("run-1", 0).pipe(Stream.take(2), Stream.runCollect),
      );
      yield* Effect.yieldNow;
      yield* box.enqueue(steer("c-2"));
      const served = yield* Fiber.join(fiber);

      assert.deepStrictEqual(
        served.map((message) => message.requestId),
        ["c-1", "c-2"],
      );
    }),
  );
});

PerTestLayer("resume", (it) => {
  it.effect("delivery resumes after the applied cursor", () =>
    Effect.gen(function* () {
      const box = yield* ControlOutbox;
      const first = yield* box.enqueue(steer("c-1"));
      const second = yield* box.enqueue(steer("c-2"));
      assert.ok(Result.isSuccess(first) && Result.isSuccess(second));
      assert.strictEqual(yield* box.markApplied(first.success), "applied");

      const served = yield* box
        .stream("run-1", first.success)
        .pipe(Stream.take(1), Stream.runCollect);

      assert.deepStrictEqual(ids(served), [second.success]);
    }),
  );

  it.effect(
    "an undelivered control row is redelivered from the applied cursor when a fresh outbox runs its stream",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const box = yield* ControlOutbox;
        // Five rows, the first three applied: the child's cursor is 3, and 4 and 5 wait.
        const enqueued: number[] = [];
        for (const requestId of ["c-1", "c-2", "c-3", "c-4", "c-5"]) {
          const id = yield* box.enqueue(steer(requestId));
          assert.ok(Result.isSuccess(id));
          enqueued.push(id.success);
          if (requestId !== "c-4" && requestId !== "c-5") {
            assert.strictEqual(yield* box.markApplied(id.success), "applied");
          }
        }
        assert.deepStrictEqual(enqueued, [1, 2, 3, 4, 5]);

        // A restarted supervisor holds a fresh outbox over the same plane.
        const ambient = yield* Effect.context<ControlPlane | LogSinkService | ClockService>();
        const restarted = Context.get(
          yield* Effect.scoped(
            ControlOutboxLayer({ feedDepth: 2, ackTimeoutMs: 1_000 }).pipe(
              Layer.build,
              Effect.provide(ambient),
            ),
          ),
          ControlOutbox,
        );
        const served = yield* restarted.stream("run-1", 3).pipe(Stream.take(2), Stream.runCollect);

        // Both pending rows, in order, once each: a replay is a row, not a repeat.
        assert.deepStrictEqual(ids(served), [4, 5]);
        assert.deepStrictEqual(
          served.map((message) => message.requestId),
          ["c-4", "c-5"],
        );
        assert.strictEqual(yield* plane.countPendingControls("run-1"), 2);
      }),
  );

  it.effect("a duplicate applied record is idempotent and resolves the waiter once", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const box = yield* ControlOutbox;
      const id = yield* box.enqueue(steer("c-1"));
      assert.ok(Result.isSuccess(id));

      assert.strictEqual(yield* box.markApplied(id.success), "applied");
      assert.strictEqual(yield* box.markApplied(id.success), "duplicate");
      const pending = yield* plane.allPendingControls();
      assert.deepStrictEqual(pending, []);
      const applied = yield* box.await(id.success);
      assert.ok(Result.isSuccess(applied));
      assert.strictEqual(applied.success.requestId, "c-1");
    }),
  );

  it.effect("the waiter resolves as unacknowledged when the ack deadline passes", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const box = yield* ControlOutbox;
      const id = yield* box.enqueue(steer("c-1"));
      assert.ok(Result.isSuccess(id));

      const fiber = yield* Effect.forkChild(box.await(id.success));
      yield* TestClock.adjust(2_000);
      const outcome = yield* Fiber.join(fiber);

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure._tag, "Unacknowledged");
      assert.deepStrictEqual(
        log.lines.map((line) => line.code),
        ["control.unacked"],
      );
      const row = yield* box.pending;
      assert.strictEqual(row.length, 1);
      assert.strictEqual(row[0]?.appliedAt, undefined);
    }),
  );
});
