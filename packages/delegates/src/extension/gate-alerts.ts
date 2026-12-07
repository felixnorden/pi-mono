import type { Detach } from "../runtime/observe.ts";
import { observeSessionDoc } from "../runtime/observe.ts";
import { GateDoc, GateIndexDoc } from "../domain/orchestration/gates.ts";
import { errorFields } from "../runtime/log.ts";
import { READ_ATTEMPTS, READ_RETRY_MS } from "../runtime/retry.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { GateNotice } from "../presentation/wording.ts";

/** A retry only happens while the gate index is absent; once attached, changes drive it. */
export const GATE_ALERT_RETRY_MS = 1_000;

/** The surface gate alerts need, independent of whether the inspector is active. */
export interface GateAlertHost {
  readonly notifyGate: (gate: GateNotice, shortcut: string) => void;
  readonly readGateAlerts: () => ReadonlySet<string>;
  readonly appendGateAlert: (gateId: string) => void;
}

export interface GateAlertDeps {
  readonly runtime: SessionRuntime;
  readonly host: GateAlertHost;
  readonly shortcut: string;
}

export interface GateAlertWatch {
  readonly close: () => Promise<void>;
}

/**
 * One session-level gate watcher. It starts with the runtime, not with the
 * inspector, so turning the inspector off does not silence an approval. The
 * gate index attaches when it exists; while it is absent, one timer retries.
 * A failed read pass retries on `runtime.retry`, so a transient failure does
 * not drop the alert until the next change. Announced ids are session entries,
 * so a reload does not repeat an alert.
 */
export const startGateAlerts = (deps: GateAlertDeps): GateAlertWatch => {
  let closed = false;
  let detach: Detach | undefined;
  let retry: unknown;
  let opening: Promise<void> = Promise.resolve();
  let chain: Promise<void> = Promise.resolve();
  const announced = new Set<string>();

  const log = (error: unknown): void => {
    deps.runtime.log.write("warn", "inspector.gate_alert_failed", errorFields(error));
  };

  try {
    for (const id of deps.host.readGateAlerts()) announced.add(id);
  } catch (error) {
    log(error);
  }

  /** One alert pass; a read that fails throws, so the retry re-runs the pass. */
  const announce = async (): Promise<void> => {
    if (closed) return;
    const index = await deps.runtime.snapshot(GateIndexDoc);
    if (index === undefined) return;
    for (const key of index.keys) {
      if (closed) return;
      const record = await deps.runtime.snapshot(GateDoc, key);
      if (record?.status !== "pending") continue;
      const id = `gate:${record.runId}:${record.gate}`;
      if (announced.has(id)) continue;
      announced.add(id);
      try {
        deps.host.notifyGate(
          {
            id,
            runId: record.runId,
            gate: record.gate,
            childRunIds: [...record.childRunIds],
          },
          deps.shortcut,
        );
        deps.host.appendGateAlert(id);
      } catch (error) {
        log(error);
      }
    }
  };

  const check = (): Promise<void> => {
    chain = chain
      .then(async () => {
        await deps.runtime.retry(announce, { attempts: READ_ATTEMPTS, everyMs: READ_RETRY_MS });
      })
      .catch(log);
    return chain;
  };

  const scheduleAttach = (): void => {
    if (closed || retry !== undefined) return;
    retry = deps.runtime.timers.setTimeout(() => {
      retry = undefined;
      attach();
    }, GATE_ALERT_RETRY_MS);
  };

  const attach = (): void => {
    if (closed) return;
    opening = observeSessionDoc(deps.runtime, GateIndexDoc, {
      advance: () => {
        void check();
      },
      end: (kind, reason) => {
        if (closed) return;
        if (kind === "failed") log(reason ?? "the gate index failed");
        detach = undefined;
        scheduleAttach();
      },
    })
      .then((next) => {
        if (closed) {
          next?.();
          return;
        }
        if (next === undefined) {
          scheduleAttach();
          return;
        }
        detach = next;
      })
      .catch((error) => {
        log(error);
        scheduleAttach();
      });
  };

  const unsubscribe = deps.runtime.onState((state) => {
    if (state.kind === "closed" || state.kind === "failing") void close();
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (retry !== undefined) {
      deps.runtime.timers.clearTimeout(retry);
      retry = undefined;
    }
    await opening;
    detach?.();
    detach = undefined;
    await chain;
  };

  attach();
  return { close };
};
