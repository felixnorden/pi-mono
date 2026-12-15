/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/yield-in-call-argument, effecttsgo/effect-fn-opportunity, effecttsgo/strict-effect-provide -- a fixture builds one bus over shared doubles and asserts over plain values */
import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Result, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ControlPlane, ControlPlaneTestLayer } from "../control/plane.ts";
import { Projection, ProjectionLayer } from "../control/projection.ts";
import type { RunRow } from "../control/schema.ts";
import { settleRequestId } from "../control/schema.ts";
import { viewOfRow } from "../domain/view.ts";
import type { SpawnIdentity } from "../transport/contract.ts";
import { Children, ChildrenTestLayer } from "./children.ts";
import { ClockServiceLayer } from "./clock.ts";
import { type LogSink, LogSinkServiceLayer } from "./log.ts";
import {
  ControlOutbox,
  type ControlDraft,
  ControlOutboxTestLayer,
  ControlOutboxLayer,
} from "./outbox.ts";
import { RunRouter, RunRouterTestLayer } from "./router.ts";
import { SETTLE_POLL_MS, SettleBus, SettleBusLayer } from "./settle-bus.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const reset = () => {
  log.lines.length = 0;
};

let clock = 1_000;
const now = () => clock;

/** One layer value per double, so every merged graph shares one in-memory plane. */
const planeLayer = ControlPlaneTestLayer().pipe(Layer.orDie);
const clockLayer = ClockServiceLayer(now);
const sinkLayer = LogSinkServiceLayer(log);
const childrenLayer = ChildrenTestLayer();
const ServicesLayer = Layer.mergeAll(planeLayer, clockLayer, sinkLayer, childrenLayer);

const routerLayer = RunRouterTestLayer({
  claim: () => Effect.die("the bus never claims"),
  read: () => Effect.succeedNone,
  rehydrate: () => Effect.die("the bus never rehydrates"),
  act: () => Effect.die("the bus never acts"),
});

/** The outbox double: it records the drafts it is handed and answers an id per draft. */
const outboxRecorder = (drafts: ControlDraft[]) =>
  ControlOutboxTestLayer({
    enqueue: Effect.fn("ControlOutbox.enqueueTest")((draft: ControlDraft) =>
      Effect.sync(() => {
        drafts.push(draft);
        return Result.succeed(drafts.length);
      }),
    ),
    stream: () => Stream.die("the bus never streams"),
    markApplied: () => Effect.die("the bus never marks"),
    await: () => Effect.die("the bus never awaits"),
    pending: Effect.succeed([]),
  });

const busOverWith = (router: Layer.Layer<RunRouter>, outbox: Layer.Layer<ControlOutbox>) =>
  SettleBusLayer.pipe(Layer.provideMerge(Layer.mergeAll(ServicesLayer, outbox, router)));

const busOver = (outbox: Layer.Layer<ControlOutbox>) => busOverWith(routerLayer, outbox);

const runOf = (runId: string, status: RunRow["status"], parentRunId?: string): RunRow => ({
  runId,
  status,
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: 0,
  ...(parentRunId === undefined ? {} : { parentRunId }),
});

const identityOf = (runId: string): SpawnIdentity => ({
  version: 1,
  runId,
  sessionId: "s-1",
  token: `token-${runId}`,
  cwd: "/tmp",
  storePath: `/tmp/${runId}.sqlite`,
  lockPath: `/tmp/${runId}.sqlite.lock`,
});

const settleRow = (recipientRunId = "run-1") => ({
  settledRunId: "run-2",
  finishedSequence: 4,
  recipientRunId,
  outcome: `{"status":"answered","answer":"hello"}`,
  announcedAt: 40,
});

it.effect("a parked host waiter is woken when its run settles", () => {
  const app = busOver(outboxRecorder([]));
  return Effect.gen(function* () {
    reset();
    const bus = yield* SettleBus;
    const waiter = yield* Effect.forkChild(bus.wait({ runId: "run-1", waitMs: 600_000 }));

    yield* bus.announce({
      runId: "run-1",
      sequence: 3,
      outcome: { status: "answered", answer: "hello" },
    });
    yield* TestClock.adjust(SETTLE_POLL_MS * 4);

    assert.deepStrictEqual(yield* Fiber.join(waiter), {
      status: "settled",
      outcome: { status: "answered", answer: "hello" },
    });
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a wait on a running run polls instead of resolving failed", () => {
  const runningRouter = RunRouterTestLayer({
    claim: () => Effect.die("the bus never claims"),
    read: () => Effect.succeedSome(viewOfRow(runOf("run-1", "running"), [])),
    rehydrate: () => Effect.die("the bus never rehydrates"),
    act: () => Effect.die("the bus never acts"),
  });
  const app = busOverWith(runningRouter, outboxRecorder([]));
  return Effect.gen(function* () {
    reset();
    const bus = yield* SettleBus;
    const waiter = yield* Effect.forkChild(
      bus.wait({ runId: "run-1", waitMs: SETTLE_POLL_MS * 2 }),
    );

    yield* TestClock.adjust(SETTLE_POLL_MS * 4);

    // A running row is not settled: the wait reaches its deadline, never `failed`.
    assert.deepStrictEqual(yield* Fiber.join(waiter), { status: "timeout" });
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a repeated announcement is not new and wakes every parked waiter", () => {
  const app = busOver(outboxRecorder([]));
  return Effect.gen(function* () {
    reset();
    const bus = yield* SettleBus;
    const first = yield* Effect.forkChild(bus.wait({ runId: "run-1", waitMs: 600_000 }));
    const second = yield* Effect.forkChild(bus.wait({ runId: "run-1", waitMs: 600_000 }));
    const outcome = { status: "answered", answer: "hello" } as const;

    const fresh = yield* bus.announce({ runId: "run-1", sequence: 3, outcome });
    const again = yield* bus.announce({ runId: "run-1", sequence: 3, outcome });
    yield* TestClock.adjust(SETTLE_POLL_MS * 4);

    assert.strictEqual(fresh, true);
    assert.strictEqual(again, false);
    assert.deepStrictEqual(yield* Fiber.join(first), { status: "settled", outcome });
    assert.deepStrictEqual(yield* Fiber.join(second), { status: "settled", outcome });
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("an undelivered settle enqueues one control message when the delivery pass runs", () => {
  const outboxLayer = ControlOutboxLayer({ feedDepth: 8, ackTimeoutMs: 1_000 }).pipe(
    Layer.provideMerge(Layer.mergeAll(planeLayer, clockLayer, sinkLayer)),
  );
  const app = Layer.mergeAll(
    busOver(outboxLayer),
    ProjectionLayer.pipe(Layer.provideMerge(Layer.mergeAll(planeLayer, sinkLayer))),
  );
  return Effect.gen(function* () {
    reset();
    const plane = yield* ControlPlane;
    const children = yield* Children;
    const bus = yield* SettleBus;
    yield* plane.upsertRun(runOf("run-2", "running"));
    yield* plane.upsertRun(runOf("run-1", "running", "run-2"));
    yield* children.ensure(identityOf("run-1")).pipe(Effect.orDie);
    yield* plane.upsertSettle(settleRow());

    assert.strictEqual(yield* bus.pass, 1);

    const rows = yield* plane.pendingControls("run-1", 0);
    assert.deepStrictEqual(
      rows.map((row) => [row.kind, row.requestId, row.runId]),
      [["settle", settleRequestId("run-2", 4), "run-1"]],
    );
    assert.strictEqual((yield* plane.undeliveredSettles()).length, 1);

    // The applied record folds: the settle row it names is marked delivered.
    const projection = yield* Projection;
    const applied = yield* projection.apply({
      kind: "controlApplied",
      runId: "run-1",
      sequence: 1,
      at: 50,
      controlId: rows[0]?.id ?? 0,
      requestId: settleRequestId("run-2", 4),
    });
    assert.strictEqual(applied, "applied");
    assert.deepStrictEqual(yield* plane.undeliveredSettles(), []);
    assert.deepStrictEqual(
      (yield* plane.allSettles()).map((row) => [row.deliveredAt, row.deliveryReason]),
      [[50, "applied"]],
    );
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("a redelivery keeps one outbox row and the same request id", () => {
  const outboxLayer = ControlOutboxLayer({ feedDepth: 8, ackTimeoutMs: 1_000 }).pipe(
    Layer.provideMerge(Layer.mergeAll(planeLayer, clockLayer, sinkLayer)),
  );
  const app = busOver(outboxLayer);
  return Effect.gen(function* () {
    reset();
    const plane = yield* ControlPlane;
    const children = yield* Children;
    const bus = yield* SettleBus;
    yield* plane.upsertRun(runOf("run-2", "running"));
    yield* plane.upsertRun(runOf("run-1", "running", "run-2"));
    yield* children.ensure(identityOf("run-1")).pipe(Effect.orDie);
    yield* plane.upsertSettle(settleRow());

    // The child refuses the first delivery, so no applied record marks the row.
    yield* bus.pass;
    const first = yield* plane.pendingControls("run-1", 0);
    yield* bus.pass;
    const second = yield* plane.pendingControls("run-1", 0);

    // The outbox keeps one row per settle: a second pass re-offers the same id and payload.
    assert.strictEqual(first.length, 1);
    assert.strictEqual(second.length, 1);
    assert.strictEqual(second[0]?.id, first[0]?.id);
    assert.strictEqual(second[0]?.payload, first[0]?.payload);
    assert.strictEqual(second[0]?.requestId, settleRequestId("run-2", 4));
    assert.strictEqual((yield* plane.undeliveredSettles()).length, 1);

    // The successful delivery's applied record closes the row.
    assert.strictEqual(yield* plane.markSettleDelivered("run-2", 4, "run-1", "applied", 60), true);
    assert.deepStrictEqual(yield* plane.undeliveredSettles(), []);
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("the row is marked delivered when the waiter came back after the fact", () => {
  const drafts: ControlDraft[] = [];
  const app = busOver(outboxRecorder(drafts));
  return Effect.gen(function* () {
    reset();
    const plane = yield* ControlPlane;
    const bus = yield* SettleBus;
    yield* plane.upsertRun(runOf("run-1", "running", "run-2"));
    yield* plane.upsertSettle(settleRow());

    assert.strictEqual(yield* bus.pass, 0);

    // No host waiter and no live recipient: the plane is the backstop, so nothing loops.
    assert.deepStrictEqual(drafts, []);
    assert.deepStrictEqual(yield* bus.pending, []);
    assert.deepStrictEqual(
      (yield* plane.allSettles()).map((row) => [row.deliveredAt, row.deliveryReason]),
      [[clock, "projection_only"]],
    );
    // The silent close is reported too: an operator sees both ways a row is closed.
    assert.deepStrictEqual(
      log.lines.map((line) => [line.code, line.fields]),
      [["settle.skipped", { count: 1, recipients: "run-1", reason: "projection_only" }]],
    );
  }).pipe(Effect.provide(app), Effect.scoped);
});

it.effect("nothing is delivered when the awaiting run is terminal", () => {
  const drafts: ControlDraft[] = [];
  const app = busOver(outboxRecorder(drafts));
  return Effect.gen(function* () {
    reset();
    const plane = yield* ControlPlane;
    const children = yield* Children;
    const bus = yield* SettleBus;
    yield* plane.upsertRun(runOf("run-1", "answered", "run-2"));
    yield* children.ensure(identityOf("run-1")).pipe(Effect.orDie);
    yield* plane.upsertSettle(settleRow());

    assert.strictEqual(yield* bus.pass, 0);

    assert.deepStrictEqual(drafts, []);
    assert.deepStrictEqual(yield* bus.pending, []);
    assert.deepStrictEqual(
      log.lines.map((line) => [line.code, line.fields]),
      [["settle.skipped", { count: 1, recipients: "run-1", reason: "terminal_recipient" }]],
    );
  }).pipe(Effect.provide(app), Effect.scoped);
});
