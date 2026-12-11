import { Option, Schema } from "effect";
import type { GateRow, RequestRow } from "../control/schema.ts";
import type { RequestNotice } from "../presentation/wording.ts";
import { systemTimers, type Timers } from "../runtime/clock.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";

/** How often the watcher re-reads the plane; a park appears within one tick. */
export const REQUEST_ALERT_POLL_MS = 1_000;

/** The surface request alerts need, independent of whether the inspector is active. */
export interface RequestAlertHost {
  readonly notifyRequest: (notice: RequestNotice) => void;
  readonly readRequestAlerts: () => ReadonlySet<string>;
  readonly appendRequestAlert: (id: string) => void;
}

export interface RequestAlertDeps {
  /** One read of the supervisor's plane rows; never a session store document. */
  readonly read: () => Promise<{
    readonly gates: readonly GateRow[];
    readonly requests: readonly RequestRow[];
  }>;
  readonly host: RequestAlertHost;
  /** The supervisor's wall clock: a row past its deadline is expired, not new. */
  readonly now: () => number;
  readonly log: LogSink;
  /** Overrides `REQUEST_ALERT_POLL_MS` in a test. */
  readonly pollMs?: number;
  /** The timer pair the poll arms; a test drives it instead of waiting. */
  readonly timers?: Timers;
}

export interface RequestAlertWatch {
  readonly close: () => Promise<void>;
}

/** The questions as the child published them: one JSON string on the plane's row. */
const RequestQuestions = Schema.Struct({
  prompt: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.NullOr(Schema.String),
      recommended: Schema.Boolean,
    }),
  ),
  allowOther: Schema.Boolean,
});

const decodeQuestions = Schema.decodeUnknownOption(Schema.fromJsonString(RequestQuestions));

/** The alert identity: the plane row's own key, so a reload cannot rename it. */
const requestAlertId = (row: RequestRow): string => `request:${row.runId}:${row.requestId}`;

/** A pending row whose deadline has passed is expired at the supervisor, not a park to announce. */
const isExpired = (row: RequestRow, now: number): boolean =>
  row.deadline > 0 && now >= row.deadline;

const noticeOf = (
  row: RequestRow,
  questions: typeof RequestQuestions.Type,
  id: string,
): RequestNotice => ({
  id,
  runId: row.runId,
  // The plane row names the run; a single launch's child shares it.
  childRunId: row.runId,
  requestId: row.requestId,
  prompt: questions.prompt,
  options: questions.options,
  allowOther: questions.allowOther,
  deadline: row.deadline,
});

/**
 * One session-level request watcher. It starts with the supervisor, not with
 * the inspector, so turning the inspector off does not silence a question. Each
 * poll reads the plane once: a parked request is a projected row, and the child
 * that asked may already be gone. Announced ids are session entries, so a reload
 * does not repeat an alert.
 */
export const startRequestAlerts = (deps: RequestAlertDeps): RequestAlertWatch => {
  const timers = deps.timers ?? systemTimers;
  let closed = false;
  let armed: unknown;
  let chain: Promise<void> = Promise.resolve();
  const announced = new Set<string>();

  const log = (error: unknown): void => {
    deps.log.write("warn", "inspector.request_alert_failed", errorFields(error));
  };

  try {
    for (const id of deps.host.readRequestAlerts()) announced.add(id);
  } catch (error) {
    log(error);
  }

  /** One alert pass: one notice per pending row, and nothing for a row already announced. */
  const announce = async (): Promise<void> => {
    const { requests } = await deps.read();
    const now = deps.now();
    for (const row of requests) {
      if (closed) return;
      if (row.status !== "pending") continue;
      if (isExpired(row, now)) continue;
      const id = requestAlertId(row);
      if (announced.has(id)) continue;
      const questions = decodeQuestions(row.questions);
      if (Option.isNone(questions)) {
        // A row whose questions do not decode still parks a run, so the id is
        // left for a later pass rather than spent on a notice it cannot fill.
        deps.log.write("warn", "inspector.request_alert_failed", {
          runId: row.runId,
          requestId: row.requestId,
          detail: "the row's questions did not decode",
        });
        continue;
      }
      // The id is spent before the host is called: a refused surface is logged
      // rather than retried, so one row never posts two notices.
      announced.add(id);
      try {
        deps.host.notifyRequest(noticeOf(row, questions.value, id));
        deps.host.appendRequestAlert(id);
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
    armed = timers.setTimeout(poll, deps.pollMs ?? REQUEST_ALERT_POLL_MS);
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
