/* oxlint-disable effecttsgo/effect-fn-opportunity -- a fixture keeps its plain assertions inline */
import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Option } from "effect";
import { ControlPlane } from "../control/plane.ts";
import { Broker } from "./broker.ts";
import { ClockService } from "./clock.ts";
import { LogSinkService, nullLogSink } from "./log.ts";
import { waitForPlane } from "./plane-wait.ts";
import { layerKit } from "../../test-support/layer-kit.ts";

const now = 1_000;

const sinks = LogSinkService.layer(nullLogSink);
const deps = Layer.mergeAll(
  ControlPlane.layerTest(),
  Broker.layer().pipe(Layer.provideMerge(sinks)),
  ClockService.layer(() => now),
  sinks,
);
const perTest = it.layer(layerKit(deps), { buildPerTest: true });

perTest("waitForPlane", (it) => {
  it.effect("the terminal row is returned at once when the run already settled", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "answered",
        answer: "hello",
        feedCursor: 3,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 10,
      });

      const row = yield* waitForPlane({ runId: "run-1", waitMs: 60_000 });

      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "answered");
      assert.strictEqual(row.value.answer, "hello");
    }),
  );

  it.effect("a settle notice wakes the wait before the poll backstop", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const broker = yield* Broker;
      yield* plane.upsertRun({
        runId: "run-2",
        status: "running",
        feedCursor: 1,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 1,
      });

      const fiber = yield* Effect.forkChild(waitForPlane({ runId: "run-2", waitMs: 60_000 }));
      yield* Effect.yieldNow;
      yield* plane.upsertRun({
        runId: "run-2",
        status: "answered",
        answer: "hello",
        feedCursor: 2,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 2,
      });
      yield* broker.notifySettled({
        runId: "run-2",
        sequence: 2,
        outcome: { status: "answered", answer: "hello" },
      });

      const row = yield* Fiber.join(fiber);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "answered");
      assert.strictEqual(row.value.answer, "hello");
    }),
  );
});
