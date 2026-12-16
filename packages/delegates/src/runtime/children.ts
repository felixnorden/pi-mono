import {
  Array as Arr,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
  String as Str,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ChildProcessSpawner } from "effect/process";
import type { SpawnIdentity } from "../transport/contract.ts";
import { ControlPlane } from "../control/plane.ts";
import type { RunRow } from "../control/schema.ts";
import type { PolicyEnvMode } from "../domain/policy.ts";
import { isUnresponsive } from "../domain/orchestration/liveness.ts";
import { LOCK_SUFFIX, lockRecordOf, type LockRecord } from "../child/lock.ts";
import { pidIsAlive } from "../transport/endpoint.ts";
import { ClockService, TimersService, type Timers } from "./clock.ts";
import { LogSinkService, nullLogSink, type LogSink } from "./log.ts";
import { Spawner, type SpawnedChild } from "./spawner.ts";

/**
 * The supervisor's spawn table: which run owns which live process. One row per
 * run, one process per row, and a reap that kills before it forgets. The table
 * is the only place a run id maps to a handle; no read ever goes through it.
 *
 * After a restart the table is empty and a run row is no evidence of a live
 * child: the socket path and the token both changed. The sweep therefore reads
 * the lock files the children wrote, reclaims a dead writer's lock and kills a
 * live pid the table does not hold. Nothing is adopted.
 */

/** The spawn failed; the router marks the claim row failed with diagnostic spawn_failed. */
export class ChildSpawnFailed extends Schema.TaggedError<
  ChildSpawnFailed,
  { readonly runId: string; readonly cause: Schema.Defect }
>()("ChildSpawnFailed", { runId: Schema.String, cause: Schema.Defect() }) {}

/** One live child. */
export interface ChildRecord {
  readonly identity: SpawnIdentity;
  readonly handle: SpawnedChild;
}

/**
 * The table without one run's row, but only when that row still holds the handle the
 * caller named. A reap's waits give a resume time to start the run's next child, and
 * that child's row must survive the reap of the one before it.
 */
export const forgetRecord = (
  rows: Map<string, ChildRecord>,
  runId: string,
  handle: SpawnedChild,
): Map<string, ChildRecord> => {
  const current = rows.get(runId);
  if (current?.handle !== handle) return rows;
  const next = new Map(rows);
  next.delete(runId);
  return next;
};

/** Why a process stopped: the run parked, settled, was stopped, went idle, or the supervisor closed. */
export type ReapReason = "park" | "stop" | "close" | "idle" | "settle";

/** What one orphan sweep found and did. */
export interface OrphanSweep {
  /** Locks whose writer was gone: one `lock.reclaimed` line each. */
  readonly reclaimed: number;
  /** Live pids the spawn table did not hold: one kill and one `orphan.reaped` line each. */
  readonly killed: number;
}

/** What one stale-claim pass found and did. */
export type ClaimReconcile = "respawned" | "failed" | "unchanged";

/** What one idle check found and did. */
export type IdleEvaluation = "reaped" | "kept";

/** The failure a claim that never said a word is named with. */
export const HANDSHAKE_TIMEOUT = "handshake_timeout";

/** The failure a claim is named with when its child exits before it handshook. */
export const CHILD_EXITED = "child_exited";

/** How long a reaped child's exit is waited for after the `SIGKILL` escalation. */
const REAP_EXIT_MS = 2_000;

/** How long an orphan gets after `SIGTERM` before the sweep escalates to `SIGKILL`. */
export const ORPHAN_GRACE_MS = 500;

/** The host's process table: one liveness test, and the two signals a sweep sends. */
export interface ChildProcesses {
  readonly alive: (pid: number) => boolean;
  readonly kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}

/** The production process table: the host's own pids. */
export const hostProcesses: ChildProcesses = {
  alive: pidIsAlive,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // A pid that vanished between the liveness test and the signal needs none.
    }
  },
};

/** What a test reads out of the table after the router acted. */
export interface ChildrenRecorder {
  readonly ensured: string[];
  readonly reaped: string[];
  /** The same reaps with the reason the caller gave, so a test names which path it took. */
  readonly reapReasons: { readonly runId: string; readonly reason: ReapReason }[];
  readonly reconciled: string[];
  /** One identity per process actually started, so a resume proves the path it used. */
  readonly spawned: SpawnIdentity[];
  /** The env mode each ensure asked for, so a router test proves the recorded mode reaches spawn. */
  readonly policyEnvs: (PolicyEnvMode | undefined)[];
}

export const childrenRecorder = (): ChildrenRecorder => ({
  ensured: [],
  reaped: [],
  reapReasons: [],
  reconciled: [],
  spawned: [],
  policyEnvs: [],
});

/** The launcher module every child runs and the one supervisor socket. */
export interface ChildrenOptions {
  readonly entry: string;
  readonly socketPath: string;
  readonly agentDir: string;
  /** The session a resumed child reports. */
  readonly sessionId: string;
  /** The directory a resumed child runs in. */
  readonly cwd: string;
  /** Where the run stores and their lock files live: the sweep's registry. */
  readonly runStoreDir: string;
  /** A claim with no folded state past this age is stale: one re-spawn, then a failure. */
  readonly handshakeTimeoutMs: number;
  /** How long the spawn call may take before the claim is refused as a spawn failure. */
  readonly spawnTimeoutMs: number;
  /** How often a live child publishes a heartbeat, and three missed beats mark it unresponsive. */
  readonly heartbeatMs: number;
  /** The idle cap on the missed-beat window; shorter than three beats is the real bound. */
  readonly idleMs: number;
  /** The host's process table, replaced so a sweep test signals no real process. */
  readonly processes?: ChildProcesses;
  readonly log?: LogSink;
}

/** One host timer, for a wait the host drives: the orphan kill's grace. */
const afterMs = (timers: Timers, ms: number): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const handle = timers.setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => timers.clearTimeout(handle));
  });

export class Children extends Context.Service<
  Children,
  {
    /** A live child, or a fresh one when the table has none for this run. */
    readonly ensure: (
      identity: SpawnIdentity,
      envMode?: PolicyEnvMode,
    ) => Effect.Effect<SpawnedChild, ChildSpawnFailed>;
    /** A live process for the run, without starting one. */
    readonly live: (runId: string) => Effect.Effect<boolean>;
    /** Kill and forget one run's process, naming why it stopped. */
    readonly reap: (runId: string, reason: ReapReason) => Effect.Effect<void>;
    readonly list: Effect.Effect<readonly SpawnIdentity[]>;
    /** Reclaim a dead writer's lock and kill every live pid the table does not hold. */
    readonly sweepOrphans: Effect.Effect<OrphanSweep>;
    /** One stale-claim pass: re-spawn once, then name the failure on the second look. */
    readonly reconcile: (runId: string, envMode?: PolicyEnvMode) => Effect.Effect<ClaimReconcile>;
    /** Reap a running child past three missed beats; a parked row is never a candidate. */
    readonly evaluateIdle: (runId: string) => Effect.Effect<IdleEvaluation>;
    /** Every claim this supervisor failed because its child exited before handshake. */
    readonly exitedBeforeBoot: Stream.Stream<RunRow>;
  }
>()("@ftrdotdev/pi-delegates/runtime/children") {}

/** A recording table for a router test; it starts no process. */
export const ChildrenTestLayer = (
  recorder: ChildrenRecorder = childrenRecorder(),
  /** Overrides the idle guard's answer, so a watcher test can record its calls. */
  evaluateIdle: (runId: string) => IdleEvaluation = () => "kept",
  /** The pre-boot failure facts a test injects for the session server's reactions. */
  exitedBeforeBoot: Stream.Stream<RunRow> = Stream.empty,
): Layer.Layer<Children> =>
  Layer.effect(
    Children,
    Effect.gen(function* () {
      // The identity travels with the handle, so `list` answers the table the
      // double holds instead of an empty one a retention test cannot populate.
      const table = yield* Ref.make(new Map<string, ChildRecord>());
      const fake = (rows: number): Effect.Effect<SpawnedChild> =>
        Effect.gen(function* () {
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          return {
            pid: 1_000 + rows,
            command: "node",
            exited,
            kill: Effect.void,
            isRunning: Effect.succeed(true),
          } satisfies SpawnedChild;
        });
      return Children.of({
        ensure: Effect.fn("Children.ensureTest")(function* (
          identity: SpawnIdentity,
          envMode?: PolicyEnvMode,
        ) {
          recorder.ensured.push(identity.runId);
          recorder.policyEnvs.push(envMode);
          const current = yield* Ref.get(table);
          const existing = current.get(identity.runId);
          if (existing !== undefined) return existing.handle;
          recorder.spawned.push(identity);
          const handle = yield* fake(current.size);
          yield* Ref.update(table, (rows) =>
            new Map(rows).set(identity.runId, { identity, handle }),
          );
          return handle;
        }),
        live: Effect.fn("Children.liveTest")(function* (runId: string) {
          const rows = yield* Ref.get(table);
          return rows.has(runId);
        }),
        reap: Effect.fn("Children.reapTest")(function* (runId: string, reason: ReapReason) {
          recorder.reaped.push(runId);
          recorder.reapReasons.push({ runId, reason });
          yield* Ref.update(table, (rows) => {
            const next = new Map(rows);
            next.delete(runId);
            return next;
          });
        }),
        list: table.pipe(
          Ref.get,
          Effect.map((rows) => Arr.map([...rows.values()], (row) => row.identity)),
        ),
        sweepOrphans: Effect.succeed({ reclaimed: 0, killed: 0 } satisfies OrphanSweep),
        reconcile: Effect.fn("Children.reconcileTest")(function* (runId: string) {
          yield* Effect.sync(() => {
            recorder.reconciled.push(runId);
          });
          return "unchanged" as const;
        }),
        evaluateIdle: Effect.fn("Children.evaluateIdleTest")((runId: string) =>
          Effect.sync(() => evaluateIdle(runId)),
        ),
        exitedBeforeBoot,
      });
    }),
  );
/** The production table; its scope owns every forked exit watcher. */
export const ChildrenLayer = (
  options: ChildrenOptions,
): Layer.Layer<
  Children,
  never,
  | Spawner
  | ControlPlane
  | ClockService
  | TimersService
  | LogSinkService
  | FileSystem.FileSystem
  | Path.Path
> =>
  Layer.effect(
    Children,
    Effect.gen(function* () {
      const spawner = yield* Spawner;
      const plane = yield* ControlPlane;
      const { now } = yield* ClockService;
      const timers = yield* TimersService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = options.processes ?? hostProcesses;
      const log = options.log ?? nullLogSink;
      const scope = yield* Scope.make("sequential");
      const table = yield* Ref.make(new Map<string, ChildRecord>());
      /** The claims this process already re-spawned: the second look is the failure. */
      const respawned = yield* Ref.make(new Set<string>());
      /** The spawns in flight, keyed by run: a second caller awaits the first's answer. */
      const inflight = yield* Ref.make(
        new Map<string, Deferred.Deferred<SpawnedChild, ChildSpawnFailed>>(),
      );
      const bootFailures = yield* PubSub.unbounded<RunRow>();

      /** The text a lock file holds, or nothing when the file is gone. */
      const lockText = (lockPath: string): Effect.Effect<string | undefined> =>
        fs.readFileString(lockPath).pipe(Effect.orElseSucceed(() => undefined));

      /** A dead writer's lock is removed and logged once; a live writer's is left alone. */
      const reclaimLock = (lockPath: string, record: LockRecord): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (processes.alive(record.pid)) return false;
          yield* fs.remove(lockPath).pipe(Effect.ignore);
          log.write("warn", "lock.reclaimed", { path: lockPath, pid: record.pid });
          return true;
        });

      /** The same reclaim by path, for a spawn that would otherwise be refused. */
      const reclaimStaleLock = (lockPath: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const text = yield* lockText(lockPath);
          const record = text === undefined ? undefined : lockRecordOf(text);
          if (record === undefined) return false;
          return yield* reclaimLock(lockPath, record);
        });

      /**
       * A child that exits before it folds any state cannot handshake. The claim
       * is failed at once so the view is not left waiting as `queued`; a child
       * that did publish is left to the running row and its own resume path.
       */
      const failUnbooted = (identity: SpawnIdentity, exitCode: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          const row = yield* plane.run(identity.runId);
          if (Option.isNone(row)) return;
          if (row.value.status !== "claimed" || row.value.feedCursor > 0) return;
          if (row.value.generation !== undefined && row.value.generation !== identity.token) {
            return;
          }
          const at = now();
          const failed: RunRow = {
            ...row.value,
            status: "failed",
            diagnostic: CHILD_EXITED,
            updatedAt: at,
            terminalAt: at,
          };
          yield* plane.upsertRun(failed);
          log.write("warn", "child.exited_before_boot", {
            runId: identity.runId,
            exitCode,
          });
          yield* PubSub.publish(bootFailures, failed);
        }).pipe(Effect.orDie);

      /** `SIGTERM`, one grace, then `SIGKILL`: the wait is the host's, not the test clock's. */
      const terminate = (pid: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          // A pid that names this process or init is never a child: a reused or a
          // hand-planted record would otherwise take the supervisor down with it.
          if (pid === process.pid || pid <= 1) return;
          const gone = Effect.sync(() => !processes.alive(pid));
          if (yield* gone) return;
          processes.kill(pid, "SIGTERM");
          if (yield* gone) return;
          yield* afterMs(timers, ORPHAN_GRACE_MS);
          if (yield* gone) return;
          processes.kill(pid, "SIGKILL");
          yield* afterMs(timers, ORPHAN_GRACE_MS);
        });

      /** One process for one run, from the spawn call to the row the table holds. */
      const spawnOnce = Effect.fnUntraced(function* (
        identity: SpawnIdentity,
        envMode?: PolicyEnvMode,
      ): Effect.fn.Return<SpawnedChild, ChildSpawnFailed> {
        // Before every attempt, not only at start: a dead writer's lock would
        // refuse the child's own exclusive create.
        yield* reclaimStaleLock(identity.lockPath);
        const spawned = yield* spawner
          .spawn(
            {
              entry: options.entry,
              socketPath: options.socketPath,
              token: identity.token,
              runId: identity.runId,
              sessionId: identity.sessionId,
              cwd: identity.cwd,
              agentDir: options.agentDir,
              storePath: identity.storePath,
              lockPath: identity.lockPath,
            },
            envMode,
          )
          .pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.mapError((cause) => ChildSpawnFailed.make({ runId: identity.runId, cause })),
            // The spawn call hands back a handle, not a ready child: a host that
            // cannot start one in the budget fails the claim instead of hanging it.
            Effect.timeoutOption(Duration.millis(options.spawnTimeoutMs)),
          );
        if (Option.isNone(spawned)) {
          // The clock cut the call, not the process: a child that did start wrote its
          // lock, and nothing else holds a handle to it. Kill it before forgetting it.
          const text = yield* lockText(identity.lockPath);
          const record = text === undefined ? undefined : lockRecordOf(text);
          if (record !== undefined && processes.alive(record.pid)) {
            yield* terminate(record.pid);
          }
          return yield* ChildSpawnFailed.make({
            runId: identity.runId,
            cause: new Error(`the spawn did not return within ${options.spawnTimeoutMs} ms`),
          });
        }
        const handle = spawned.value;
        // An interrupt from here on would leave a live child that nothing holds: kill
        // it, so the lock it wrote is stale and the next attempt reclaims it.
        return yield* Effect.onInterrupt(
          Effect.gen(function* () {
            yield* Ref.update(table, (rows) =>
              new Map(rows).set(identity.runId, { identity, handle }),
            );
            // The row leaves with the process, so the common case costs no check. A
            // watcher an interrupt never started costs one stale row, which the
            // liveness check in `ensure` replaces and `live` never trusts.
            yield* Deferred.await(handle.exited).pipe(
              Effect.flatMap((code) =>
                Effect.gen(function* () {
                  const forgotten = yield* Ref.modify(table, (rows) => {
                    const next = forgetRecord(rows, identity.runId, handle);
                    return [next !== rows, next] as const;
                  });
                  // A row a resume already replaced is that child's, not this one's.
                  if (!forgotten) return;
                  log.write("info", "child.exited", {
                    runId: identity.runId,
                    exitCode: Number(code),
                  });
                  yield* failUnbooted(identity, Number(code));
                }),
              ),
              Effect.ignore,
              Effect.forkIn(scope),
            );
            log.write("info", "child.spawned", {
              runId: identity.runId,
              pid: handle.pid,
              command: handle.command,
            });
            return handle;
          }),
          () => terminate(handle.pid),
        );
      });

      /**
       * One process per run, even when two callers ask at once: the first caller
       * spawns and the others await its answer. The entry leaves with the answer,
       * so a later ensure after an exit starts the run's next child.
       */
      const ensure = Effect.fn("Children.ensure")(function* (
        identity: SpawnIdentity,
        envMode?: PolicyEnvMode,
      ) {
        while (true) {
          // A row is a child only while its process runs. A row whose process ended
          // — its watcher was missed, or the handle was killed — is not a child, so
          // the spawn below replaces it rather than answering with a dead handle.
          const existing = (yield* Ref.get(table)).get(identity.runId);
          if (existing !== undefined && (yield* existing.handle.isRunning)) {
            return existing.handle;
          }
          const mine = yield* Deferred.make<SpawnedChild, ChildSpawnFailed>();
          const claimed = yield* Ref.modify(inflight, (rows) =>
            rows.has(identity.runId)
              ? ([false, rows] as const)
              : ([true, new Map(rows).set(identity.runId, mine)] as const),
          );
          if (!claimed) {
            const waiting = (yield* Ref.get(inflight)).get(identity.runId);
            // The owner finished and cleared the entry between the two reads: look again.
            if (waiting === undefined) continue;
            return yield* Deferred.await(waiting);
          }
          // The slot is freed and the waiters answered on every exit, interruption
          // included: an interrupted spawn that left the entry behind would hang
          // every later ensure for this run for the supervisor's lifetime.
          return yield* spawnOnce(identity, envMode).pipe(
            Effect.onExit((exit) =>
              Deferred.done(mine, exit).pipe(
                Effect.ignore,
                Effect.andThen(
                  Ref.update(inflight, (rows) => {
                    const next = new Map(rows);
                    next.delete(identity.runId);
                    return next;
                  }),
                ),
              ),
            ),
          );
        }
      });

      const live = (runId: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const current = yield* Ref.get(table);
          const record = current.get(runId);
          if (record === undefined) return false;
          return yield* record.handle.isRunning;
        });

      const reap = Effect.fn("Children.reap")(function* (runId: string, reason: ReapReason) {
        const current = yield* Ref.get(table);
        const record = current.get(runId);
        if (record === undefined) return;
        // The row goes before the kill, so the exit watcher cannot report a death this
        // reap caused: a process the supervisor kills writes `child.reaped` alone.
        yield* Ref.update(table, (rows) => forgetRecord(rows, runId, record.handle));
        // Killing the child closes the connection whose handler runs this reap, and
        // that teardown interrupted the tail: the line never landed and the child
        // could be signalled twice. Making the tail uninterruptible delays a shutdown
        // by at most its own bound: two seconds for the handle's kill, two grace
        // waits of 500 ms in `terminate`, and two seconds for the exit.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            // The handle's own kill waits for the exit, so a stopped or wedged child
            // would strand it. Bound it, then escalate by pid: one stuck child must
            // not stall the watch that found it.
            yield* record.handle.kill.pipe(
              Effect.timeoutOption(Duration.millis(REAP_EXIT_MS)),
              Effect.ignoreCause,
            );
            yield* terminate(record.handle.pid);
            yield* Deferred.await(record.handle.exited).pipe(
              Effect.timeoutOption(Duration.millis(REAP_EXIT_MS)),
              Effect.ignore,
            );
            log.write("info", "child.reaped", { runId, reason });
          }),
        );
      });

      // The same liveness rule `ensure` uses: a row whose process ended is not a
      // child, and a caller that plans around this list must not see one.
      const list: Effect.Effect<readonly SpawnIdentity[]> = Effect.gen(function* () {
        const rows = [...(yield* Ref.get(table)).values()];
        const held = yield* Effect.filter(rows, (row) => row.handle.isRunning);
        return Arr.map(held, (row) => row.identity);
      });

      const sweep = Effect.fn("Children.sweepOrphans")(function* () {
        const names = yield* fs
          .readDirectory(options.runStoreDir)
          .pipe(Effect.orElseSucceed(() => []));
        const held = yield* Ref.get(table);
        const heldPids = new Set(Arr.map([...held.values()], (row) => row.handle.pid));
        let reclaimed = 0;
        let killed = 0;
        for (const name of names) {
          if (!Str.endsWith(name, LOCK_SUFFIX)) continue;
          const lockPath = path.join(options.runStoreDir, name);
          const text = yield* lockText(lockPath);
          if (text === undefined) continue;
          const record = lockRecordOf(text);
          if (record === undefined) continue;
          if (!processes.alive(record.pid)) {
            reclaimed += (yield* reclaimLock(lockPath, record)) ? 1 : 0;
            continue;
          }
          // A live pid this table holds is a child this supervisor started; any
          // other live pid is an orphan that a restart left holding the store.
          if (heldPids.has(record.pid)) continue;
          // A lock must never name this process or init: a hand-planted or reused
          // pid would otherwise take the supervisor down with it.
          if (record.pid === process.pid || record.pid <= 1) continue;
          yield* terminate(record.pid);
          log.write("warn", "orphan.reaped", {
            path: lockPath,
            runId: record.runId,
            pid: record.pid,
          });
          killed += 1;
        }
        return { reclaimed, killed } satisfies OrphanSweep;
      });

      const reconcile = Effect.fn("Children.reconcile")(function* (
        runId: string,
        envMode?: PolicyEnvMode,
      ) {
        const row = yield* plane.run(runId).pipe(Effect.orDie);
        if (Option.isNone(row)) return "unchanged" as const;
        const claim = row.value;
        // Only a claim with nothing folded can be stale: any folded state is
        // the child speaking, and the handshake it owes is paid.
        if (claim.status !== "claimed" || claim.feedCursor > 0) return "unchanged" as const;
        if (now() < claim.createdAt + options.handshakeTimeoutMs) return "unchanged" as const;
        const already = yield* Ref.get(respawned);
        if (!already.has(runId)) {
          const store = yield* plane.store(runId).pipe(Effect.orDie);
          if (Option.isNone(store)) return "unchanged" as const;
          const identity: SpawnIdentity = {
            version: 1,
            runId,
            sessionId: claim.sessionId ?? options.sessionId,
            token: store.value.generation,
            cwd: options.cwd,
            storePath: store.value.storePath,
            lockPath: store.value.lockPath,
          };
          yield* Ref.update(respawned, (claims) => new Set(claims).add(runId));
          const started = yield* ensure(identity, envMode).pipe(Effect.result);
          if (Result.isFailure(started)) return "unchanged" as const;
          log.write("warn", "child.respawned", { runId });
          return "respawned" as const;
        }
        // The second look is the failure: the re-spawned child never reported.
        yield* reap(runId, "stop");
        const at = now();
        yield* plane
          .upsertRun({
            ...claim,
            status: "failed",
            diagnostic: HANDSHAKE_TIMEOUT,
            updatedAt: at,
            terminalAt: at,
          })
          .pipe(Effect.orDie);
        log.write("error", "child.handshake_timeout", { runId, detail: HANDSHAKE_TIMEOUT });
        return "failed" as const;
      });

      const evaluateIdle = Effect.fn("Children.evaluateIdle")(function* (runId: string) {
        const row = yield* plane.run(runId).pipe(Effect.orDie);
        if (Option.isNone(row)) return "kept" as const;
        // Parking already exited the child, and a terminal row has nothing to reap.
        if (row.value.status !== "running") return "kept" as const;
        const current = yield* Ref.get(table);
        if (!current.has(runId)) return "kept" as const;
        if (!isUnresponsive(row.value.lastSeenAt, now(), options.heartbeatMs, options.idleMs)) {
          return "kept" as const;
        }
        yield* reap(runId, "idle");
        // The row stays running: a later ensure or action resumes from its store.
        yield* plane
          .upsertRun({
            ...row.value,
            status: "running",
            reapReason: "idle",
            updatedAt: now(),
          })
          .pipe(Effect.orDie);
        return "reaped" as const;
      });

      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void).pipe(Effect.ignore));
      return {
        ensure,
        live,
        reap,
        list,
        sweepOrphans: sweep(),
        reconcile,
        evaluateIdle,
        exitedBeforeBoot: Stream.fromPubSub(bootFailures),
      };
    }),
  );
