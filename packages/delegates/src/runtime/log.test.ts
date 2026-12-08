/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Record as EffectRecord, String as EffectString } from "effect";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, readText, writeText } from "../../test-support/platform.ts";
import type { Report } from "@earendil-works/pi-durable";
import {
  errorFields,
  failureDetailText,
  fileLogSink,
  logReport,
  reasonOf,
  truncate,
  type LogFields,
  type LogLevel,
  type LogSink,
} from "./log.ts";

const scratch = () => makeTempDir("delegates-log-");

it("the file sink appends one JSON object per line", async () => {
  const path = join(await scratch(), "delegates.log");
  const sink = fileLogSink(path);
  sink.write("info", "a.one", { taskId: 7 });
  sink.write("warn", "b.two");

  const lines = EffectString.split(EffectString.trim(await readText(path)), "\n");
  assert.strictEqual(lines.length, 2);
  const first = jsonValue(lines[0] ?? "") as Record<string, unknown>;
  assert.strictEqual(first.level, "info");
  assert.strictEqual(first.code, "a.one");
  assert.strictEqual(first.taskId, 7);
  assert.strictEqual(typeof first.ts, "number");
  assert.strictEqual((jsonValue(lines[1] ?? "") as Record<string, unknown>).code, "b.two");
});

it("the file sink never throws when its path cannot be written", async () => {
  const blocker = join(await scratch(), "blocker");
  await writeText(blocker, "not a directory");
  const sink = fileLogSink(join(blocker, "delegates.log"));
  assert.doesNotThrow(() => sink.write("error", "broken.write"));
});

it("truncate keeps at most its maximum and reasonOf reads a message", () => {
  assert.strictEqual(truncate(EffectString.repeat("x", 5000), 200).length, 200);
  assert.strictEqual(truncate("short", 200), "short");
  assert.strictEqual(reasonOf(new Error("boom")), "boom");
  assert.strictEqual(reasonOf("text"), "text");
});

it("the failure detail elides the middle and keeps both ends", () => {
  const long = `429: rate limit exceeded ${EffectString.repeat("x", 300)} request_id=abc123`;
  const text = failureDetailText(long);
  assert.strictEqual(text?.length, 200);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(text?.startsWith("429: rate limit exceeded"), text ?? "");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(text?.endsWith("request_id=abc123"), text ?? "");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(text?.includes("..."), text ?? "");
  assert.strictEqual(failureDetailText(undefined), null);
  assert.strictEqual(failureDetailText(""), null);
  assert.strictEqual(failureDetailText("120 turns"), "120 turns");
  assert.strictEqual(
    String(errorFields(new Error(EffectString.repeat("y", 500))).detail).length,
    200,
  );
});

const reportTask = { id: 7 as never, kind: "delegates.run", conversationId: 3 as never };
const reportError = new Error("boom");

const reportFixtures: ReadonlyArray<Report> = [
  { kind: "storage_failed", error: reportError },
  { kind: "task_faulted", task: reportTask, reason: "threw", error: reportError },
  {
    kind: "task_interrupted",
    task: reportTask,
    reason: "interrupted",
    restarts: 2,
    error: reportError,
  },
  { kind: "migration_failed", task: reportTask, error: reportError },
  { kind: "task_outdated", task: reportTask, reason: "missing_task", error: reportError },
  { kind: "task_error", task: reportTask, error: reportError },
  { kind: "extension_error", task: reportTask, error: reportError },
  { kind: "host_error", callback: "now", task: reportTask, error: reportError },
  { kind: "listener_error", error: reportError },
];

const tasksInReports = new Set([
  "task_faulted",
  "task_interrupted",
  "migration_failed",
  "task_outdated",
  "task_error",
  "extension_error",
  "host_error",
]);

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

it("the report mapper logs every kind without task content", () => {
  const { sink, entries } = recordingSink();
  for (const report of reportFixtures) logReport(sink, report);

  assert.deepStrictEqual(
    EffectArray.map(entries, (entry) => entry.code),
    EffectArray.map(reportFixtures, (report) => `report.${report.kind}`),
  );
  for (const [index, entry] of entries.entries()) {
    const kind = reportFixtures[index]!.kind;
    assert.strictEqual(entry.level, errorLevels.has(kind) ? "error" : "warn");
    assert.strictEqual(entry.fields.error, "Error");
    assert.strictEqual(entry.fields.detail, "boom");
    if (tasksInReports.has(kind)) assert.strictEqual(entry.fields.taskId, 7);
    for (const forbidden of ["task", "answer", "prompt", "command"]) {
      assert.ok(!(forbidden in entry.fields), `${kind} logged ${forbidden}`);
    }
  }
});

const errorLevels = new Set([
  "storage_failed",
  "task_faulted",
  "task_interrupted",
  "migration_failed",
  "task_outdated",
  "task_error",
]);

it("an error message is truncated, not dropped", () => {
  const { sink, entries } = recordingSink();
  logReport(sink, {
    kind: "task_error",
    task: reportTask,
    error: new Error(EffectString.repeat("x", 5000)),
  });

  const entry = entries[0];
  assert.ok(entry !== undefined);
  assert.strictEqual(typeof entry.fields.detail, "string");
  assert.strictEqual((entry.fields.detail as string).length, 200);
  assert.deepStrictEqual(EffectRecord.keys(entry.fields).sort(), ["detail", "error", "taskId"]);
});
