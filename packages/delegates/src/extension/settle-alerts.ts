/* oxlint-disable effecttsgo/prefer-effect-array -- the batcher keeps plain arrays, and one crossing reads the listing through DurableHarness */
import { Effect } from "effect";
import { listedRuns, RunDoc } from "../domain/run-records.ts";
import { errorFields, truncate, type LogSink, DETAIL_LIMIT } from "../runtime/log.ts";
import { DurableHarness } from "../runtime/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import {
  SETTLE_MAX_ROWS,
  settleAgentMessage,
  type SettleNotice,
  type SettleRow,
} from "../presentation/wording.ts";

/** One coalescing window: every settlement inside it arrives as one message. */
export const SETTLE_COALESCE_MS = 1_000;

/**
 * The windows one announced marker is retried for. Past this the row is left to
 * the start scan, because a commit that keeps failing would log every window.
 */
export const MARKER_RETRY_LIMIT = 3;

/** The start scan reads the newest this many run ids; the rest are not enumerated. */
export const SETTLE_SCAN_LIMIT = 200;

/** The surface a settle notice needs, independent of whether the inspector is active. */
export interface SettleAlertHost {
  readonly notifySettled: (notice: SettleNotice, omitted?: number) => void;
}

export interface SettleAlertDeps {
  readonly runtime: SessionRuntime;
  readonly host: SettleAlertHost;
  /** The committer of the announced marker: the recorder's path, or a control result that carried the outcome. */
  readonly announce: (runId: string, taskId: number) => Promise<void>;
  readonly log: LogSink;
  /** Overrides `SETTLE_COALESCE_MS` in tests. */
  readonly intervalMs?: number;
}

export interface SettleAlertWatch {
  readonly close: () => Promise<void>;
}

/** One admitted row and the task whose settlement it reports. */
interface PendingRow {
  readonly runId: string;
  readonly taskId: number;
  readonly row: SettleRow;
  /** Windows whose marker commit already failed; a bounded retry keeps the rest for the scan. */
  readonly markerAttempts: number;
}

/**
 * One session-level settle watcher. It never observes a run document: the
 * recorder emits in-process after its commit landed, and the start scan covers
 * a run that settled while Pi was closed. It holds no announcement state — the
 * marker is the run document's — so one run is announced once. The document's
 * `noticePending` flag decides which settlement earns a notice: a detached
 * launch marks it at claim, and a launch or a control action marks it when its
 * result leaves the run unfinished.
 */
export const startSettleAlerts = (deps: SettleAlertDeps): SettleAlertWatch => {
  let closed = false;
  let armed: unknown;
  let chain: Promise<void> = Promise.resolve();
  const pending: PendingRow[] = [];

  const log = (error: unknown): void => {
    deps.log.write("warn", "settle.notify_failed", errorFields(error));
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    chain = chain.then(task).catch(log);
    return chain;
  };

  const roleOf = (value: unknown): string =>
    typeof value === "string" && value.length > 0 ? value : "unknown";

  /** Admit one run when a caller still holds it, it settled and this task was not announced. */
  const admit = async (runId: string): Promise<void> => {
    if (closed) return;
    const doc = await deps.runtime.snapshot(RunDoc, runId);
    if (doc === undefined) return;
    const taskId = doc.taskId;
    // A run that no caller holds — an awaited launch — reports nothing.
    if (doc.noticePending !== true) return;
    if (doc.resolution === null) return;
    if (taskId === null || doc.settledTaskId === taskId) return;
    const row: SettleRow = {
      runId,
      definition: roleOf(doc.definition),
      outcome: doc.resolution,
      failure: doc.failure,
      parentRunId: doc.parentRunId,
    };
    const existing = pending.findIndex((entry) => entry.runId === runId);
    if (existing >= 0) pending.splice(existing, 1, { runId, taskId, row, markerAttempts: 0 });
    else pending.push({ runId, taskId, row, markerAttempts: 0 });
    arm();
  };

  const arm = (): void => {
    if (closed || armed !== undefined) return;
    armed = deps.runtime.timers.setTimeout(() => {
      armed = undefined;
      void enqueue(deliver);
    }, deps.intervalMs ?? SETTLE_COALESCE_MS);
  };

  /** Rows whose notice landed but whose announced marker did not: only the marker is retried. */
  const unmarked: PendingRow[] = [];

  const commitMarkers = async (rows: readonly PendingRow[]): Promise<void> => {
    for (const entry of rows) {
      try {
        await deps.announce(entry.runId, entry.taskId);
      } catch (error) {
        log(error);
        const markerAttempts = entry.markerAttempts + 1;
        // Past the bound the start scan announces the row; retrying forever would log every window.
        if (markerAttempts < MARKER_RETRY_LIMIT) unmarked.push({ ...entry, markerAttempts });
      }
    }
  };

  /** One window: hand at most `SETTLE_MAX_ROWS` rows to the host, then commit each marker. */
  const deliver = async (): Promise<void> => {
    if (closed) return;
    // A notice that landed before its marker failed is retried without a second notice.
    if (unmarked.length > 0) await commitMarkers(unmarked.splice(0, unmarked.length));
    if (pending.length > 0) {
      const window = pending.slice(0, SETTLE_MAX_ROWS);
      const omitted = pending.length - window.length;
      const batch: PendingRow[] = [];
      try {
        for (const entry of window) {
          const doc = await deps.runtime.snapshot(RunDoc, entry.runId);
          // An announced marker means a synchronous tool result already carried this outcome.
          if (doc !== undefined && doc.settledTaskId === entry.taskId) continue;
          batch.push(entry);
        }
      } catch (error) {
        // A read that fails keeps every row: only what the host took may leave `pending`.
        log(error);
        arm();
        return;
      }
      pending.splice(0, window.length);
      if (batch.length > 0) {
        const runs = batch.map((entry) => entry.runId).join(",");
        let delivered = true;
        try {
          deps.host.notifySettled({ rows: batch.map((entry) => entry.row) }, omitted);
        } catch (error) {
          delivered = false;
          deps.log.write("warn", "settle.notify_failed", { runs, ...errorFields(error) });
          // Nothing was delivered: the rows stay pending for the next window.
          pending.unshift(...batch);
        }
        if (delivered) await commitMarkers(batch);
      }
    }
    if (pending.length > 0 || unmarked.length > 0) arm();
  };

  /**
   * Once at start: the newest `SETTLE_SCAN_LIMIT` run ids with their group children,
   * and one line when the window truncates.
   */
  const scan = async (): Promise<void> => {
    const { runIds, omitted } = await Effect.runPromise(
      listedRuns({ limit: SETTLE_SCAN_LIMIT }).pipe(
        Effect.provideService(
          DurableHarness,
          DurableHarness.make(deps.runtime.harness, deps.runtime.bridge),
        ),
      ),
    );
    if (omitted > 0) {
      deps.log.write("info", "settle.scan_truncated", { omitted });
    }
    for (const runId of runIds) {
      if (closed) return;
      await admit(runId);
    }
  };

  const unsubscribe = deps.runtime.settle.on((event) => {
    void enqueue(() => admit(event.runId));
  });

  const onState = deps.runtime.onState((state) => {
    if (state.kind === "closed" || state.kind === "failing") void close();
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribe();
    onState();
    if (armed !== undefined) {
      deps.runtime.timers.clearTimeout(armed);
      armed = undefined;
    }
    await chain;
  };

  void enqueue(scan);
  return { close };
};

/** A host with no surface: one id-only log line per batch. */
export const logOnlySettleHost = (log: LogSink): SettleAlertHost => ({
  notifySettled: (notice, omitted = 0) =>
    log.write("info", "run.settled", {
      runs: notice.rows.map((row) => row.runId).join(","),
      detail: truncate(settleAgentMessage(notice, omitted), DETAIL_LIMIT),
    }),
});

/** The host a mode gets: a person-facing surface in `tui`/`rpc`, the log line otherwise. */
export const settleHostFor = (
  mode: "tui" | "rpc" | "json" | "print",
  surface: SettleAlertHost,
  log: LogSink,
): SettleAlertHost => (mode === "tui" || mode === "rpc" ? surface : logOnlySettleHost(log));
