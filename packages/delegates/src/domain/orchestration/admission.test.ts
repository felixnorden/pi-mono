/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { ControlPlane, ControlPlaneTestLayer } from "../../control/plane.ts";
import type { RunLifecycle, RunRow } from "../../control/schema.ts";
import {
  AdmissionService,
  type AdmissionCaps,
  AdmissionServiceLayer,
} from "../../runtime/admission-service.ts";
import { ClockServiceLayer } from "../../runtime/clock.ts";
import { MergePlatformLayer } from "../../../test-support/layer-kit.ts";

/** The re-check moment the refusal names: the clock plus the poll interval. */
const NOW = 5_000;
const POLL_MS = 1_000;

const runOf = (runId: string, status: RunLifecycle, lane: string): RunRow => ({
  runId,
  status,
  lane,
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: 0,
});

/** Built once per test, so a case sets the caps it needs before it reads a count. */
const caps = { laneCap: 3, sessionCeiling: 9, pollMs: POLL_MS };

const setCaps = (next: Partial<AdmissionCaps>) => Object.assign(caps, next);

const app = AdmissionServiceLayer(caps).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ControlPlaneTestLayer(),
      ClockServiceLayer(() => NOW),
    ),
  ),
);

const PerTestLayer = it.layer(MergePlatformLayer(app), { buildPerTest: true });

PerTestLayer("counts", (it) => {
  it.effect("non-terminal run rows are counted when the store holds no task records", () =>
    Effect.gen(function* () {
      setCaps({ laneCap: 3, sessionCeiling: 9 });
      const plane = yield* ControlPlane;
      const admission = yield* AdmissionService;
      // One lane with three rows, one of them terminal, and one row in another lane.
      yield* plane.upsertRun(runOf("run-1", "running", "audit"));
      yield* plane.upsertRun(runOf("run-2", "claimed", "audit"));
      yield* plane.upsertRun(runOf("run-3", "answered", "audit"));
      yield* plane.upsertRun(runOf("run-4", "running", "default"));

      const counts = yield* admission.counts("audit");

      assert.deepStrictEqual(counts, { laneLive: 2, sessionLive: 3 });
    }),
  );

  it.effect("a group's own run row takes no slot, so its members decide the room", () =>
    Effect.gen(function* () {
      setCaps({ laneCap: 3, sessionCeiling: 9 });
      const plane = yield* ControlPlane;
      const admission = yield* AdmissionService;
      yield* plane.upsertRun({ ...runOf("run-group", "running", "audit"), mode: "fanout" });
      yield* plane.upsertRun({ ...runOf("run-review", "running", "audit"), mode: "review" });
      yield* plane.upsertRun(runOf("run-1", "claimed", "audit"));
      yield* plane.upsertRun({ ...runOf("run-workflow", "running", "audit"), mode: "workflow" });

      const counts = yield* admission.counts("audit");

      // The group rows hold nothing; the workflow row and the member still run.
      assert.deepStrictEqual(counts, { laneLive: 2, sessionLive: 2 });
    }),
  );

  it.effect("a refusal names the reason and the re-check moment when the lane cap is reached", () =>
    Effect.gen(function* () {
      setCaps({ laneCap: 1, sessionCeiling: 9 });
      const plane = yield* ControlPlane;
      const admission = yield* AdmissionService;
      yield* plane.upsertRun(runOf("run-1", "running", "audit"));

      const admitted = yield* admission.check("audit");

      assert.ok(Result.isFailure(admitted));
      assert.match(admitted.failure.message, /"audit"/);
      assert.match(admitted.failure.message, /1 of 1/);
      assert.strictEqual(admitted.failure.retryAt, NOW + POLL_MS);
    }),
  );

  it.effect("the session ceiling refuses even when the lane has room", () =>
    Effect.gen(function* () {
      setCaps({ laneCap: 4, sessionCeiling: 1 });
      const plane = yield* ControlPlane;
      const admission = yield* AdmissionService;
      yield* plane.upsertRun(runOf("run-1", "running", "default"));

      const admitted = yield* admission.check("audit");

      assert.ok(Result.isFailure(admitted));
      assert.match(admitted.failure.message, /1 of 1 in the session/);
    }),
  );
});
