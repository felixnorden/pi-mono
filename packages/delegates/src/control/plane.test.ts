/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, Option, Result } from "effect";
import type { RunLifecycle, RunRow } from "./schema.ts";
import { ControlPlane } from "./plane.ts";
import { join, makeTempDir } from "../../test-support/platform.ts";
import { layerKit } from "../../test-support/layer-kit.ts";

const perTest = it.layer(layerKit(ControlPlane.layerTest()), { buildPerTest: true });

const runOf = (
  runId: string,
  status: RunLifecycle,
  options: { readonly lane?: string; readonly updatedAt?: number } = {},
): RunRow => ({
  runId,
  status,
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: options.updatedAt ?? 0,
  ...(options.lane === undefined ? {} : { lane: options.lane }),
});

const usagePayload = (runId: string) =>
  `{"kind":"usage","runId":"${runId}","sequence":1,"at":10,"input":100,"output":20,"cost":0.5}`;

const failurePayload = (runId: string) =>
  `{"kind":"log","runId":"${runId}","sequence":2,"at":20,"level":"error","code":"boom"}`;

it.effect("a read-only plane answers its rows and refuses a write", () =>
  Effect.gen(function* () {
    const path = join(
      yield* Effect.promise(() => makeTempDir("delegates-plane-")),
      "control.sqlite",
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(ControlPlane.layerTest(path));
        yield* Context.get(context, ControlPlane).upsertRun(runOf("run-1", "claimed"));
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(ControlPlane.layerReadOnly(path));
        const plane = Context.get(context, ControlPlane);
        const row = yield* plane.run("run-1");
        assert.ok(Option.isSome(row));
        assert.strictEqual(row.value.status, "claimed");
        const written = yield* plane.upsertRun(runOf("run-2", "claimed")).pipe(Effect.result);
        assert.ok(Result.isFailure(written));
      }),
    );
  }),
);

perTest("runs", (it) => {
  it.effect("the stored run row is returned when the same run is recorded twice", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;

      yield* plane.upsertRun(runOf("run-1", "claimed", { updatedAt: 1 }));
      yield* plane.upsertRun(runOf("run-1", "running", { updatedAt: 2 }));

      const row = yield* plane.run("run-1");
      const all = yield* plane.allRuns();
      assert.strictEqual(all.length, 1);
      assert.ok(row._tag === "Some");
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.updatedAt, 2);
    }),
  );

  it.effect("the lane counts view counts each status once, per lane", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun(runOf("run-1", "running", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-2", "running", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-3", "answered", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-4", "running", { lane: "default" }));

      const counts = yield* plane.laneCounts();
      const audit = counts.filter((count) => count.lane === "audit");

      assert.deepStrictEqual(
        audit.map((count) => [count.status, count.count]),
        [
          ["answered", 1],
          ["running", 2],
        ],
      );
      assert.deepStrictEqual(
        counts.filter((count) => count.lane === "default").map((count) => count.count),
        [1],
      );
    }),
  );

  it.effect("the run store view answers the recorded path and no other run's", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun(runOf("run-1", "running"));
      yield* plane.upsertRun(runOf("run-2", "running"));
      yield* plane.upsertStore({
        runId: "run-1",
        storePath: "/sessions/s/runs/run-1.sqlite",
        lockPath: "/sessions/s/runs/run-1.lock",
        generation: "gen-1",
      });
      yield* plane.upsertStore({
        runId: "run-2",
        storePath: "/sessions/s/runs/run-2.sqlite",
        lockPath: "/sessions/s/runs/run-2.lock",
        generation: "gen-2",
      });

      const store = yield* plane.store("run-1");
      assert.ok(store._tag === "Some");
      assert.strictEqual(store.value.storePath, "/sessions/s/runs/run-1.sqlite");
      assert.strictEqual(store.value.generation, "gen-1");
      const other = yield* plane.store("run-2");
      assert.ok(other._tag === "Some");
      assert.strictEqual(other.value.storePath, "/sessions/s/runs/run-2.sqlite");
    }),
  );

  it.effect(
    "a trace row is identified by its run, sequence and kind, and the counts see it once",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        yield* plane.upsertRun(runOf("run-1", "running"));
        const insert = (kind: "usage" | "log", payload: string) =>
          plane.transaction((tx) =>
            Effect.asVoid(
              tx.insertTrace({
                runId: "run-1",
                sequence: kind === "usage" ? 1 : 2,
                kind,
                at: 10,
                payload,
              }),
            ),
          );

        yield* insert("usage", usagePayload("run-1"));
        yield* insert("usage", usagePayload("run-1"));
        yield* insert("log", failurePayload("run-1"));
        yield* insert("log", failurePayload("run-1"));

        const traces = yield* plane.traceRows("run-1");
        const spend = yield* plane.spendByRun();
        const failures = yield* plane.failuresByRun();
        assert.strictEqual(traces.length, 2);
        assert.deepStrictEqual(spend, [{ runId: "run-1", input: 100, output: 20, cost: 0.5 }]);
        assert.deepStrictEqual(failures, [{ runId: "run-1", count: 1 }]);
      }),
  );
});
