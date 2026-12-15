/* oxlint-disable effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/try-catch-in-effect-gen, eslint/require-yield -- the exclusive create is a synchronous node:fs interface; its record and its errors are read and written synchronously, outside any Effect continuation */
/* oxlint-disable effecttsgo/node-builtin-import -- the exclusive create is the subject: fs.open with "wx" is the lock */
import { Context, Effect, Layer, Schema } from "effect";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { LogSinkService, type LogSink } from "../runtime/log.ts";

/** What a lock file records: the writer's pid, its generation and the run it guards. */
export interface LockRecord {
  readonly pid: number;
  readonly generation: string;
  readonly runId: string;
}

/** The suffix every lock file's name carries: one file per run store, in the same directory. */
export const LOCK_SUFFIX = ".lock";

/**
 * The record one lock file's text holds, or nothing when the text is not a
 * record. The supervisor's sweep reads the pid the child wrote, never a guess.
 */
export const lockRecordOf = (text: string): LockRecord | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { pid, generation, runId } = parsed as Partial<LockRecord>;
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      typeof generation !== "string" ||
      typeof runId !== "string"
    ) {
      return undefined;
    }
    return { pid, generation, runId };
  } catch {
    return undefined;
  }
};

/** What a lock file's text says about its writer: no record at all is a foreign file. */
export type LockWriter = "live" | "dead" | "foreign";

/**
 * The writer a lock file's text names, read-only: the retention pass deletes
 * nothing until it knows the pid is dead, and `reclaimIfDead` would remove the
 * file before the pass could decide to take the store with it.
 */
export const lockWriterOf = (text: string): LockWriter => {
  const record = lockRecordOf(text);
  if (record === undefined) return "foreign";
  return isAlive(record.pid) ? "live" : "dead";
};

/** A held lock: the descriptor stays open until `release`, which also unlinks the file. */
export interface LockHandle {
  readonly path: string;
  readonly record: LockRecord;
  readonly release: Effect.Effect<void>;
}

/** What one `reclaimIfDead` found and did. */
export type Reclaim = "reclaimed" | "live" | "absent" | "foreign";

/** The lock file exists and its pid is alive: a second writer is refused. */
export class LockHeld extends Schema.TaggedError<LockHeld, { readonly brand: unique symbol }>()(
  "LockHeld",
  { path: Schema.String, pid: Schema.Finite },
) {}

/** The lock could not be created for a reason other than a live holder. */
export class LockFailed extends Schema.TaggedError<LockFailed, { readonly brand: unique symbol }>()(
  "LockFailed",
  { path: Schema.String, cause: Schema.Defect() },
) {}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
};

const recordOf = (path: string): LockRecord | undefined => {
  try {
    return lockRecordOf(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const exists = (path: string): boolean => {
  try {
    readFileSync(path);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "ENOENT";
  }
};

const make = (log: LogSink) => {
  const acquire = Effect.fn("StoreLock.acquire")(function* (
    lockPath: string,
    record: LockRecord,
  ): Effect.fn.Return<LockHandle, LockHeld | LockFailed> {
    const existing = recordOf(lockPath);
    if (existing !== undefined && isAlive(existing.pid)) {
      log.write("warn", "lock.held", { path: lockPath, pid: existing.pid });
      return yield* LockHeld.make({ path: lockPath, pid: existing.pid });
    }
    if (existing !== undefined) {
      // A dead writer's file is reclaimed before the exclusive create, in one log line.
      try {
        unlinkSync(lockPath);
      } catch (cause) {
        return yield* LockFailed.make({ path: lockPath, cause });
      }
      log.write("warn", "lock.reclaimed", { path: lockPath, pid: existing.pid });
    } else if (exists(lockPath)) {
      // A file no record can be read from is still another writer's: never steal it.
      log.write("warn", "lock.held", { path: lockPath, pid: 0 });
      return yield* LockHeld.make({ path: lockPath, pid: 0 });
    }

    let descriptor: number;
    try {
      descriptor = openSync(lockPath, "wx", 0o600);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code === "EEXIST"
        ? yield* LockHeld.make({ path: lockPath, pid: 0 })
        : yield* LockFailed.make({ path: lockPath, cause });
    }
    try {
      writeFileSync(descriptor, JSON.stringify(record));
    } catch (cause) {
      closeSync(descriptor);
      try {
        unlinkSync(lockPath);
      } catch {
        // The failed write leaves no usable lock; nothing more to remove.
      }
      return yield* LockFailed.make({ path: lockPath, cause });
    }

    const release = Effect.sync(() => {
      try {
        closeSync(descriptor);
      } catch {
        // Already closed: release is idempotent.
      }
      const current = recordOf(lockPath);
      if (current?.pid === record.pid && current.generation === record.generation) {
        try {
          unlinkSync(lockPath);
        } catch {
          // A file the retention pass already removed needs no second removal.
        }
      }
    });

    return { path: lockPath, record, release };
  });

  const reclaimIfDead = Effect.fn("StoreLock.reclaimIfDead")(function* (
    lockPath: string,
  ): Effect.fn.Return<Reclaim> {
    const record = recordOf(lockPath);
    if (record === undefined) return exists(lockPath) ? ("foreign" as const) : ("absent" as const);
    if (isAlive(record.pid)) return "live" as const;
    try {
      unlinkSync(lockPath);
    } catch {
      return "foreign" as const;
    }
    log.write("warn", "lock.reclaimed", { path: lockPath, pid: record.pid });
    return "reclaimed" as const;
  });

  return { acquire, reclaimIfDead };
};

export class StoreLock extends Context.Service<
  StoreLock,
  {
    /** Create the lock exclusively before the store opens; refuse a live holder. */
    readonly acquire: (
      lockPath: string,
      record: LockRecord,
    ) => Effect.Effect<LockHandle, LockHeld | LockFailed>;
    /** Reclaim a dead writer's lock; leave a live one untouched. */
    readonly reclaimIfDead: (lockPath: string) => Effect.Effect<Reclaim>;
  }
>()("@ftrdotdev/pi-delegates/child/lock/StoreLock") {}
export const StoreLockLayer: Layer.Layer<StoreLock, never, LogSinkService> = Layer.effect(
  StoreLock,
  LogSinkService.pipe(Effect.map((log) => StoreLock.of(make(log)))),
);

export const StoreLockTestLayer = (handler: StoreLock["Service"]): Layer.Layer<StoreLock> =>
  Layer.succeed(StoreLock, handler);
