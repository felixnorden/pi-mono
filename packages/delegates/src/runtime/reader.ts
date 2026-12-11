/* oxlint-disable effecttsgo/async-function -- the read-only open is a promise-shaped SQLite interface (node:sqlite through chord), wrapped here and nowhere else */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { Models } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Context, Effect, Layer, Schema } from "effect";
import {
  controlPlaneOf,
  type ControlPlaneFailed,
  type PlaneTransaction,
} from "../control/plane.ts";
import { SCHEMA_VERSION, SCHEMA_VERSION_KEY } from "../control/schema.ts";
import { DurableBridge } from "./bridge.ts";
import { DurableHarness } from "./harness.ts";

/**
 * The one party that opens a store it does not own, and it opens read-only at
 * the storage level: a `node:sqlite` connection opened with `readOnly` and a
 * durable store whose schema bootstrap is discarded rather than written. It
 * serves the refused session's listing, the park watchers and the supervisor's
 * pre-resume check, and it offers no write mode and no child contact.
 */

/** The plane reads a caller gets inside the reader's one deferred transaction. */
export type PlaneRead = PlaneTransaction & {
  /** The whole-run read the plane's own `run` answers, over the same transaction. */
  readonly run: PlaneTransaction["readRun"];
};

/** The harness read half the reader hands a caller over a store another process owns. */
export type StoredRunRead = Pick<
  DurableHarness["Service"],
  "snapshot" | "getTask" | "conversation" | "inspect"
>;

/** SQLite refused the operation: a write on a read-only file, or a read it could not answer. */
export class ReadOnlyRefused extends Schema.TaggedError<
  ReadOnlyRefused,
  { readonly brand: unique symbol }
>()("ReadOnlyRefused", { cause: Schema.Defect() }) {}

/** The file records a control-plane schema newer than this build understands. */
export class SchemaTooNew extends Schema.TaggedError<
  SchemaTooNew,
  { readonly brand: unique symbol }
>()("SchemaTooNew", {
  file: Schema.String,
  found: Schema.Int,
  supported: Schema.Int,
}) {}

const refused = (cause: unknown): ReadOnlyRefused => ReadOnlyRefused.make({ cause });

/** A reader runs nothing: a model read through it is a defect, never a silent pass. */
const noModelSource = (): Models => {
  throw new Error("The read-only reader has no model source.");
};

/**
 * The durable library migrates a store as it opens it: it creates its schema
 * table and inserts its version row inside a transaction. A read-only
 * connection refuses even that idempotent write, and a reader must not write a
 * store another process owns, so the open's migration callback runs against a
 * handle that answers reads from the file and discards its writes. Once the
 * open returns, the facade is the read-only connection itself, so a commit
 * fails at SQLite's own gate.
 */
const bypassMigration = (db: SqliteDatabase): readonly [SqliteDatabase, () => void] => {
  let opening = true;
  const migrations: SqliteExecutor = {
    exec: () => Promise.resolve(),
    run: () => Promise.resolve(),
    runCounted: () => Promise.resolve(0),
    get: <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> =>
      db.get<T>(sql, ...params),
    all: <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> =>
      db.all<T>(sql, ...params),
  };
  const facade: SqliteDatabase = {
    exec: (sql) => db.exec(sql),
    run: (sql, ...params) => db.run(sql, ...params),
    runCounted: (sql, ...params) => db.runCounted(sql, ...params),
    get: <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> =>
      db.get<T>(sql, ...params),
    all: <T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> =>
      db.all<T>(sql, ...params),
    transaction: <T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> =>
      opening ? callback(migrations) : db.transaction(callback),
    close: () => db.close(),
  };
  return [facade, () => (opening = false)] as const;
};

/**
 * One stored run, opened for reads only: the connection is `readOnly`, the
 * harness refuses every write, and the storage open skips the library's
 * migration so no write lock is ever taken on the file.
 */
const openStoredRun = (path: string): Effect.Effect<Harness, ReadOnlyRefused> =>
  Effect.tryPromise({
    try: async () => {
      const db = await openNodeSqliteDatabase(path, { mode: "read-only", busyTimeoutMs: 5_000 });
      const [readable, opened] = bypassMigration(db);
      try {
        const storage = await SqliteStorage.open(readable);
        opened();
        return await Harness.open(
          storage,
          { models: noModelSource, registry: createRegistry(), readOnly: true },
          BACKGROUND_CONTEXT,
        );
      } catch (error) {
        await db.close();
        throw error;
      }
    },
    catch: refused,
  });

const readPlane = Effect.fn("ReadOnlyReader.readPlane")(function* <A>(
  path: string,
  use: (tx: PlaneRead) => Effect.Effect<A, ControlPlaneFailed>,
): Effect.fn.Return<A, ReadOnlyRefused | SchemaTooNew> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => openNodeSqliteDatabase(path, { mode: "read-only", busyTimeoutMs: 5_000 }),
          catch: refused,
        }),
        (db) => Effect.tryPromise({ try: () => db.close(), catch: refused }).pipe(Effect.orDie),
      );
      // The version row is the first read: a newer file names both versions and its path.
      const version = yield* Effect.tryPromise({
        try: () =>
          connection.get<{ value: string }>(
            `SELECT value FROM meta WHERE key = ?`,
            SCHEMA_VERSION_KEY,
          ),
        catch: refused,
      });
      const found = version === undefined ? SCHEMA_VERSION : Number(version.value);
      if (!Number.isInteger(found) || found > SCHEMA_VERSION) {
        return yield* SchemaTooNew.make({ file: path, found, supported: SCHEMA_VERSION });
      }
      const plane = controlPlaneOf(connection);
      return yield* plane
        .transaction((tx) => use({ ...tx, run: tx.readRun }))
        .pipe(Effect.mapError(refused));
    }),
  );
});

const readStoredRun = Effect.fn("ReadOnlyReader.readStoredRun")(function* <A, E>(
  path: string,
  use: (read: StoredRunRead) => Effect.Effect<A, E, DurableHarness>,
): Effect.fn.Return<A, E | ReadOnlyRefused | SchemaTooNew> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* Effect.acquireRelease(openStoredRun(path), (opened) =>
        Effect.tryPromise({ try: () => opened.close(BACKGROUND_CONTEXT), catch: refused }).pipe(
          Effect.orDie,
        ),
      );
      // A fresh bridge per call: a refused write is fatal to the bridge it crosses,
      // so it must close that call's bridge and no other.
      const bridge = yield* DurableBridge.make({
        call: (operation) => operation(BACKGROUND_CONTEXT),
      });
      const service = DurableHarness.make(harness, bridge);
      // The value carries every harness member; the type hands the caller the read half.
      const read: StoredRunRead = service;
      return yield* use(read).pipe(Effect.provideService(DurableHarness, service));
    }),
  );
});

/** The reader service: two members, no path of its own and no write mode. */
export class ReadOnlyReader extends Context.Service<
  ReadOnlyReader,
  {
    readonly readPlane: <A>(
      path: string,
      use: (tx: PlaneRead) => Effect.Effect<A, ControlPlaneFailed>,
    ) => Effect.Effect<A, ReadOnlyRefused | SchemaTooNew>;
    readonly readStoredRun: <A, E>(
      path: string,
      use: (read: StoredRunRead) => Effect.Effect<A, E, DurableHarness>,
    ) => Effect.Effect<A, E | ReadOnlyRefused | SchemaTooNew>;
  }
>()("@ftrdotdev/pi-delegates/runtime/reader/ReadOnlyReader") {
  /** The service value itself, for promise-land callers that bind one file. */
  static readonly make = (): ReadOnlyReader["Service"] =>
    ReadOnlyReader.of({ readPlane, readStoredRun });

  /** A stateless layer: each call opens its own file and closes it. */
  static readonly layer: Layer.Layer<ReadOnlyReader> = Layer.succeed(ReadOnlyReader, {
    readPlane,
    readStoredRun,
  });
}

/** A reader bound to one file: the refused session's plane, or one recorded run store. */
export interface ReadOnlyReaderHandle {
  readonly readPlane: <A>(
    use: (tx: PlaneRead) => Effect.Effect<A, ControlPlaneFailed>,
  ) => Effect.Effect<A, ReadOnlyRefused | SchemaTooNew>;
  readonly readStoredRun: <A, E>(
    use: (read: StoredRunRead) => Effect.Effect<A, E, DurableHarness>,
  ) => Effect.Effect<A, E | ReadOnlyRefused | SchemaTooNew>;
}

/** One file, exactly the two readers, as a caller in promise-land holds it. */
export const bindReadOnlyReader = (
  reader: ReadOnlyReader["Service"],
  path: string,
): ReadOnlyReaderHandle => {
  const handle: ReadOnlyReaderHandle = {
    readPlane: (use) => reader.readPlane(path, use),
    readStoredRun: (use) => reader.readStoredRun(path, use),
  };
  return handle;
};
