/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type { Detach } from "../runtime/observe.ts";
import { observeSessionDoc } from "../runtime/observe.ts";
import {
  RequestDoc,
  RequestIndexDoc,
  requestState,
  type RequestRecord,
} from "../domain/orchestration/requests.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { RequestNotice } from "../presentation/wording.ts";

/** A retry only happens while a request index is absent; once attached, changes drive it. */
export const REQUEST_ALERT_RETRY_MS = 1_000;

/** The surface request alerts need, independent of whether the inspector is active. */
export interface RequestAlertHost {
  readonly notifyRequest: (notice: RequestNotice) => void;
  readonly readRequestAlerts: () => ReadonlySet<string>;
  readonly appendRequestAlert: (id: string) => void;
}

export interface RequestAlertDeps {
  readonly runtime: SessionRuntime;
  readonly host: RequestAlertHost;
}

export interface RequestAlertWatch {
  readonly close: () => Promise<void>;
}

const noticeOf = (record: RequestRecord, id: string): RequestNotice => ({
  id,
  runId: record.runId,
  childRunId: record.childRunId,
  requestId: record.requestId,
  prompt: record.prompt,
  options: record.options.map((option) => ({
    label: option.label,
    description: option.description,
    recommended: option.recommended,
  })),
  allowOther: record.allowOther,
  deadline: record.deadline,
});

/**
 * One session-level request watcher. It starts with the runtime, not with the
 * inspector, so turning the inspector off does not silence a question. The
 * request index attaches when it exists; while it is absent, one timer retries.
 * Announced ids are session entries, so a reload does not repeat an alert.
 */
export const startRequestAlerts = (deps: RequestAlertDeps): RequestAlertWatch => {
  let closed = false;
  let detach: Detach | undefined;
  let retry: unknown;
  let opening: Promise<void> = Promise.resolve();
  let chain: Promise<void> = Promise.resolve();
  const announced = new Set<string>();

  const log = (error: unknown): void => {
    deps.runtime.log.write("warn", "inspector.request_alert_failed", errorFields(error));
  };

  try {
    for (const id of deps.host.readRequestAlerts()) announced.add(id);
  } catch (error) {
    log(error);
  }

  const check = (): Promise<void> => {
    chain = chain
      .then(async () => {
        if (closed) return;
        const index = await deps.runtime.snapshot(RequestIndexDoc);
        if (index === undefined) return;
        const now = deps.runtime.now();
        const rows = [...index.rows].sort((left, right) => left.requestedAt - right.requestedAt);
        for (const row of rows) {
          if (closed) return;
          if (requestState(row, now) !== "pending") continue;
          const id = `request:${row.runId}:${row.requestId}`;
          if (announced.has(id)) continue;
          const record = await deps.runtime.snapshot(RequestDoc, row.key);
          if (record === undefined || requestState(record, now) !== "pending") continue;
          announced.add(id);
          try {
            deps.host.notifyRequest(noticeOf(record, id));
            deps.host.appendRequestAlert(id);
          } catch (error) {
            log(error);
          }
        }
      })
      .catch(log);
    return chain;
  };

  const scheduleAttach = (): void => {
    if (closed || retry !== undefined) return;
    retry = deps.runtime.timers.setTimeout(() => {
      retry = undefined;
      attach();
    }, REQUEST_ALERT_RETRY_MS);
  };

  const attach = (): void => {
    if (closed) return;
    opening = observeSessionDoc(deps.runtime, RequestIndexDoc, {
      advance: () => {
        void check();
      },
      end: (kind, reason) => {
        if (closed) return;
        if (kind === "failed") log(reason ?? "the request index failed");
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

/** A host with no surface: one id-only log line per request, deduped in memory. */
export const logOnlyRequestHost = (log: LogSink): RequestAlertHost => {
  const announced = new Set<string>();
  return {
    notifyRequest: (notice) =>
      log.write("info", "request.pending", {
        runId: notice.runId,
        requestId: notice.requestId,
      }),
    readRequestAlerts: () => announced,
    appendRequestAlert: (id) => void announced.add(id),
  };
};

/**
 * The host a mode gets: Pi's toast and message when a person-facing surface
 * exists (`tui`, `rpc`), the id-only log line in a headless process.
 */
export const requestHostFor = (
  mode: "tui" | "rpc" | "json" | "print",
  surface: RequestAlertHost,
  log: LogSink,
): RequestAlertHost => (mode === "tui" || mode === "rpc" ? surface : logOnlyRequestHost(log));
