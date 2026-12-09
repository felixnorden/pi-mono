/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
import { assert, it } from "@effect/vitest";
import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Record as EffectRecord } from "effect";
import { fakeDocRuntime } from "../../test-support/fake-doc-runtime.ts";
import { waitFor } from "../../test-support/wait.ts";
import { nullLogSink, type LogFields, type LogLevel, type LogSink } from "../runtime/log.ts";
import {
  startUsageReporter,
  usageDeltaFor,
  usageRecordsFor,
  usageTotalsOf,
} from "./usage-reporter.ts";

const usage = (overrides: Partial<Usage> = {}): Usage => ({
  input: 10,
  output: 5,
  cacheRead: 2,
  cacheWrite: 1,
  totalTokens: 18,
  cost: { input: 0.1, output: 0.2, cacheRead: 0.02, cacheWrite: 0.01, total: 0.33 },
  ...overrides,
});

const runDoc = (input: Record<string, unknown> = {}): Record<string, unknown> => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  requestedAgent: "scout",
  task: "look",
  requestId: "r",
  attempt: 1,
  childConversationId: 2,
  taskId: 7,
  gateRunId: "r#1",
  parentRunId: null,
  childRunIds: [],
  diagnostics: [],
  execution: "wait",
  noticePending: false,
  maxTurns: null,
  resolution: "answered",
  failure: null,
  settledTaskId: null,
  usageReportedTaskId: null,
  reportedUsage: {},
  retryCount: 0,
  ...input,
});

const usageDoc = (models: Record<string, Usage>): Record<string, unknown> => ({
  models,
  tools: {},
});

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

it("maps one ledger bucket to one record without inventing billed costs", () => {
  const records = usageRecordsFor("scout", {
    "stub/stub-1": usageTotalsOf(usage({ reasoning: 2, cacheWrite1h: 1 })),
    "other/other-1": usageTotalsOf(usage({ imageOutput: 3 })),
  });

  assert.strictEqual(records.length, 2);
  const [stub, other] = records as [UsageRecord, UsageRecord];
  assert.strictEqual(stub.provider, "stub");
  assert.strictEqual(stub.model, "stub-1");
  assert.strictEqual(stub.usage.input, 10);
  assert.strictEqual(stub.usage.reasoning, 2);
  assert.strictEqual(stub.usage.cacheWrite1h, 1);
  assert.strictEqual(stub.usage.cost.total, 0.33);
  assert.strictEqual(stub.usage.cost.totalFromProvider, undefined);
  assert.strictEqual(stub.note, "scout");
  assert.strictEqual(other.usage.imageOutput, 3);
});

it("subtracts the reported totals and drops a bucket with no new spend", () => {
  const previous = {
    "stub/stub-1": usageTotalsOf(usage()),
    "other/other-1": usageTotalsOf(usage()),
  };
  const delta = usageDeltaFor(
    {
      "stub/stub-1": usage({
        input: 16,
        output: 9,
        totalTokens: 26,
        cost: { input: 0.16, output: 0.36, cacheRead: 0.02, cacheWrite: 0.01, total: 0.55 },
      }),
      "other/other-1": usage(),
    },
    previous,
  );

  assert.deepStrictEqual(EffectRecord.keys(delta), ["stub/stub-1"]);
  const total = delta["stub/stub-1"]!;
  assert.strictEqual(total.input, 6);
  assert.strictEqual(total.output, 4);
  assert.strictEqual(total.totalTokens, 8);
  assert.ok(Math.abs(total.cost.total - 0.22) < 1e-9);
});

it("reports a terminal run's ledger once and records the task and totals", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
      "pi.usage:2": usageDoc({ "stub/stub-1": usage() }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  try {
    await waitFor(() => records.length === 1, "the usage reporter appended one record");
    const doc = fake.doc("delegates.run:r#1") as {
      usageReportedTaskId: number | null;
      reportedUsage: Record<string, { input: number }>;
    };
    assert.strictEqual(doc.usageReportedTaskId, 7);
    assert.strictEqual(doc.reportedUsage["stub/stub-1"]?.input, 10);

    fake.runtime.settle.emit({ runId: "r#1" });
    await flush();
    assert.strictEqual(records.length, 1);
  } finally {
    await watch.close();
  }
});

it("reports the ledger after compaction, not the model context", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
      "pi.usage:2": usageDoc({ "stub/stub-1": usage({ input: 21 }) }),
    },
    // A compacted conversation keeps only a summary, so the earlier turns are absent.
    conversations: { 2: { messages: [] } },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  try {
    await waitFor(() => records.length === 1, "the compacted run's usage was reported");
    assert.strictEqual(records[0]?.usage.input, 21);
  } finally {
    await watch.close();
  }
});

it("reports only the delta for a resumed task", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc({
        taskId: 8,
        usageReportedTaskId: 7,
        reportedUsage: { "stub/stub-1": usageTotalsOf(usage()) },
      }),
      "pi.usage:2": usageDoc({
        "stub/stub-1": usage({
          input: 16,
          output: 9,
          totalTokens: 26,
          cost: { input: 0.16, output: 0.36, cacheRead: 0.02, cacheWrite: 0.01, total: 0.55 },
        }),
      }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  try {
    await waitFor(() => records.length === 1, "the resumed task's delta was reported");
    assert.strictEqual(records[0]?.usage.input, 6);
    assert.strictEqual(records[0]?.usage.output, 4);
    assert.strictEqual(records[0]?.usage.totalTokens, 8);
    const doc = fake.doc("delegates.run:r#1") as {
      usageReportedTaskId: number | null;
      reportedUsage: Record<string, { input: number }>;
    };
    assert.strictEqual(doc.usageReportedTaskId, 8);
    assert.strictEqual(doc.reportedUsage["stub/stub-1"]?.input, 16);
  } finally {
    await watch.close();
  }
});

it("skips a task that already reported and a run that has not settled", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1", "r#2"] },
      "delegates.run:r#1": runDoc({ usageReportedTaskId: 7 }),
      "delegates.run:r#2": runDoc({ resolution: null, childConversationId: null }),
      "pi.usage:2": usageDoc({ "stub/stub-1": usage() }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  try {
    await flush();
    await flush();
    assert.deepStrictEqual(records, []);
  } finally {
    await watch.close();
  }
});

it("scans past the old settle-notice window", async () => {
  const runIds = Array.from({ length: 201 }, (_, index) => `r#${index}`);
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds },
      "delegates.run:r#0": runDoc(),
      "pi.usage:2": usageDoc({ "stub/stub-1": usage() }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  try {
    await waitFor(() => records.length === 1, "the oldest indexed run's usage was reported");
    assert.strictEqual(
      (fake.doc("delegates.run:r#0") as { usageReportedTaskId: number | null }).usageReportedTaskId,
      7,
    );
  } finally {
    await watch.close();
  }
});

it("continues the start scan after one run fails", async () => {
  const logs: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      logs.push({ level, code, fields });
    },
  };
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1", "r#2"] },
      "delegates.run:r#1": runDoc(),
      "delegates.run:r#2": runDoc({ childConversationId: 3 }),
      // A malformed ledger throws while the first run is read.
      "pi.usage:2": usageDoc({ "stub/stub-1": {} as Usage }),
      "pi.usage:3": usageDoc({ "stub/stub-1": usage() }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: sink,
  });
  try {
    await waitFor(() => records.length === 1, "the second run's usage was reported");
    assert.strictEqual(records[0]?.provider, "stub");
    assert.strictEqual(records[0]?.usage.input, 10);
    assert.ok(
      EffectArray.some(
        logs,
        (entry) => entry.code === "usage.report_failed" && entry.fields.runId === "r#1",
      ),
    );
  } finally {
    await watch.close();
  }
});

it("stops appending after close", async () => {
  const fake = fakeDocRuntime({
    docs: {
      "delegates.run-index": { runIds: ["r#1"] },
      "delegates.run:r#1": runDoc(),
      "pi.usage:2": usageDoc({ "stub/stub-1": usage() }),
    },
  });
  const records: UsageRecord[] = [];
  const watch = startUsageReporter({
    runtime: fake.runtime,
    appendUsage: (record) => records.push(record),
    log: nullLogSink,
  });
  await watch.close();
  fake.runtime.settle.emit({ runId: "r#1" });
  await flush();
  assert.deepStrictEqual(records, []);
});
