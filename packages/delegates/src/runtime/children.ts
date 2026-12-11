import {
  Array as EffectArray,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Ref,
  Schema,
  Scope,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { SpawnIdentity } from "../transport/contract.ts";
import { LogSinkService, nullLogSink, type LogSink } from "./log.ts";
import { Spawner, type SpawnedChild } from "./spawner.ts";

/**
 * The supervisor's spawn table: which run owns which live process. One row per
 * run, one process per row, and a reap that kills before it forgets. The table
 * is the only place a run id maps to a handle; no read ever goes through it.
 */

/** The spawn failed; the claim row stays and the reconcile pass names it later. */
export class ChildSpawnFailed extends Schema.TaggedError<
  ChildSpawnFailed,
  { readonly runId: string; readonly cause: Schema.Defect }
>()("ChildSpawnFailed", { runId: Schema.String, cause: Schema.Defect() }) {}

/** One live child. */
export interface ChildRecord {
  readonly identity: SpawnIdentity;
  readonly handle: SpawnedChild;
}

/** Why a process stopped: the run parked, the run was stopped, or the supervisor closed. */
export type ReapReason = "park" | "stop" | "close";

/** What a test reads out of the table after the router acted. */
export interface ChildrenRecorder {
  readonly ensured: string[];
  readonly reaped: string[];
}

export const childrenRecorder = (): ChildrenRecorder => ({ ensured: [], reaped: [] });

/** The launcher module every child runs and the one supervisor socket. */
export interface ChildrenOptions {
  readonly entry: string;
  readonly socketPath: string;
  readonly agentDir: string;
  readonly log?: LogSink;
}

export class Children extends Context.Service<
  Children,
  {
    /** A live child, or a fresh one when the table has none for this run. */
    readonly ensure: (identity: SpawnIdentity) => Effect.Effect<SpawnedChild, ChildSpawnFailed>;
    /** A live process for the run, without starting one. */
    readonly live: (runId: string) => Effect.Effect<boolean>;
    /** Kill and forget one run's process, naming why it stopped. */
    readonly reap: (runId: string, reason: ReapReason) => Effect.Effect<void>;
    readonly list: Effect.Effect<readonly SpawnIdentity[]>;
  }
>()("@ftrdotdev/pi-delegates/runtime/children") {
  /** The production table; its scope owns every forked exit watcher. */
  static layer(options: ChildrenOptions): Layer.Layer<Children, never, Spawner | LogSinkService> {
    return Layer.effect(
      Children,
      Effect.gen(function* () {
        const spawner = yield* Spawner;
        const log = options.log ?? nullLogSink;
        const scope = yield* Scope.make("sequential");
        const table = yield* Ref.make(new Map<string, ChildRecord>());

        const ensure = Effect.fn("Children.ensure")(function* (identity: SpawnIdentity) {
          const current = yield* Ref.get(table);
          const existing = current.get(identity.runId);
          if (existing !== undefined) return existing.handle;
          const handle = yield* spawner
            .spawn({
              entry: options.entry,
              socketPath: options.socketPath,
              token: identity.token,
              runId: identity.runId,
              sessionId: identity.sessionId,
              cwd: identity.cwd,
              agentDir: options.agentDir,
              storePath: identity.storePath,
              lockPath: identity.lockPath,
            })
            .pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.mapError((cause) => ChildSpawnFailed.make({ runId: identity.runId, cause })),
            );
          yield* Ref.update(table, (rows) =>
            new Map(rows).set(identity.runId, { identity, handle }),
          );
          // The row leaves with the process: a later ensure starts the run's next child.
          yield* Deferred.await(handle.exited).pipe(
            Effect.flatMap((code) =>
              Ref.modify(table, (rows) => {
                const current = rows.get(identity.runId);
                if (current?.handle !== handle) return [undefined, rows];
                const next = new Map(rows);
                next.delete(identity.runId);
                return [code, next];
              }),
            ),
            Effect.flatMap((code) =>
              code === undefined
                ? Effect.void
                : Effect.sync(() => {
                    log.write("info", "child.exited", {
                      runId: identity.runId,
                      code: Number(code),
                    });
                  }),
            ),
            Effect.ignore,
            Effect.forkIn(scope),
          );
          log.write("info", "child.spawned", { runId: identity.runId, pid: handle.pid });
          return handle;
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
          yield* record.handle.kill;
          yield* Deferred.await(record.handle.exited);
          yield* Ref.update(table, (rows) => {
            const next = new Map(rows);
            next.delete(runId);
            return next;
          });
          log.write("info", "child.reaped", { runId, reason });
        });

        const list: Effect.Effect<readonly SpawnIdentity[]> = Effect.map(Ref.get(table), (rows) =>
          EffectArray.map([...rows.values()], (row) => row.identity),
        );

        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void).pipe(Effect.ignore));
        return { ensure, live, reap, list };
      }),
    );
  }

  /** A recording table for a router test; it starts no process. */
  static layerTest(recorder: ChildrenRecorder = childrenRecorder()): Layer.Layer<Children> {
    return Layer.effect(
      Children,
      Effect.gen(function* () {
        const table = yield* Ref.make(new Map<string, SpawnedChild>());
        const fake = (rows: number): Effect.Effect<SpawnedChild> =>
          Effect.gen(function* () {
            const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            return {
              pid: 1_000 + rows,
              exited,
              kill: Effect.void,
              isRunning: Effect.succeed(true),
            } satisfies SpawnedChild;
          });
        return Children.of({
          ensure: Effect.fn("Children.ensureTest")(function* (identity: SpawnIdentity) {
            recorder.ensured.push(identity.runId);
            const current = yield* Ref.get(table);
            const existing = current.get(identity.runId);
            if (existing !== undefined) return existing;
            const handle = yield* fake(current.size);
            yield* Ref.update(table, (rows) => new Map(rows).set(identity.runId, handle));
            return handle;
          }),
          live: Effect.fn("Children.liveTest")(function* (runId: string) {
            const rows = yield* Ref.get(table);
            return rows.has(runId);
          }),
          reap: Effect.fn("Children.reapTest")(function* (runId: string, _reason: ReapReason) {
            recorder.reaped.push(runId);
            yield* Ref.update(table, (rows) => {
              const next = new Map(rows);
              next.delete(runId);
              return next;
            });
          }),
          list: Effect.sync((): readonly SpawnIdentity[] => []),
        });
      }),
    );
  }
}
