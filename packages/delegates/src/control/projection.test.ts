/* oxlint-disable effecttsgo/effect-fn-opportunity, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/yield-in-call-argument -- a fixture wraps the plane's transaction and asserts over plain values */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { LogSinkService, type LogSink, LogSinkServiceLayer } from "../runtime/log.ts";
import type { PublishedRecord } from "../transport/contract.ts";
import { MergePlatformLayer } from "../../test-support/layer-kit.ts";
import { ControlPlane, ControlPlaneTestLayer } from "./plane.ts";
import { GAP_ATTEMPTS, Projection, ProjectionLayer } from "./projection.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const state = (sequence: number, runId = "run-1"): PublishedRecord => ({
  kind: "state",
  runId,
  sequence,
  at: sequence * 10,
  status: "running",
});

const gate = (sequence: number, runId = "run-1"): PublishedRecord => ({
  kind: "gate",
  runId,
  sequence,
  at: sequence * 10,
  gate: "vault-access",
  requestedAt: sequence * 10,
  deadline: 1_000,
  childRunIds: [],
});

const request = (sequence: number, runId = "run-1"): PublishedRecord => ({
  kind: "request",
  runId,
  sequence,
  at: sequence * 10,
  requestId: "req-1",
  questions: `{"prompt":"Which environment?"}`,
  requestedAt: sequence * 10,
  deadline: 1_000,
});

const ServicesLayer = Layer.mergeAll(ControlPlaneTestLayer(), LogSinkServiceLayer(log));
const projectionLayer = ProjectionLayer.pipe(Layer.provideMerge(ServicesLayer));
const PerTestLayer = it.layer(MergePlatformLayer(projectionLayer), { buildPerTest: true });

PerTestLayer("apply", (it) => {
  it.effect("a control-applied record marks the outbox row and advances the applied cursor", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      const id = yield* plane.enqueueControl({
        runId: "run-1",
        kind: "pause",
        payload: JSON.stringify({ kind: "pause", runId: "run-1", requestId: "c-1" }),
        requestId: "c-1",
        createdAt: 0,
      });

      const outcome = yield* projection.apply({
        kind: "controlApplied",
        runId: "run-1",
        sequence: 1,
        at: 10,
        controlId: id,
        requestId: "c-1",
      });

      assert.strictEqual(outcome, "applied");
      const control = yield* plane.controlRow(id);
      assert.ok(Option.isSome(control));
      assert.strictEqual(control.value.appliedAt, 10);
      const run = yield* plane.run("run-1");
      assert.ok(Option.isSome(run));
      assert.strictEqual(run.value.appliedControl, id);
      assert.strictEqual(run.value.feedCursor, 1);
    }),
  );

  it.effect("a run row carries a terminal_at when its settle record folds", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;

      yield* projection.apply(state(1));
      yield* projection.apply({
        kind: "state",
        runId: "run-1",
        sequence: 2,
        at: 20,
        status: "answered",
        outcome: { status: "answered", answer: "hello" },
      });

      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "answered");
      assert.strictEqual(row.value.terminalAt, 20);
      // The answer rides the terminal state record; a status read never opens the store.
      assert.strictEqual(row.value.answer, "hello");
    }),
  );

  it.effect("a failed state record keeps its diagnostic when no result exists", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;

      yield* projection.apply(state(1));
      yield* projection.apply({
        kind: "state",
        runId: "run-1",
        sequence: 2,
        at: 20,
        status: "failed",
        diagnostic: "the child faulted",
      });

      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "failed");
      assert.strictEqual(row.value.diagnostic, "the child faulted");
      assert.strictEqual(row.value.answer, undefined);
    }),
  );

  it.effect("a record above the cursor applies its row and its cursor in one transaction", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const plane = yield* ControlPlane;
      const projection = yield* Projection;

      const outcome = yield* projection.apply(state(1));

      assert.strictEqual(outcome, "applied");
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.feedCursor, 1);
      assert.strictEqual(yield* plane.traceCount("run-1"), 1);
    }),
  );

  it.effect("a heartbeat writes last_seen_at and advances the cursor with no trace row", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        feedCursor: 4,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 4,
        lastSeenAt: 4,
      });

      const outcome = yield* projection.apply({
        kind: "heartbeat",
        runId: "run-1",
        sequence: 5,
        at: 55,
      });

      assert.strictEqual(outcome, "applied");
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.lastSeenAt, 55);
      assert.strictEqual(row.value.feedCursor, 5);
      assert.strictEqual(yield* plane.traceCount("run-1"), 0);
    }),
  );

  it.effect("a log record folds without moving last_seen_at, and a state does", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        feedCursor: 4,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 4,
        lastSeenAt: 4,
      });

      const outcome = yield* projection.apply({
        kind: "log",
        runId: "run-1",
        sequence: 5,
        at: 55,
        level: "info",
        code: "work",
      });

      assert.strictEqual(outcome, "applied");
      const afterLog = yield* plane.run("run-1");
      assert.ok(Option.isSome(afterLog));
      assert.strictEqual(afterLog.value.feedCursor, 5);
      assert.strictEqual(afterLog.value.lastSeenAt, 4);

      yield* projection.apply(state(6));
      const afterState = yield* plane.run("run-1");
      assert.ok(Option.isSome(afterState));
      assert.strictEqual(afterState.value.lastSeenAt, 60);
    }),
  );

  it.effect("a replay at or below the cursor writes nothing", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        feedCursor: 3,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });

      assert.strictEqual(yield* projection.apply(state(2)), "duplicate");
      assert.strictEqual(yield* projection.apply(state(3)), "duplicate");
      assert.strictEqual(yield* plane.traceCount("run-1"), 0);
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.feedCursor, 3);
    }),
  );

  it.effect("a gap is retried a bounded number of times, then recorded and reconciled", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        feedCursor: 3,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });

      const fiber = yield* Effect.forkChild(projection.apply(state(5)));
      yield* TestClock.adjust(1_000);
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(outcome, "gap");
      assert.deepStrictEqual(
        log.lines.map((entry) => entry.code),
        ["projection.gap"],
      );
      assert.strictEqual(yield* plane.traceCount("run-1"), 0);
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.feedCursor, 3, "a gap never writes backwards");
      assert.ok(JSON.stringify(log.lines[0]?.fields).includes(String(GAP_ATTEMPTS)));
    }),
  );
});

PerTestLayer("cursor resume", (it) => {
  it.effect(
    "the fold continues from the plane's cursor when a fresh supervisor reads a resumed feed",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const projection = yield* Projection;
        for (const sequence of [1, 2, 3, 4]) {
          assert.strictEqual(yield* projection.apply(state(sequence)), "applied");
        }
        const onceFolded = yield* plane.traceRows("run-1");

        // A restarted supervisor holds a fresh projection over the same plane.
        const ambient = yield* Effect.context<ControlPlane | LogSinkService>();
        const resumed = Context.get(
          yield* Effect.scoped(ProjectionLayer.pipe(Layer.build, Effect.provide(ambient))),
          Projection,
        );

        // The feed resumes at 3, so 4 arrives again: it writes nothing.
        const outcome = yield* resumed.applyBatch([state(4), state(5), state(6)]);

        assert.strictEqual(outcome, "duplicate");
        // 4 is a duplicate, 5 and 6 apply, and the row set holds one row per sequence.
        assert.deepStrictEqual(
          (yield* plane.traceRows("run-1")).map((row) => row.sequence),
          [1, 2, 3, 4, 5, 6],
        );
        assert.deepStrictEqual(
          (yield* plane.traceRows("run-1")).slice(0, onceFolded.length),
          onceFolded,
          "the replayed sequence 4 added no row",
        );
        const row = yield* plane.run("run-1");
        assert.ok(Option.isSome(row));
        assert.strictEqual(row.value.feedCursor, 6);
      }),
  );
});

let underlying: ControlPlane["Service"] | undefined;

const realPlane = ControlPlaneTestLayer();
const FailingPlaneLayer = Layer.effect(
  ControlPlane,
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    underlying = plane;
    return ControlPlane.of({
      ...plane,
      transaction: (use) =>
        plane.transaction((tx) => use({ ...tx, insertTrace: () => Effect.die("write failed") })),
    });
  }),
).pipe(Layer.provide(realPlane));

const failingLayer = ProjectionLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(FailingPlaneLayer, LogSinkServiceLayer(log))),
);
const FailingTestLayer = it.layer(MergePlatformLayer(failingLayer), { buildPerTest: true });

FailingTestLayer("apply", (it) => {
  it.effect("neither the rows nor the cursor land when the transaction fails", () =>
    Effect.gen(function* () {
      const projection = yield* Projection;

      const exit = yield* Effect.exit(projection.apply(state(1)));

      assert.strictEqual(exit._tag, "Failure");
      assert.ok(underlying !== undefined);
      assert.strictEqual(yield* underlying.traceCount("run-1"), 0);
      const row = yield* underlying.run("run-1");
      assert.ok(Option.isNone(row), "the cursor row did not land");
    }),
  );
});

PerTestLayer("park facts", (it) => {
  it.effect("a gate record at the state's own sequence writes its row", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;

      assert.strictEqual(yield* projection.apply(state(1)), "applied");
      assert.strictEqual(yield* projection.apply(gate(1)), "applied");

      const row = yield* plane.gateOf("run-1", "vault-access");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "pending");
      assert.strictEqual(row.value.deadline, 1_000);
    }),
  );

  it.effect("a repeated gate record at the same sequence is a duplicate", () =>
    Effect.gen(function* () {
      const projection = yield* Projection;

      assert.strictEqual(yield* projection.apply(state(1)), "applied");
      assert.strictEqual(yield* projection.apply(gate(1)), "applied");
      assert.strictEqual(yield* projection.apply(gate(1)), "duplicate");
    }),
  );

  it.effect("a request record folds the questions it carried", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;

      assert.strictEqual(yield* projection.apply(state(1)), "applied");
      assert.strictEqual(yield* projection.apply(request(1)), "applied");

      const row = yield* plane.requestOf("run-1", "req-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.questions, `{"prompt":"Which environment?"}`);
    }),
  );
});

PerTestLayer("settles", (it) => {
  it.effect("a terminal state record writes one settle row for the run that launched it", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      // run-1 launched run-2, so run-1 is the recipient: a workflow's scripted wait
      // is parked on its sibling's settle, never on a child's.
      yield* plane.upsertRun({
        runId: "run-2",
        status: "running",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
        parentRunId: "run-1",
      });
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });

      assert.strictEqual(yield* projection.apply(state(1, "run-2")), "applied");
      assert.strictEqual(
        yield* projection.apply({
          kind: "state",
          runId: "run-2",
          sequence: 2,
          at: 20,
          status: "answered",
          outcome: { status: "answered", answer: "hello" },
        }),
        "applied",
      );

      const undelivered = yield* plane.undeliveredSettles();
      assert.deepStrictEqual(
        undelivered.map((row) => [
          row.settledRunId,
          row.finishedSequence,
          row.recipientRunId,
          row.outcome,
          row.announcedAt,
        ]),
        [["run-2", 2, "run-1", `{"status":"answered","answer":"hello"}`, 20]],
      );

      // The same state record again is a duplicate and adds no row.
      assert.strictEqual(
        yield* projection.apply({
          kind: "state",
          runId: "run-2",
          sequence: 2,
          at: 20,
          status: "answered",
          outcome: { status: "answered", answer: "hello" },
        }),
        "duplicate",
      );
      assert.strictEqual((yield* plane.undeliveredSettles()).length, 1);
    }),
  );

  it.effect("a control-applied record for a settle delivery marks the settle row applied", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      yield* plane.upsertSettle({
        settledRunId: "run-2",
        finishedSequence: 2,
        recipientRunId: "run-1",
        outcome: `{"status":"answered","answer":"hello"}`,
        announcedAt: 20,
      });
      const id = yield* plane.enqueueControl({
        runId: "run-1",
        kind: "settle",
        payload: JSON.stringify({ kind: "settle", runId: "run-1", requestId: "settle:run-2:2" }),
        requestId: "settle:run-2:2",
        createdAt: 30,
      });

      assert.strictEqual(
        yield* projection.apply({
          kind: "controlApplied",
          runId: "run-1",
          sequence: 1,
          at: 40,
          controlId: id,
          requestId: "settle:run-2:2",
        }),
        "applied",
      );

      assert.deepStrictEqual(yield* plane.undeliveredSettles(), []);
    }),
  );
});
