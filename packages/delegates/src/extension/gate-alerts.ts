import type { GateRow, RequestRow } from "../control/schema.ts";
import type { GateNotice } from "../presentation/wording.ts";
import { systemTimers, type Timers } from "../runtime/clock.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";

/** How often the watcher re-reads the plane; a park appears within one tick. */
export const GATE_ALERT_POLL_MS = 1_000;

/** The surface gate alerts need, independent of whether the inspector is active. */
export interface GateAlertHost {
  readonly notifyGate: (gate: GateNotice, shortcut: string) => void;
  readonly readGateAlerts: () => ReadonlySet<string>;
  readonly appendGateAlert: (gateId: string) => void;
}

export interface GateAlertDeps {
  /** One read of the supervisor's plane rows; never a session store document. */
  readonly read: () => Promise<{
    readonly gates: readonly GateRow[];
    readonly requests: readonly RequestRow[];
  }>;
  readonly host: GateAlertHost;
  readonly shortcut: string;
  /** The supervisor's wall clock: a row past its deadline is expired, not new. */
  readonly now: () => number;
  readonly log: LogSink;
  /** Overrides `GATE_ALERT_POLL_MS` in a test. */
  readonly pollMs?: number;
  /** The timer pair the poll arms; a test drives it instead of waiting. */
  readonly timers?: Timers;
}

export interface GateAlertWatch {
  readonly close: () => Promise<void>;
}

/** The alert identity: the plane row's own key, so a reload cannot rename it. */
const gateAlertId = (row: GateRow): string => `gate:${row.runId}:${row.gate}`;

/** A pending row whose deadline has passed is expired at the supervisor, not a park to announce. */
const isExpired = (row: GateRow, now: number): boolean => row.deadline > 0 && now >= row.deadline;

/**
 * One session-level gate watcher. It starts with the supervisor, not with the
 * inspector, so turning the inspector off does not silence an approval. Each
 * poll reads the plane once: a parked gate is a projected row, and the child
 * that parked it may already be gone. Announced ids are session entries, so a
 * reload does not repeat an alert.
 */
export const startGateAlerts = (deps: GateAlertDeps): GateAlertWatch => {
  const timers = deps.timers ?? systemTimers;
  let closed = false;
  let armed: unknown;
  let chain: Promise<void> = Promise.resolve();
  const announced = new Set<string>();

  const log = (error: unknown): void => {
    deps.log.write("warn", "inspector.gate_alert_failed", errorFields(error));
  };

  try {
    for (const id of deps.host.readGateAlerts()) announced.add(id);
  } catch (error) {
    log(error);
  }

  /** One alert pass: one notice per pending row, and nothing for a row already announced. */
  const announce = async (): Promise<void> => {
    const { gates } = await deps.read();
    const now = deps.now();
    for (const row of gates) {
      if (closed) return;
      if (row.status !== "pending") continue;
      if (isExpired(row, now)) continue;
      const id = gateAlertId(row);
      if (announced.has(id)) continue;
      // The id is spent before the host is called: a refused surface is logged
      // rather than retried, so one row never posts two notices.
      announced.add(id);
      try {
        deps.host.notifyGate(
          {
            id,
            runId: row.runId,
            gate: row.gate,
            childRunIds: row.childRunIds ?? [],
          },
          deps.shortcut,
        );
        deps.host.appendGateAlert(id);
      } catch (error) {
        log(error);
      }
    }
  };

  /** One poll: the pass, then the next arm. Awaiting it is what a test asserts on. */
  const poll = (): void => {
    armed = undefined;
    chain = chain
      .then(async () => {
        if (closed) return;
        await announce();
      })
      .catch(log)
      .then(() => {
        arm();
      });
  };

  const arm = (): void => {
    if (closed || armed !== undefined) return;
    armed = timers.setTimeout(poll, deps.pollMs ?? GATE_ALERT_POLL_MS);
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (armed !== undefined) {
      timers.clearTimeout(armed);
      armed = undefined;
    }
    await chain;
  };

  arm();
  return { close };
};
