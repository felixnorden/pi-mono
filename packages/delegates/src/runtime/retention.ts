import { Array as EffectArray, Context, Duration, Effect, Layer, Queue, Result } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { LOCK_SUFFIX, lockWriterOf } from "../child/lock.ts";
import { ControlPlane } from "../control/plane.ts";
import { isTerminalLifecycle, type RunLifecycle } from "../control/schema.ts";
import { Children } from "./children.ts";
import { ClockService } from "./clock.ts";
import { LogSinkService, nullLogSink, type LogSink } from "./log.ts";
import { ControlOutbox } from "./outbox.ts";

/**
 * The one delete pass: a closed run's per-run store, its trace rows, its
 * run-to-store row and its lock file go together once the retention window has
 * closed since the terminal fact, and only when every guard holds. The run row
 * keeps its rollup, so the listing still answers for a run whose store is gone.
 *
 * One report per pass: the deletions as one line and each kept reason as one
 * line, however many rows the pass looked at.
 */

/** The suffix the store's name carries, so one derivation names the file and its lock. */
const STORE_SUFFIX = ".sqlite";

/** Why a closed run's store stays: the guard that held, in the order the guards run. */
export type RetentionKeep =
  | "not_terminal"
  | "no_store"
  | "window_open"
  | "in_spawn_table"
  | "settle_undelivered"
  | "control_undelivered"
  | "path_mismatch"
  | "lock_held"
  | "lock_unreadable"
  | "remove_failed";

/** What the lock file beside a store says about its writer. */
export type RetentionLock = "absent" | "dead" | "live" | "foreign";

/** One run's eligibility inputs: the row, the recorded store, and the facts around it. */
export interface RetentionCandidate {
  readonly runId: string;
  readonly status: RunLifecycle;
  /** When the run reached its terminal state; a row without one has no window to measure. */
  readonly terminalAt: number | undefined;
  readonly now: number;
  readonly windowMs: number;
  /** The store path the run-to-store row recorded, or nothing when the plane holds no row. */
  readonly recordedStorePath: string | undefined;
  /** The path the run's identity derives: its id under the run-store directory. */
  readonly derivedStorePath: string;
  readonly inSpawnTable: boolean;
  readonly settleUndelivered: boolean;
  readonly controlUndelivered: boolean;
}

/** The four paths one prune removes together. */
export interface RetentionTarget {
  readonly runId: string;
  readonly storePath: string;
  readonly lockPath: string;
}

/** One run the pass kept, and the guard that held. */
export interface RetentionKept {
  readonly runId: string;
  readonly reason: RetentionKeep;
}

/** What one pass found and did: the runs it pruned and the runs it kept, once each. */
export interface RetentionReport {
  readonly pruned: readonly string[];
  readonly kept: readonly RetentionKept[];
}

/**
 * Whether a closed run's store may go: the ordered guards, in one pure function.
 * The first guard that holds names the reason, so the report says one thing per
 * run. The lock file's writer is checked by the pass, because it is the file
 * system's answer rather than the row's.
 */
export const eligibilityOf = (
  candidate: RetentionCandidate,
): Result.Result<RetentionTarget, RetentionKeep> => {
  if (!isTerminalLifecycle(candidate.status)) return Result.fail("not_terminal");
  if (candidate.recordedStorePath === undefined) return Result.fail("no_store");
  if (candidate.terminalAt === undefined) return Result.fail("window_open");
  if (candidate.now - candidate.terminalAt < candidate.windowMs) return Result.fail("window_open");
  if (candidate.inSpawnTable) return Result.fail("in_spawn_table");
  if (candidate.settleUndelivered) return Result.fail("settle_undelivered");
  if (candidate.controlUndelivered) return Result.fail("control_undelivered");
  // A damaged record names another run's store: the derived path is the only path it may delete.
  if (candidate.recordedStorePath !== candidate.derivedStorePath)
    return Result.fail("path_mismatch");
  return Result.succeed({
    runId: candidate.runId,
    storePath: candidate.derivedStorePath,
    lockPath: `${candidate.derivedStorePath}${LOCK_SUFFIX}`,
  });
};

/** The debounce a burst of terminal facts shares: one pass, not one per run. */
export const RETENTION_DEBOUNCE_MS = 1_000;

/** Where the pass reads and writes, and how long a store stays. */
export interface RetentionOptions {
  /** The directory every per-run store and its lock file live in. */
  readonly runStoreDir: string;
  /** How long a closed run's store stays after its terminal fact. */
  readonly windowMs: number;
  readonly log?: LogSink;
}

/** One terminal fact the supervisor folded: it schedules the next pass, never runs one. */
export class RetentionSignal extends Context.Service<
  RetentionSignal,
  {
    /** One closed run: it joins this window's burst. */
    readonly note: Effect.Effect<void>;
    /**
     * The next burst: the first fact of it, then the quiet window of
     * `debounceMs` on the Clock, so the facts that arrived inside the window
     * are this pass's rather than the next one's.
     */
    readonly burst: (debounceMs: number) => Effect.Effect<void>;
  }
>()("@ftrdotdev/pi-delegates/runtime/retention/RetentionSignal") {
  static readonly layer: Layer.Layer<RetentionSignal> = Layer.effect(
    RetentionSignal,
    Effect.gen(function* () {
      // One token per burst is enough: a fact that arrives while a pass is
      // pending only has to keep it pending.
      const facts = yield* Queue.sliding<void>(1);
      return RetentionSignal.of({
        note: Queue.offer(facts, undefined).pipe(Effect.asVoid),
        burst: Effect.fnUntraced(function* (debounceMs: number) {
          yield* Queue.take(facts);
          yield* Effect.sleep(Duration.millis(debounceMs));
          yield* Queue.clear(facts);
        }),
      });
    }),
  );

  /** A signal a test records rather than waits on: the reaction is the subject. */
  static layerTest(handler: RetentionSignal["Service"]): Layer.Layer<RetentionSignal> {
    return Layer.succeed(RetentionSignal, handler);
  }
}

export class Retention extends Context.Service<
  Retention,
  {
    /** One delete pass over every run the plane holds, and one report. */
    readonly prune: Effect.Effect<RetentionReport>;
  }
>()("@ftrdotdev/pi-delegates/runtime/retention") {
  static layer(
    options: RetentionOptions,
  ): Layer.Layer<
    Retention,
    never,
    | ControlPlane
    | Children
    | ControlOutbox
    | ClockService
    | LogSinkService
    | FileSystem.FileSystem
    | Path.Path
  > {
    return Layer.effect(
      Retention,
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const children = yield* Children;
        const outbox = yield* ControlOutbox;
        const now = yield* ClockService;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const log = options.log ?? nullLogSink;

        /** The lock file's writer, or `absent` when there is no file to read. */
        const lockAt = (lockPath: string): Effect.Effect<RetentionLock> =>
          fs.readFileString(lockPath).pipe(
            Effect.map((text): RetentionLock => lockWriterOf(text)),
            Effect.orElseSucceed((): RetentionLock => "absent"),
          );

        /** One line per reason per pass: a pass over many rows is still one report. */
        const report = (pruned: readonly string[], kept: readonly RetentionKept[]): void => {
          if (pruned.length > 0) {
            log.write("info", "retention.pruned", {
              count: pruned.length,
              runIds: EffectArray.join(pruned, ","),
            });
          }
          const byReason = new Map<RetentionKeep, string[]>();
          for (const entry of kept) {
            const group = byReason.get(entry.reason);
            if (group === undefined) byReason.set(entry.reason, [entry.runId]);
            else group.push(entry.runId);
          }
          for (const [reason, runIds] of byReason) {
            const fields = { count: runIds.length, runIds: EffectArray.join(runIds, ",") };
            // A mismatch is the one reason a person has to act on: the record is wrong.
            if (reason === "path_mismatch") log.write("warn", "retention.path_mismatch", fields);
            else log.write("info", "retention.kept", { ...fields, reason });
          }
        };

        const prune = Effect.fn("Retention.prune")(function* () {
          const at = now();
          const rows = yield* plane.allRuns().pipe(Effect.orDie);
          const stores = yield* plane.allStores().pipe(Effect.orDie);
          const storePathOf = new Map(
            EffectArray.map(stores, (row) => [row.runId, row.storePath] as const),
          );
          const held = yield* children.list;
          const inTable = new Set(EffectArray.map(held, (identity) => identity.runId));
          const settles = yield* plane.undeliveredSettles().pipe(Effect.orDie);
          const settleOwed = new Set(EffectArray.map(settles, (row) => row.settledRunId));
          const controls = yield* outbox.pending;
          const controlOwed = new Set(EffectArray.map(controls, (row) => row.runId));

          const pruned: string[] = [];
          const kept: RetentionKept[] = [];
          for (const row of rows) {
            const decision = eligibilityOf({
              runId: row.runId,
              status: row.status,
              terminalAt: row.terminalAt,
              now: at,
              windowMs: options.windowMs,
              recordedStorePath: storePathOf.get(row.runId),
              derivedStorePath: path.join(options.runStoreDir, `${row.runId}${STORE_SUFFIX}`),
              inSpawnTable: inTable.has(row.runId),
              settleUndelivered: settleOwed.has(row.runId),
              controlUndelivered: controlOwed.has(row.runId),
            });
            if (Result.isFailure(decision)) {
              kept.push({ runId: row.runId, reason: decision.failure });
              continue;
            }
            const target = decision.success;
            const lock = yield* lockAt(target.lockPath);
            if (lock === "live" || lock === "foreign") {
              kept.push({
                runId: row.runId,
                reason: lock === "live" ? "lock_held" : "lock_unreadable",
              });
              continue;
            }
            // The four go together, and only now that no writer holds the lock.
            yield* fs.remove(target.storePath).pipe(Effect.orElseSucceed(() => undefined));
            const stillThere = yield* fs
              .exists(target.storePath)
              .pipe(Effect.orElseSucceed(() => true));
            // A file system that refused the delete keeps the row: purging the record
            // first would leave a file nothing names and nothing ever retries.
            if (stillThere) {
              kept.push({ runId: target.runId, reason: "remove_failed" });
              continue;
            }
            yield* plane.purgeRun(target.runId).pipe(Effect.orDie);
            yield* fs.remove(target.lockPath).pipe(Effect.orElseSucceed(() => undefined));
            pruned.push(target.runId);
          }

          report(pruned, kept);
          return { pruned, kept } satisfies RetentionReport;
        });

        return Retention.of({ prune: prune() });
      }),
    );
  }

  /** A pass over a handed-back report, for a caller that owns no plane and no store. */
  static layerTest(handler: Retention["Service"]): Layer.Layer<Retention> {
    return Layer.succeed(Retention, handler);
  }
}
