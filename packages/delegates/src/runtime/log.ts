import type { Report } from "@earendil-works/pi-durable";
import { Context, DateTime, Layer, Result, Schema, String as Str } from "effect";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a log sink is synchronous by contract */
import { appendFileSync } from "node:fs";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the path beside the sink is a pure join */
import { dirname, join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface LogSink {
  write(level: LogLevel, code: string, fields?: LogFields): void;
}

export const nullLogSink: LogSink = { write: () => {} };

/**
 * The session's own log file, derived from one run's store path
 * (`<sessionDir>/runs/<runId>.sqlite`). The supervisor and every child append to
 * it, so the derivation lives in one place.
 */
export const sessionLogPath = (storePath: string): string =>
  join(dirname(dirname(storePath)), "delegates.log");

/** The session's one sink; every surface writes diagnostics through it. */
export class LogSinkService extends Context.Service<
  LogSinkService,
  {
    readonly write: (level: LogLevel, code: string, fields?: LogFields) => void;
  }
>()("@ftrdotdev/pi-delegates/runtime/log/LogSinkService") {}
/** The one sink; the caller supplies it. */
export const LogSinkServiceLayer = (sink: LogSink): Layer.Layer<LogSinkService> =>
  Layer.succeed(LogSinkService, sink);

/** `detail` is display-only: it is never parsed and never classifies state. */
export const DETAIL_LIMIT = 200;

export const DETAIL_ELISION = "...";
/** Chars kept from the head: provider text leads with the status that matters. */
export const DETAIL_HEAD = 120;

/** The one failure detail: at most 200 chars, middle elided, or null when absent. */
export const failureDetailText = (detail: string | undefined): string | null => {
  if (detail === undefined || detail === "") return null;
  if (detail.length <= DETAIL_LIMIT) return detail;
  const tail = DETAIL_LIMIT - DETAIL_HEAD - DETAIL_ELISION.length;
  return `${Str.slice(detail, 0, DETAIL_HEAD)}${DETAIL_ELISION}${Str.slice(detail, -tail)}`;
};

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : Str.slice(text, 0, max);

export const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

/** The two fields every failure entry carries: the name and the truncated message. */
export const errorFields = (error: unknown): LogFields => ({
  error: errorName(error),
  detail: truncate(reasonOf(error), DETAIL_LIMIT),
});

const reportLevels: Readonly<Record<Report["kind"], LogLevel>> = {
  storage_failed: "error",
  task_faulted: "error",
  task_interrupted: "error",
  migration_failed: "error",
  task_outdated: "error",
  task_error: "error",
  extension_error: "warn",
  host_error: "warn",
  listener_error: "warn",
};

/** One entry per harness report; the code names the kind, never the message. */
export const logReport = (sink: LogSink, report: Report): void => {
  const fields: LogFields = { ...errorFields(report.error) };
  if ("task" in report && report.task !== undefined) fields.taskId = report.task.id;
  if ("extension" in report && report.extension !== undefined) {
    fields.extension = report.extension;
  }
  if ("callback" in report) fields.callback = report.callback;
  if ("reason" in report) fields.reason = report.reason;
  if ("restarts" in report) fields.restarts = report.restarts;
  sink.write(reportLevels[report.kind], `report.${report.kind}`, fields);
};

/** The wall clock in epoch millis: the sink is synchronous, so it reads the clock
 * the `DateTime` module exposes for code with no Effect runtime.
 */
const nowMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());

/** One JSON line: the sink writes text, so the encoder runs here and cannot fail
 * on the values a log line carries.
 */
const jsonLine = (value: unknown): string =>
  Result.getOrThrow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown))(value));

/**
 * One JSON object per line under the session directory. No rotation: a session
 * writes a few short lines. A failed write is dropped, never thrown.
 */
export const fileLogSink = (path: string): LogSink => ({
  write: (level, code, fields) => {
    try {
      appendFileSync(path, `${jsonLine({ ts: nowMillis(), level, code, ...fields })}\n`);
    } catch {
      // A logger never throws: a dropped line is better than a failed call.
    }
  },
});
