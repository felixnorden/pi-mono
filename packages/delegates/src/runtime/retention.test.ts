/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/yield-in-call-argument -- a fixture plants rows and files and asserts over plain values */
/* oxlint-disable effecttsgo/async-function -- the tree scan walks a directory with the platform helpers' Promise shape, as every other scanner test does */
/* oxlint-disable effecttsgo/global-json-in-effect -- the fixture writes the lock record a child writes, which is JSON text by definition */
/* oxlint-disable effecttsgo/strict-effect-provide -- the debounce case builds the watch and its two doubles in the test's own scope, because the fork it starts is the subject */
import { assert, it } from "@effect/vitest";
import { Arbitrary, Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit/vitest";
import * as FileSystem from "effect/FileSystem";
import { TestClock } from "effect/testing";
import { ControlPlane, type ControlPlaneFailed, ControlPlaneTestLayer } from "../control/plane.ts";
import { isTerminalLifecycle, RunLifecycle, type ControlRow } from "../control/schema.ts";
import {
  dirEntries,
  existsPath,
  join,
  makeTempDir,
  readText,
  writeText,
} from "../../test-support/platform.ts";
import { PlatformServicesLayer } from "../../test-support/layer-kit.ts";
import {
  describeViolations,
  scanHygiene,
  type HygieneViolation,
} from "../../test-support/hygiene.ts";
import { LOCK_SUFFIX } from "../child/lock.ts";
import { Children, ChildrenTestLayer } from "./children.ts";
import { ClockServiceLayer } from "./clock.ts";
import { type LogSink, LogSinkServiceLayer } from "./log.ts";
import { ControlOutboxTestLayer } from "./outbox.ts";
import {
  RETENTION_DEBOUNCE_MS,
  Retention,
  RetentionSignal,
  eligibilityOf,
  type RetentionCandidate,
  type RetentionKeep,
  RetentionLayer,
  RetentionTestLayer,
  RetentionSignalLayer,
} from "./retention.ts";
import { RetentionWatchLayer } from "../layers.ts";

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
        // The claim persists the plan, so a pruned run must lose that row too.
        yield* tx.upsertPlan(runId, JSON.stringify({ runId }), 1);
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
const outbox = ControlOutboxTestLayer({
  enqueue: () => Effect.die("the retention pass never enqueues"),
  stream: () => Stream.die("the retention pass never streams"),
  markApplied: () => Effect.die("the retention pass never marks"),
  await: () => Effect.die("the retention pass never awaits"),
  pending: Effect.sync(() => undeliveredControls),
});

const BaseLayer = Layer.mergeAll(
  ControlPlaneTestLayer(),
  ChildrenTestLayer(),
  outbox,
  ClockServiceLayer(() => now),
  LogSinkServiceLayer(log),
);

/** One run-store directory per build, so a planted file is this build's only registry. */
const BuiltLayer = Layer.unwrap(
  Effect.promise(() => makeTempDir("delegates-retention-")).pipe(
    Effect.map((dir) => {
      runStoreDir = dir;
      return RetentionLayer({ runStoreDir: dir, windowMs: WINDOW_MS, log }).pipe(
        Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer)),
      );
    }),
  ),
);

const PerTestLayer = it.layer(BuiltLayer, { buildPerTest: true });

const reset = () => {
  log.lines.length = 0;
  undeliveredControls = [];
  now = 8 * DAY;
};

PerTestLayer("prune", (it) => {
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
        assert.ok(Option.isNone(yield* plane.readPlan("run-old")), "the plan row survived");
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

  it.effect("the store is kept and its record stays when the file system refuses the delete", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      const fs = yield* FileSystem.FileSystem;
      yield* plant("run-stuck", { terminalAt: DAY });
      // A directory nobody may write cannot lose a file: the pass must keep the row.
      yield* fs.chmod(runStoreDir, 0o500).pipe(Effect.orDie);

      const report = yield* Effect.ensuring(
        retention.prune,
        fs.chmod(runStoreDir, 0o700).pipe(Effect.orDie),
      );

      assert.deepStrictEqual(report.pruned, []);
      assert.deepStrictEqual(report.kept, [{ runId: "run-stuck", reason: "remove_failed" }]);
      // The record stays with the file, so the next pass retries the pair.
      assert.ok(Option.isSome(yield* plane.store("run-stuck")));
      assert.strictEqual(yield* Effect.promise(() => existsPath(storePathOf("run-stuck"))), true);
      assert.deepStrictEqual(codes(), ["retention.kept"]);
      assert.deepStrictEqual(log.lines[0]?.fields, {
        count: 1,
        runIds: "run-stuck",
        reason: "remove_failed",
      });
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

it.prop(
  "over every candidate, the decision names the first guard that holds",
  {
    status: Arbitrary.schema(RunLifecycle),
    terminalAt: Arbitrary.schema(Schema.Finite.pipe(Schema.UndefinedOr)),
    now: Arbitrary.schema(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
    windowMs: Arbitrary.schema(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
    recordedStorePath: Arbitrary.schema(Schema.String.pipe(Schema.UndefinedOr)),
    samePath: Arbitrary.schema(Schema.Boolean),
    inSpawnTable: Arbitrary.schema(Schema.Boolean),
    settleUndelivered: Arbitrary.schema(Schema.Boolean),
    controlUndelivered: Arbitrary.schema(Schema.Boolean),
  },
  (generated) => {
    const derived = "/runs/run-1.sqlite";
    const candidate: RetentionCandidate = {
      runId: "run-1",
      status: generated.status,
      terminalAt: generated.terminalAt,
      now: generated.now,
      windowMs: generated.windowMs,
      recordedStorePath:
        generated.recordedStorePath === undefined || generated.samePath
          ? generated.recordedStorePath
          : "/runs/another.sqlite",
      derivedStorePath: derived,
      inSpawnTable: generated.inSpawnTable,
      settleUndelivered: generated.settleUndelivered,
      controlUndelivered: generated.controlUndelivered,
    };

    // The oracle restates the documented order, so a reordered or skipped guard fails
    // and the report still says one word per run.
    const gates: RetentionKeep[] = [];
    if (!isTerminalLifecycle(candidate.status)) gates.push("not_terminal");
    if (candidate.recordedStorePath === undefined) gates.push("no_store");
    if (candidate.terminalAt === undefined) gates.push("window_open");
    else if (candidate.now - candidate.terminalAt < candidate.windowMs) gates.push("window_open");
    if (candidate.inSpawnTable) gates.push("in_spawn_table");
    if (candidate.settleUndelivered) gates.push("settle_undelivered");
    if (candidate.controlUndelivered) gates.push("control_undelivered");
    if (
      candidate.recordedStorePath !== undefined &&
      candidate.recordedStorePath !== candidate.derivedStorePath
    ) {
      gates.push("path_mismatch");
    }

    const decision = eligibilityOf(candidate);
    const expected = gates[0];
    if (expected === undefined) {
      assert.ok(Result.isSuccess(decision), String(decision));
      assert.deepStrictEqual(decision.success, {
        runId: "run-1",
        storePath: derived,
        lockPath: `${derived}${LOCK_SUFFIX}`,
      });
      return;
    }
    assert.ok(Result.isFailure(decision), String(decision));
    assert.strictEqual(decision.failure, expected);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.effect("the pass runs again after a run reaches terminal when the debounce elapses", () => {
  let passes = 0;
  const counted = RetentionTestLayer({
    prune: Effect.sync(() => {
      passes += 1;
      return { pruned: [], kept: [] };
    }),
  });
  const watch = RetentionWatchLayer(RETENTION_DEBOUNCE_MS).pipe(
    Layer.provideMerge(Layer.mergeAll(counted, RetentionSignalLayer)),
  );
  return Effect.gen(function* () {
    yield* Layer.build(watch);
    const signal = yield* RetentionSignal;

    // A burst of terminals inside one window is one pass, not one pass per terminal.
    yield* signal.note;
    yield* signal.note;
    yield* signal.note;
    yield* Effect.yieldNow;
    yield* TestClock.adjust(RETENTION_DEBOUNCE_MS);
    yield* Effect.yieldNow;
    assert.strictEqual(passes, 1);

    // The next terminal schedules the next pass.
    yield* signal.note;
    yield* Effect.yieldNow;
    yield* TestClock.adjust(RETENTION_DEBOUNCE_MS);
    yield* Effect.yieldNow;
    assert.strictEqual(passes, 2);
  }).pipe(Effect.provide([counted, RetentionSignalLayer]), Effect.scoped);
});

it("nothing is deleted by a child when a run goes terminal", async () => {
  const packageRoot = join(import.meta.dirname, "..", "..");
  const found: { path: string; source: string }[] = [];
  const collect = async (dir: string): Promise<void> => {
    for (const entry of await dirEntries(join(packageRoot, dir))) {
      const path = join(dir, entry.name);
      if (entry.directory) await collect(path);
      else found.push({ path, source: await readText(join(packageRoot, path)) });
    }
  };
  await collect("src/child");

  const violations: readonly HygieneViolation[] = scanHygiene(found);

  assert.deepStrictEqual(violations, [], describeViolations(violations));
  // The rule is live: a child that removes a file breaks it, and the lock file's own release is the exception.
  assert.deepStrictEqual(
    scanHygiene([
      { path: "src/child/elsewhere.ts", source: "fs.remove(storePath);\n" },
      { path: "src/child/lock.ts", source: "unlinkSync(lockPath);\n" },
    ]).map((violation) => violation.kind),
    ["child-delete"],
  );
});
