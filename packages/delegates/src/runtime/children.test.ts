/* oxlint-disable effecttsgo/global-json, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/yield-in-call-argument -- a fixture plants a lock file as the child writes it and inspects plain values; the Effect-native forms add no coverage */
import { assert, it } from "@effect/vitest";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Record as Rec,
  Result,
  Stream,
} from "effect";
import type { SpawnIdentity } from "../transport/contract.ts";
import { PlatformServicesLayer } from "../../test-support/layer-kit.ts";
import { existsPath, join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { ControlPlane, ControlPlaneTestLayer } from "../control/plane.ts";
import { DEFAULTS } from "./config.ts";
import {
  CHILD_EXITED,
  Children,
  HANDSHAKE_TIMEOUT,
  forgetRecord,
  type ChildProcesses,
  ChildrenLayer,
} from "./children.ts";
import { systemTimers, ClockServiceLayer, TimersServiceLayer } from "./clock.ts";
import { type LogSink, LogSinkServiceLayer } from "./log.ts";
import { fakeSpawnRegistry, spawnEnv, type SpawnedChild, SpawnerTestLayer } from "./spawner.ts";

/** Where the run stores and their lock files live; one fresh directory per build. */
let runStoreDir = "";

/** The host's `now`, moved by a test so a claim's deadline is a value it chooses. */
let now = 1_000;

/** The pids the fake process table reports alive; a kill removes one. */
const live = new Set<number>();

/** Every signal the sweep sent, in order: the test's proof that a kill happened once. */
const signals: { pid: number; signal: string }[] = [];

const processes: ChildProcesses = {
  alive: (pid) => live.has(pid),
  kill: (pid, signal) => {
    signals.push({ pid, signal });
    live.delete(pid);
  },
};

const identity = (runId: string): SpawnIdentity => ({
  version: 1,
  runId,
  sessionId: "s-1",
  token: `token-${runId}`,
  cwd: "/tmp/project",
  storePath: join(runStoreDir, `${runId}.sqlite`),
  lockPath: join(runStoreDir, `${runId}.sqlite.lock`),
});

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const registry = fakeSpawnRegistry();

const BaseLayer = Layer.mergeAll(
  SpawnerTestLayer(registry),
  ControlPlaneTestLayer(),
  ClockServiceLayer(() => now),
  TimersServiceLayer(systemTimers),
  LogSinkServiceLayer(log),
);

/** One temp directory per build, so a lock file a test plants is this build's only registry. */
const BuiltLayer = Layer.unwrap(
  Effect.promise(() => makeTempDir("delegates-children-")).pipe(
    Effect.map((dir) => {
      runStoreDir = dir;
      return ChildrenLayer({
        entry: "/tmp/launcher.mjs",
        socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
        agentDir: "/tmp/agent",
        sessionId: "s-1",
        cwd: "/tmp/project",
        runStoreDir: dir,
        handshakeTimeoutMs: DEFAULTS.process.handshakeTimeoutMs,
        spawnTimeoutMs: DEFAULTS.process.spawnTimeoutMs,
        heartbeatMs: DEFAULTS.process.heartbeatMs,
        idleMs: DEFAULTS.process.idleMs,
        processes,
        log,
      });
    }),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer)));

/** A second table whose idle window is shorter than three beats, so the cap is the bound. */
const CappedBuiltLayer = Layer.unwrap(
  Effect.promise(() => makeTempDir("delegates-children-capped-")).pipe(
    Effect.map((dir) => {
      runStoreDir = dir;
      return ChildrenLayer({
        entry: "/tmp/launcher.mjs",
        socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
        agentDir: "/tmp/agent",
        sessionId: "s-1",
        cwd: "/tmp/project",
        runStoreDir: dir,
        handshakeTimeoutMs: DEFAULTS.process.handshakeTimeoutMs,
        spawnTimeoutMs: DEFAULTS.process.spawnTimeoutMs,
        heartbeatMs: DEFAULTS.process.heartbeatMs,
        idleMs: 6_000,
        processes,
        log,
      });
    }),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer)));

/** A third table whose spawn budget is a few milliseconds, so the bound is observable. */
const TimedBuiltLayer = Layer.unwrap(
  Effect.promise(() => makeTempDir("delegates-children-timed-")).pipe(
    Effect.map((dir) => {
      runStoreDir = dir;
      return ChildrenLayer({
        entry: "/tmp/launcher.mjs",
        socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
        agentDir: "/tmp/agent",
        sessionId: "s-1",
        cwd: "/tmp/project",
        runStoreDir: dir,
        handshakeTimeoutMs: DEFAULTS.process.handshakeTimeoutMs,
        spawnTimeoutMs: 5,
        heartbeatMs: DEFAULTS.process.heartbeatMs,
        idleMs: DEFAULTS.process.idleMs,
        processes,
        log,
      });
    }),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer)));

const PerTestLayer = it.layer(BuiltLayer, { buildPerTest: true });
const CappedPerTestLayer = it.layer(CappedBuiltLayer, { buildPerTest: true });
const TimedPerTestLayer = it.layer(TimedBuiltLayer, { buildPerTest: true });

const reset = () => {
  registry.invocations.length = 0;
  registry.handles.clear();
  registry.started = undefined;
  registry.gate = undefined;
  registry.command = undefined;
  log.lines.length = 0;
  signals.length = 0;
  live.clear();
  now = 1_000;
};

const codes = (): readonly string[] => log.lines.map((line) => line.code);

/** One lock file as a child writes it: the record holds the pid the writer runs under. */
const plantLock = (runId: string, pid: number): Promise<void> =>
  writeText(identity(runId).lockPath, JSON.stringify({ pid, generation: "gen-1", runId }));

const claimRow = (runId: string, at: number) =>
  Effect.flatMap(ControlPlane, (plane) =>
    plane
      .transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.upsertRun({
            runId,
            sessionId: "s-1",
            lane: "default",
            definition: "scout",
            mode: "single",
            execution: "wait",
            status: "claimed",
            generation: "gen-1",
            feedCursor: 0,
            appliedControl: 0,
            createdAt: at,
            updatedAt: at,
          });
          yield* tx.upsertStore({
            runId,
            storePath: identity(runId).storePath,
            lockPath: identity(runId).lockPath,
            generation: "gen-1",
          });
        }),
      )
      .pipe(Effect.orDie),
  );

/** A run row plus its recorded store, as the supervisor's fold and claim leave it. */
const seedRow = (
  runId: string,
  at: number,
  status: "running" | "parked" = "running",
  reapReason?: string,
) =>
  Effect.flatMap(ControlPlane, (plane) =>
    plane
      .transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.upsertRun({
            runId,
            sessionId: "s-1",
            lane: "default",
            definition: "scout",
            mode: "single",
            execution: "wait",
            status,
            generation: "gen-1",
            feedCursor: 1,
            appliedControl: 0,
            createdAt: at,
            updatedAt: at,
            lastSeenAt: at,
            ...(reapReason === undefined ? {} : { reapReason }),
          });
          yield* tx.upsertStore({
            runId,
            storePath: identity(runId).storePath,
            lockPath: identity(runId).lockPath,
            generation: "gen-1",
          });
        }),
      )
      .pipe(Effect.orDie),
  );

PerTestLayer("the spawn table", (it) => {
  it.effect("a claim's ensure spawns one child from its identity and no credential", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;

      yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 1);
      const invocation = registry.invocations[0];
      assert.ok(invocation !== undefined);
      assert.strictEqual(invocation.socketPath, "/tmp/sessions/pi-delegates-s-1-7.sock");
      assert.strictEqual(invocation.token, "token-run-1");
      assert.strictEqual(invocation.runId, "run-1");
      assert.strictEqual(invocation.storePath, join(runStoreDir, "run-1.sqlite"));
      assert.strictEqual(invocation.lockPath, join(runStoreDir, "run-1.sqlite.lock"));
      const env = spawnEnv(invocation);
      const secrets = Rec.keys(env).filter((key) => /key/i.test(key));
      assert.deepStrictEqual(secrets, []);
    }),
  );

  it.effect("a second ensure keeps the live child and spawns nothing", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;

      const first = yield* children.ensure(identity("run-1"));
      const second = yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 1);
      assert.strictEqual(first, second);
    }),
  );

  it.effect("two callers that ask at once share one spawn", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      registry.started = started;
      registry.gate = gate;

      const first = yield* children.ensure(identity("run-1")).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      registry.started = undefined;
      const second = yield* children.ensure(identity("run-1")).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
        concurrency: 2,
      });
      assert.strictEqual(registry.invocations.length, 1);
      assert.strictEqual(a.pid, b.pid);
    }),
  );

  it.effect(
    "an interrupted ensure frees the run for the next caller",
    () =>
      Effect.gen(function* () {
        reset();
        const children = yield* Children;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        registry.started = started;
        registry.gate = gate;

        const first = yield* children.ensure(identity("run-1")).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);

        // A slot the interrupt left behind would make this wait forever. No clock guard
        // here: a budget spends before the spawn's file reads finish, so it fails a
        // healthy run. This test's own timeout names the hang instead.
        registry.started = undefined;
        registry.gate = undefined;
        yield* children.ensure(identity("run-1"));
        assert.strictEqual(registry.invocations.length, 1);
      }),
    2_000,
  );

  it.effect("a child whose process ended never blocks the next spawn", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const first = yield* children.ensure(identity("run-1"));

      // The process ends. Whether the watcher or this caller wins the race, the run
      // must be spawnable: a row whose handle is gone is not a child.
      yield* first.kill;
      const second = yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 2);
      assert.notStrictEqual(second.pid, first.pid);
    }),
  );

  it.effect("a child leaves the table when its handle reports exit", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const handle = yield* children.ensure(identity("run-1"));

      yield* Deferred.succeed(handle.exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.orDie);
      yield* Effect.yieldNow;
      // A fresh ensure after the exit starts the run's next process, from the same row.
      yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 2);
    }),
  );

  it.effect("a child that exits before handshake fails the claimed row", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const plane = yield* ControlPlane;
      yield* claimRow("run-1", 1_000);
      const handle = yield* children.ensure({ ...identity("run-1"), token: "gen-1" });
      const observed = yield* children.exitedBeforeBoot.pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.repeat(Effect.yieldNow, { times: 5 });

      yield* Deferred.succeed(handle.exited, ChildProcessSpawner.ExitCode(1)).pipe(Effect.orDie);
      yield* Effect.repeat(Effect.yieldNow, { times: 5 });

      const row = yield* plane.run("run-1").pipe(Effect.orDie);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "failed");
      assert.strictEqual(row.value.diagnostic, CHILD_EXITED);
      assert.ok(codes().includes("child.exited_before_boot"), codes().join(","));
      const fact = yield* Fiber.join(observed);
      assert.ok(Option.isSome(fact), "the failed row is announced for the terminal reactions");
      assert.strictEqual(fact.value.runId, "run-1");
      assert.strictEqual(fact.value.diagnostic, CHILD_EXITED);
    }),
  );

  it.effect("the spawn line names the executable that started the child", () =>
    Effect.gen(function* () {
      reset();
      // A name the fake does not default to, so a logged constant would fail this.
      registry.command = "bun";
      const children = yield* Children;
      yield* children.ensure(identity("run-1"));

      const spawned = log.lines.find((line) => line.code === "child.spawned");
      assert.ok(spawned !== undefined, "the spawn line is written");
      assert.strictEqual(
        (spawned.fields as { command?: string } | undefined)?.command,
        "bun",
        "the log carries the handle's runtime name, not a constant",
      );
    }),
  );

  it.effect("a reap forgets the row before the kill, so no exit line blames the child", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const handle = yield* children.ensure(identity("run-1"));

      yield* children.reap("run-1", "settle");
      // The fake's own kill resolves the exit; the row was already gone, so the watcher
      // has nothing to report and a healthy settle is not a crash in the log.
      yield* Deferred.succeed(handle.exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.orDie);
      yield* Effect.yieldNow;

      assert.deepStrictEqual(codes(), ["child.spawned", "child.reaped"]);
      assert.strictEqual(yield* children.live("run-1"), false);
    }),
  );

  it.effect("a park reaps the child with its reason and forgets it", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* children.ensure(identity("run-1"));

      yield* children.reap("run-1", "park");

      const live = yield* children.live("run-1");
      assert.strictEqual(live, false);
      const reaped = log.lines.find((line) => line.code === "child.reaped");
      assert.ok(reaped !== undefined);
      assert.deepStrictEqual(reaped.fields, { runId: "run-1", reason: "park" });
    }),
  );
});

TimedPerTestLayer("the spawn bound", (it) => {
  it.effect("a spawn that outlives its budget fails and kills the writer it started", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      registry.started = started;
      registry.gate = gate;
      // The child the cut-off call started wrote its lock; nothing holds a handle.
      live.add(7_777);
      yield* Effect.promise(() => plantLock("run-1", 7_777));

      // The harness's clock is the TestClock, so the budget is spent by advancing it.
      const fiber = yield* children.ensure(identity("run-1")).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.millis(50));
      const outcome = yield* Fiber.join(fiber);

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure._tag, "ChildSpawnFailed");
      assert.deepStrictEqual(signals, [{ pid: 7_777, signal: "SIGTERM" }]);
    }),
  );

  it.effect("a lock naming this process is never signalled", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      registry.started = started;
      registry.gate = gate;
      // A lock a reused or a hand-planted pid names: this process, and init.
      live.add(process.pid);
      live.add(1);
      yield* Effect.promise(() => plantLock("run-1", process.pid));

      const fiber = yield* children.ensure(identity("run-1")).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.millis(50));
      const outcome = yield* Fiber.join(fiber);

      assert.ok(Result.isFailure(outcome));
      assert.deepStrictEqual(signals, []);
    }),
  );
});

PerTestLayer("the spawn table", (it) => {
  it("a forgotten row is only the one the caller named", () => {
    const child = (pid: number): SpawnedChild => ({
      pid,
      command: "node",
      exited: undefined as never,
      kill: Effect.void,
      isRunning: Effect.succeed(true),
    });
    const old = child(1_001);
    const fresh = child(1_002);
    const rows = new Map([["run-1", { identity: identity("run-1"), handle: fresh }]]);

    // Reaping the process a resume already replaced keeps the resumed child's row.
    assert.strictEqual(forgetRecord(rows, "run-1", old), rows);
    assert.strictEqual(forgetRecord(rows, "run-1", fresh).has("run-1"), false);
  });
});

PerTestLayer("the orphan sweep", (it) => {
  it.effect("a dead pid's lock is reclaimed and nothing is killed when the supervisor starts", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* claimRow("run-1", 0);
      // The run row still owns the store, and the lock's writer is gone.
      yield* Effect.promise(() => plantLock("run-1", 999_999_999));

      const report = yield* children.sweepOrphans;

      assert.deepStrictEqual(report, { reclaimed: 1, killed: 0 });
      assert.deepStrictEqual(codes(), ["lock.reclaimed"]);
      assert.strictEqual(
        yield* Effect.promise(() => existsPath(identity("run-1").lockPath)),
        false,
      );
      assert.deepStrictEqual(registry.invocations, []);
    }),
  );

  it.effect("a live pid the current spawn table holds is not killed when the sweep runs", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const handle = yield* children.ensure(identity("run-1"));
      live.add(handle.pid);
      yield* Effect.promise(() => plantLock("run-1", handle.pid));

      const report = yield* children.sweepOrphans;

      // The table, not the run row, is the evidence: this child is this supervisor's.
      assert.deepStrictEqual(report, { reclaimed: 0, killed: 0 });
      assert.deepStrictEqual(signals, []);
      assert.deepStrictEqual(codes(), ["child.spawned"]);
      assert.strictEqual(yield* Effect.promise(() => existsPath(identity("run-1").lockPath)), true);
    }),
  );

  it.effect("a live pid that no run row accounts for is killed when the sweep runs", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      live.add(42_424);
      yield* Effect.promise(() => plantLock("run-orphan", 42_424));

      const report = yield* children.sweepOrphans;

      assert.deepStrictEqual(report, { reclaimed: 0, killed: 1 });
      assert.deepStrictEqual(signals, [{ pid: 42_424, signal: "SIGTERM" }]);
      assert.deepStrictEqual(codes(), ["orphan.reaped"]);
      assert.deepStrictEqual(log.lines[0]?.fields, {
        path: identity("run-orphan").lockPath,
        runId: "run-orphan",
        pid: 42_424,
      });
      // Nothing is adopted: the service offers no member that would take a live pid over.
      assert.strictEqual("adopt" in children, false);
    }),
  );

  it.effect("the sweep never signals this process or init", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      // A hand-planted lock naming the supervisor itself, and one naming init.
      live.add(process.pid);
      live.add(1);
      yield* Effect.promise(() => plantLock("run-self", process.pid));
      yield* Effect.promise(() => plantLock("run-init", 1));

      const report = yield* children.sweepOrphans;

      assert.deepStrictEqual(report, { reclaimed: 0, killed: 0 });
      assert.deepStrictEqual(signals, []);
      assert.deepStrictEqual(codes(), []);
    }),
  );

  it.effect(
    "a live pid that the current spawn table does not hold is killed even when a run row exists",
    () =>
      Effect.gen(function* () {
        reset();
        const children = yield* Children;
        yield* claimRow("run-2", 0);
        live.add(43_434);
        yield* Effect.promise(() => plantLock("run-2", 43_434));

        const report = yield* children.sweepOrphans;

        // A spared orphan would hold the store lock and block every later spawn.
        assert.deepStrictEqual(report, { reclaimed: 0, killed: 1 });
        assert.deepStrictEqual(signals, [{ pid: 43_434, signal: "SIGTERM" }]);
        assert.strictEqual(registry.invocations.length, 0);
      }),
  );

  it.effect("a stale lock is reclaimed before a spawn attempt", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* Effect.promise(() => plantLock("run-1", 999_999_999));

      yield* children.ensure(identity("run-1"));

      // The reclaim runs before each attempt, not only at start.
      assert.deepStrictEqual(codes(), ["lock.reclaimed", "child.spawned"]);
      assert.strictEqual(registry.invocations.length, 1);
      assert.strictEqual(
        yield* Effect.promise(() => existsPath(identity("run-1").lockPath)),
        false,
      );
    }),
  );

  it.effect(
    "a claimed run past its handshake deadline is re-spawned once then failed when reconciliation runs",
    () =>
      Effect.gen(function* () {
        reset();
        const children = yield* Children;
        const plane = yield* ControlPlane;
        yield* claimRow("run-1", now);
        now = now + DEFAULTS.process.handshakeTimeoutMs + 1;

        const first = yield* children.reconcile("run-1");

        assert.strictEqual(first, "respawned");
        assert.strictEqual(registry.invocations.length, 1);
        assert.strictEqual(registry.invocations[0]?.storePath, identity("run-1").storePath);

        const second = yield* children.reconcile("run-1");

        assert.strictEqual(second, "failed");
        // Zero further spawns: the same claim is only ever re-spawned once.
        assert.strictEqual(registry.invocations.length, 1);
        const row = yield* plane.run("run-1").pipe(Effect.orDie);
        assert.ok(Option.isSome(row));
        assert.strictEqual(row.value.status, "failed");
        assert.strictEqual(row.value.diagnostic, HANDSHAKE_TIMEOUT);
        // The forked exit watcher may log `child.exited` beside the reap; the
        // reclaim, the one spawn and the named failure are the subject.
        assert.deepStrictEqual(
          codes().filter((code) => code !== "child.exited"),
          ["child.spawned", "child.respawned", "child.reaped", "child.handshake_timeout"],
        );
      }),
  );
});

CappedPerTestLayer("the idle cap", (it) => {
  it.effect("a configured idle window shorter than three beats reaps the child", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* seedRow("run-1", 0);
      yield* children.ensure(identity("run-1"));
      now = 6_001;

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "reaped");
      assert.strictEqual(yield* children.live("run-1"), false);
    }),
  );

  it.effect("the child is kept at exactly the idle cap", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* seedRow("run-1", 0);
      yield* children.ensure(identity("run-1"));
      now = 6_000;

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "kept");
      assert.strictEqual(yield* children.live("run-1"), true);
    }),
  );
});

PerTestLayer("the idle reap", (it) => {
  it.effect("a fresh heartbeat keeps the child", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* seedRow("run-1", now);
      yield* children.ensure(identity("run-1"));

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "kept");
      assert.strictEqual(yield* children.live("run-1"), true);
      assert.deepStrictEqual(
        codes().filter((code) => code === "child.reaped"),
        [],
      );
    }),
  );

  it.effect("the child is reaped and its row stays running when three beats are missed", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const plane = yield* ControlPlane;
      yield* seedRow("run-1", 0);
      const handle = yield* children.ensure(identity("run-1"));
      now = DEFAULTS.process.heartbeatMs * 3 + 1;

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "reaped");
      assert.strictEqual(yield* children.live("run-1"), false);
      // The reap killed the one child and awaited its exit.
      assert.strictEqual(yield* Deferred.isDone(handle.exited), true);
      const row = yield* plane.run("run-1").pipe(Effect.orDie);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.reapReason, "idle");
      assert.strictEqual(row.value.lastSeenAt, 0);
      const reaped = log.lines.filter((line) => line.code === "child.reaped");
      assert.strictEqual(reaped.length, 1);
      assert.deepStrictEqual(reaped[0]?.fields, { runId: "run-1", reason: "idle" });
    }),
  );

  it.effect("the child is kept when two beats are missed", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* seedRow("run-1", 0);
      yield* children.ensure(identity("run-1"));
      now = DEFAULTS.process.heartbeatMs * 2;

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "kept");
      assert.strictEqual(yield* children.live("run-1"), true);
      assert.strictEqual(registry.handles.has("run-1"), true);
      assert.deepStrictEqual(
        codes().filter((code) => code === "child.reaped"),
        [],
      );
    }),
  );

  it.effect("a parked run is never a reap candidate", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const plane = yield* ControlPlane;
      yield* seedRow("run-1", 0, "parked");
      // A stale process must still not make parking look idle: parking exits the child.
      yield* children.ensure(identity("run-1"));
      now = DEFAULTS.process.heartbeatMs * 3 + 1;

      const verdict = yield* children.evaluateIdle("run-1");

      assert.strictEqual(verdict, "kept");
      assert.strictEqual(registry.handles.has("run-1"), true);
      const row = yield* plane.run("run-1").pipe(Effect.orDie);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "parked");
      assert.strictEqual(row.value.reapReason, undefined);
      assert.strictEqual(row.value.updatedAt, 0);
      assert.deepStrictEqual(
        codes().filter((code) => code === "child.reaped"),
        [],
      );
    }),
  );

  it.effect("an idle-reaped run stays running and a later ensure re-derives from the store", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const plane = yield* ControlPlane;
      yield* seedRow("run-1", 0, "running", "idle");

      yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 1);
      assert.strictEqual(registry.invocations[0]?.storePath, identity("run-1").storePath);
      const row = yield* plane.run("run-1").pipe(Effect.orDie);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.reapReason, "idle");
    }),
  );
});
