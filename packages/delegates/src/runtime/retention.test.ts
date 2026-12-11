/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/yield-in-call-argument -- a fixture plants rows and files and asserts over plain values */
/* oxlint-disable effecttsgo/global-json-in-effect -- the fixture writes the lock record a child writes, which is JSON text by definition */
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option, Result, Stream } from "effect";
import { ControlPlane, type ControlPlaneFailed } from "../control/plane.ts";
import type { ControlRow, RunLifecycle } from "../control/schema.ts";
import { existsPath, join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { layerKit } from "../../test-support/layer-kit.ts";
import { LOCK_SUFFIX } from "../child/lock.ts";
import { Children } from "./children.ts";
import { ClockService } from "./clock.ts";
import { LogSinkService, type LogSink } from "./log.ts";
import { ControlOutbox } from "./outbox.ts";
import { Retention, eligibilityOf, type RetentionCandidate } from "./retention.ts";

/** One day, so a window and an age read as days. */
const DAY = 24 * 60 * 60 * 1_000;

/** The plan's window: seven days. */
const WINDOW_MS = 7 * DAY;

/** A pid no host runs, so the lock file it names is a dead writer's. */
const DEAD_PID = 999_999;

/** The directory the pass reads; one fresh directory per build. */
let runStoreDir = "";

/** The host's `now`, moved by a test so a run's age is a value it chooses. */
let now = 8 * DAY;

/** The control rows the outbox double reports as undelivered. */
let undeliveredControls: ControlRow[] = [];

/** Every log line the pass wrote, in order. */
const lines: { level: string; code: string; fields?: unknown }[] = [];

const log: LogSink & { readonly lines: typeof lines } = {
  lines,
  write: (level, code, fields) => {
    lines.push({ level, code, fields });
  },
};

const codes = (): readonly string[] => log.lines.map((entry) => entry.code);

/** The store path the run's identity derives: its id in the run-store directory. */
const storePathOf = (runId: string): string => join(runStoreDir, `${runId}.sqlite`);

/** The lock file beside that store. */
const lockPathOf = (runId: string): string => `${storePathOf(runId)}${LOCK_SUFFIX}`;

/** One run as the fold leaves it: the row, its store row, one trace row and both files. */
const plant = (
  runId: string,
  fields: {
    readonly status?: RunLifecycle;
    readonly terminalAt?: number;
    readonly recordedStorePath?: string;
    readonly pid?: number;
    readonly answer?: string;
  } = {},
): Effect.Effect<void, ControlPlaneFailed, ControlPlane> =>
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const storePath = fields.recordedStorePath ?? storePathOf(runId);
    yield* plane.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.upsertRun({
          runId,
          sessionId: "s-1",
          lane: "default",
          definition: "scout",
          mode: "single",
          execution: "wait",
          status: fields.status ?? "answered",
          generation: "gen-1",
          feedCursor: 2,
          appliedControl: 0,
          createdAt: 1,
          updatedAt: 2,
          terminalAt: fields.terminalAt,
          answer: fields.answer ?? "the answer",
        });
        yield* tx.upsertStore({
          runId,
          storePath,
          lockPath: `${storePath}${LOCK_SUFFIX}`,
          generation: "gen-1",
        });
        yield* tx.insertTrace({ runId, sequence: 1, kind: "state", at: 2, payload: "{}" });
      }),
    );
    yield* Effect.promise(() => writeText(storePath, `store of ${runId}`));
    yield* Effect.promise(() =>
      writeText(
        `${storePath}${LOCK_SUFFIX}`,
        JSON.stringify({ pid: fields.pid ?? DEAD_PID, generation: "gen-1", runId }),
      ),
    );
  });

const undeliveredSettle = (settledRunId: string, recipientRunId: string) =>
  Effect.flatMap(ControlPlane, (plane) =>
    plane.upsertSettle({
      settledRunId,
      finishedSequence: 2,
      recipientRunId,
      outcome: `{"status":"answered","answer":"the answer"}`,
      announcedAt: 2,
    }),
  );

const undeliveredControl = (runId: string): ControlRow => ({
  id: 1,
  runId,
  kind: "settle",
  payload: "{}",
  requestId: `settle:${runId}:2`,
  createdAt: 2,
});

/** A ControlOutbox double: the pass reads `pending` and writes nothing here. */
const outbox = ControlOutbox.layerTest({
  enqueue: () => Effect.die("the retention pass never enqueues"),
  stream: () => Stream.die("the retention pass never streams"),
  markApplied: () => Effect.die("the retention pass never marks"),
  await: () => Effect.die("the retention pass never awaits"),
  pending: Effect.sync(() => undeliveredControls),
});

const base = Layer.mergeAll(
  ControlPlane.layerTest(),
  Children.layerTest(),
  outbox,
  ClockService.layer(() => now),
  LogSinkService.layer(log),
);

/** One run-store directory per build, so a planted file is this build's only registry. */
const built = Layer.unwrap(
  Effect.map(
    Effect.promise(() => makeTempDir("delegates-retention-")),
    (dir) => {
      runStoreDir = dir;
      return Retention.layer({ runStoreDir: dir, windowMs: WINDOW_MS, log }).pipe(
        Layer.provideMerge(Layer.mergeAll(base, layerKit(Layer.empty))),
      );
    },
  ),
);

const perTest = it.layer(built, { buildPerTest: true });

const reset = () => {
  log.lines.length = 0;
  undeliveredControls = [];
  now = 8 * DAY;
};

perTest("prune", (it) => {
  it.effect(
    "the store, trace rows, run-to-store row and lock file are pruned when the window has closed",
    () =>
      Effect.gen(function* () {
        reset();
        const plane = yield* ControlPlane;
        const retention = yield* Retention;
        yield* plant("run-old", { terminalAt: DAY });

        const report = yield* retention.prune;

        assert.deepStrictEqual(report.pruned, ["run-old"]);
        assert.deepStrictEqual(report.kept, []);
        assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-old"))), false);
        assert.strictEqual(yield* Effect.promise(() => existsPath(lockPathOf("run-old"))), false);
        assert.deepStrictEqual(yield* plane.traceRows("run-old"), []);
        assert.ok(Option.isNone(yield* plane.store("run-old")));
        // The rollup stays with the row: the run and its answer are still readable.
        const row = yield* plane.run("run-old");
        assert.ok(Option.isSome(row));
        assert.strictEqual(row.value.answer, "the answer");
        assert.strictEqual(row.value.status, "answered");
        assert.deepStrictEqual(codes(), ["retention.pruned"]);
        assert.deepStrictEqual(log.lines[0]?.fields, { count: 1, runIds: "run-old" });
      }),
  );

  it.effect("the store is kept when the run is non-terminal", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      yield* plant("run-parked", { status: "parked", terminalAt: DAY });

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [{ runId: "run-parked", reason: "not_terminal" }]);
      assert.ok(Option.isSome(yield* plane.store("run-parked")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-parked"))), true);
      // One report line for the pass, not one per row.
      assert.deepStrictEqual(codes(), ["retention.kept"]);
    }),
  );

  it.effect("the store is kept when the window has not closed", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      yield* plant("run-young", { terminalAt: now - DAY });

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [{ runId: "run-young", reason: "window_open" }]);
      assert.ok(Option.isSome(yield* plane.store("run-young")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-young"))), true);
    }),
  );

  it.effect("the store is kept when the run is in the spawn table", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      const children = yield* Children;
      yield* plant("run-resumed", { terminalAt: DAY });
      yield* children.ensure({
        version: 1,
        runId: "run-resumed",
        sessionId: "s-1",
        token: "gen-1",
        cwd: "/tmp/project",
        storePath: storePathOf("run-resumed"),
        lockPath: lockPathOf("run-resumed"),
      });

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [{ runId: "run-resumed", reason: "in_spawn_table" }]);
      assert.ok(Option.isSome(yield* plane.store("run-resumed")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-resumed"))), true);
    }),
  );

  it.effect("the store is kept when a settle row for the run is undelivered", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      yield* plant("run-settling", { terminalAt: DAY });
      yield* undeliveredSettle("run-settling", "run-parent");

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [
        { runId: "run-settling", reason: "settle_undelivered" },
      ]);
      assert.ok(Option.isSome(yield* plane.store("run-settling")));
      assert.strictEqual(
        yield* Effect.promise(() => existsPath(storePathOf("run-settling"))),
        true,
      );
    }),
  );

  it.effect("the store is kept when a control row for the run is undelivered", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      yield* plant("run-steered", { terminalAt: DAY });
      undeliveredControls = [undeliveredControl("run-steered")];

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [
        { runId: "run-steered", reason: "control_undelivered" },
      ]);
      assert.ok(Option.isSome(yield* plane.store("run-steered")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-steered"))), true);
    }),
  );

  it.effect("the store is kept when the recorded path differs from the derived path", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      // The row points at another run's file: a damaged record cannot delete it.
      yield* plant("run-damaged", { terminalAt: DAY, recordedStorePath: storePathOf("run-other") });
      yield* plant("run-other", { status: "running", terminalAt: 0 });

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [
        { runId: "run-damaged", reason: "path_mismatch" },
        { runId: "run-other", reason: "not_terminal" },
      ]);
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-other"))), true);
      assert.ok(Option.isSome(yield* plane.store("run-damaged")));
      assert.deepStrictEqual(codes(), ["retention.path_mismatch", "retention.kept"]);
    }),
  );

  it.effect("a lock file whose pid is alive keeps the store it guards", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      yield* plant("run-held", { terminalAt: DAY, pid: 1 });

      const report = yield* retention.prune;

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [{ runId: "run-held", reason: "lock_held" }]);
      assert.ok(Option.isSome(yield* plane.store("run-held")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-held"))), true);
    }),
  );
});

it("the eligibility function keeps a run for the first guard that holds", () => {
  const candidate: RetentionCandidate = {
    runId: "run-1",
    status: "answered",
    terminalAt: DAY,
    now: 8 * DAY,
    windowMs: WINDOW_MS,
    recordedStorePath: "/runs/run-1.sqlite",
    derivedStorePath: "/runs/run-1.sqlite",
    inSpawnTable: false,
    settleUndelivered: false,
    controlUndelivered: false,
  };
  const reasonOf = (patch: Partial<RetentionCandidate>): string => {
    const decision = eligibilityOf({ ...candidate, ...patch });
    return Result.isFailure(decision) ? decision.failure : "pruned";
  };

  assert.strictEqual(reasonOf({}), "pruned");
  assert.strictEqual(reasonOf({ status: "parked" }), "not_terminal");
  assert.strictEqual(reasonOf({ recordedStorePath: undefined }), "no_store");
  assert.strictEqual(reasonOf({ terminalAt: undefined }), "window_open");
  assert.strictEqual(reasonOf({ now: DAY + WINDOW_MS - 1 }), "window_open");
  assert.strictEqual(reasonOf({ now: DAY + WINDOW_MS }), "pruned");
  assert.strictEqual(reasonOf({ inSpawnTable: true }), "in_spawn_table");
  assert.strictEqual(reasonOf({ settleUndelivered: true }), "settle_undelivered");
  assert.strictEqual(reasonOf({ controlUndelivered: true }), "control_undelivered");
  assert.strictEqual(reasonOf({ recordedStorePath: "/runs/run-2.sqlite" }), "path_mismatch");
  // The first guard that holds names the reason, so the report stays one word.
  assert.strictEqual(reasonOf({ status: "parked", inSpawnTable: true }), "not_terminal");
});
