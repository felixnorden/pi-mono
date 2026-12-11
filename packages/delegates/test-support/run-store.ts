/* oxlint-disable effecttsgo/new-promise, effecttsgo/async-function -- the fixture opens one durable store directly, the interface a reader wraps */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

/**
 * Creates a durable run store at `path` with its schema and closes it, so a
 * reader can open it for reads only. A fixture that needs a live writer opens a
 * session runtime instead.
 */
export const createRunStore = async (path: string): Promise<void> => {
  const storage = await openNodeSqliteStorage(path);
  await storage.close(BACKGROUND_CONTEXT);
};
