/* oxlint-disable effecttsgo/new-promise, effecttsgo/async-function -- the fixture opens one SQLite file directly, the interface a reader wraps */
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { SCHEMA_VERSION_KEY } from "../src/control/schema.ts";

/**
 * Rewrites the control plane's recorded schema version, so a test can hand the
 * reader a file this build is older than. The plane's own layer always writes
 * `SCHEMA_VERSION`, so no public path can produce the newer file.
 */
export const setPlaneSchemaVersion = async (path: string, version: number): Promise<void> => {
  const db = await openNodeSqliteDatabase(path, { busyTimeoutMs: 5_000 });
  try {
    await db.run(`UPDATE meta SET value = ? WHERE key = ?`, String(version), SCHEMA_VERSION_KEY);
  } finally {
    await db.close();
  }
};
