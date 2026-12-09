import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { UsageDoc } from "@earendil-works/pi-durable";
import {
  Array as EffectArray,
  Effect,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { errorFields, type LogSink } from "../runtime/log.ts";
import { DurableHarness } from "../runtime/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { conversationId } from "../domain/ids.ts";
import { listedRuns, RunDoc, type UsageTotals } from "../domain/run-records.ts";

export interface UsageReporterDeps {
  readonly runtime: SessionRuntime;
  /** `pi.appendUsage`, bound to the host that owns the session. */
  readonly appendUsage: (record: UsageRecord) => void;
  readonly log: LogSink;
}

export interface UsageReporterWatch {
  readonly close: () => Promise<void>;
}

/** Restates the definition without inventing a value for an older document. */
const roleOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** A provider's usage as the durable ledger stores it: every counter, absent ones as zero. */
export const usageTotalsOf = (usage: Usage): UsageTotals => ({
  input: usage.input,
  output: usage.output,
  cacheRead: usage.cacheRead,
  cacheWrite: usage.cacheWrite,
  totalTokens: usage.totalTokens,
  cacheWrite1h: usage.cacheWrite1h ?? 0,
  reasoning: usage.reasoning ?? 0,
  imageOutput: usage.imageOutput ?? 0,
  cost: {
    input: usage.cost.input,
    output: usage.cost.output,
    cacheRead: usage.cost.cacheRead,
    cacheWrite: usage.cost.cacheWrite,
    total: usage.cost.total,
  },
});

const subtractTotals = (total: UsageTotals, prior: UsageTotals): UsageTotals => ({
  input: total.input - prior.input,
  output: total.output - prior.output,
  cacheRead: total.cacheRead - prior.cacheRead,
  cacheWrite: total.cacheWrite - prior.cacheWrite,
  totalTokens: total.totalTokens - prior.totalTokens,
  cacheWrite1h: total.cacheWrite1h - prior.cacheWrite1h,
  reasoning: total.reasoning - prior.reasoning,
  imageOutput: total.imageOutput - prior.imageOutput,
  cost: {
    input: total.cost.input - prior.cost.input,
    output: total.cost.output - prior.cost.output,
    cacheRead: total.cost.cacheRead - prior.cost.cacheRead,
    cacheWrite: total.cost.cacheWrite - prior.cost.cacheWrite,
    total: total.cost.total - prior.cost.total,
  },
});

const hasSpend = (total: UsageTotals): boolean =>
  total.input !== 0 ||
  total.output !== 0 ||
  total.cacheRead !== 0 ||
  total.cacheWrite !== 0 ||
  total.totalTokens !== 0 ||
  total.cacheWrite1h !== 0 ||
  total.reasoning !== 0 ||
  total.imageOutput !== 0 ||
  total.cost.input !== 0 ||
  total.cost.output !== 0 ||
  total.cost.cacheRead !== 0 ||
  total.cost.cacheWrite !== 0 ||
  total.cost.total !== 0;

/**
 * The conversation's cumulative usage minus what this run already reported.
 * The durable ledger keeps counters after compaction, and a resume reuses the
 * same conversation, so the subtraction is what makes both cases exact.
 */
export const usageDeltaFor = (
  current: Readonly<Record<string, Usage>>,
  previous: Readonly<Record<string, UsageTotals>>,
): Record<string, UsageTotals> => {
  const deltas: Record<string, UsageTotals> = {};
  for (const [key, usage] of EffectRecord.toEntries(current)) {
    const total = usageTotalsOf(usage);
    const prior = previous[key];
    const delta = prior === undefined ? total : subtractTotals(total, prior);
    if (hasSpend(delta)) deltas[key] = delta;
  }
  return deltas;
};

const reportedTotals = (current: Readonly<Record<string, Usage>>): Record<string, UsageTotals> => {
  const totals: Record<string, UsageTotals> = {};
  for (const [key, usage] of EffectRecord.toEntries(current)) totals[key] = usageTotalsOf(usage);
  return totals;
};

/**
 * One record per provider and model. The ledger already summed the counters;
 * this only restores the model identity and drops absent optional counters.
 */
export const usageRecordsFor = (
  definition: string | undefined,
  totals: Readonly<Record<string, UsageTotals>>,
): UsageRecord[] => {
  const records: UsageRecord[] = [];
  for (const [key, total] of EffectRecord.toEntries(totals)) {
    const [provider, ...modelParts] = EffectString.split(key, "/");
    const model = EffectArray.join(modelParts, "/");
    if (provider === undefined || provider.length === 0 || model.length === 0) continue;
    const usage: Usage = {
      input: total.input,
      output: total.output,
      cacheRead: total.cacheRead,
      cacheWrite: total.cacheWrite,
      totalTokens: total.totalTokens,
      ...(total.cacheWrite1h === 0 ? {} : { cacheWrite1h: total.cacheWrite1h }),
      ...(total.reasoning === 0 ? {} : { reasoning: total.reasoning }),
      ...(total.imageOutput === 0 ? {} : { imageOutput: total.imageOutput }),
      cost: {
        input: total.cost.input,
        output: total.cost.output,
        cacheRead: total.cost.cacheRead,
        cacheWrite: total.cost.cacheWrite,
        total: total.cost.total,
      },
    };
    records.push({
      kind: "subagent",
      provider,
      model,
      usage,
      ...(definition === undefined ? {} : { note: definition }),
    });
  }
  return records;
};

/**
 * One session-level usage reporter. It reports a terminal run's child usage
 * once per task, after the run's document records that task and the totals the
 * append covers. A start scan and a live settle event then cannot count the
 * same task twice, and a resumed task reports only the usage added since the
 * previous task. The mark is committed before the append: a crash between them
 * loses that delta rather than counting it twice.
 */
export const startUsageReporter = (deps: UsageReporterDeps): UsageReporterWatch => {
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  const log = (error: unknown, runId?: string): void => {
    deps.log.write("warn", "usage.report_failed", {
      ...errorFields(error),
      ...(runId === undefined ? {} : { runId }),
    });
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    chain = chain.then(task).catch(log);
    return chain;
  };

  const reportRun = async (runId: string): Promise<void> => {
    if (closed) return;
    const doc = await deps.runtime.snapshot(RunDoc, runId);
    if (closed) return;
    if (doc === undefined) return;
    const taskId = doc.taskId;
    // A task that already reported is skipped; a resumed run records a new task.
    if (taskId === null || doc.usageReportedTaskId === taskId) return;
    const childId = doc.childConversationId;
    if (doc.resolution === null || childId === null) return;

    const state = await deps.runtime.run((context) =>
      deps.runtime.harness.snapshot(UsageDoc, conversationId(childId), context),
    );
    if (closed) return;

    const current = state === undefined ? undefined : state.models;
    const records =
      current === undefined
        ? []
        : usageRecordsFor(roleOf(doc.definition), usageDeltaFor(current, doc.reportedUsage));

    await deps.runtime.run((context) =>
      deps.runtime.harness.commit(async (tx) => {
        const latest = await tx.doc(RunDoc, runId, { definition: "", lane: "default" });
        latest.usageReportedTaskId = taskId;
        if (current !== undefined) latest.reportedUsage = reportedTotals(current);
      }, context),
    );
    for (const record of records) {
      try {
        deps.appendUsage(record);
      } catch (error) {
        log(error, runId);
      }
    }
  };

  const reportAll = async (runIds: readonly string[]): Promise<void> => {
    for (const runId of runIds) {
      if (closed) return;
      try {
        await reportRun(runId);
      } catch (error) {
        // One bad document must not hide every later run from the start scan.
        log(error, runId);
      }
    }
  };

  const unsubscribe = deps.runtime.settle.on((event) => {
    void enqueue(() => reportRun(event.runId));
  });

  const onState = deps.runtime.onState((state) => {
    if (state.kind === "closed" || state.kind === "failing") void close();
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribe();
    onState();
    await chain;
  };

  void enqueue(async () => {
    // The listing is an Effect over the harness service; this watcher is promise-land.
    const { runIds } = await Effect.runPromise(
      listedRuns().pipe(
        Effect.provideService(
          DurableHarness,
          DurableHarness.make(deps.runtime.harness, deps.runtime.bridge),
        ),
      ),
    );
    await reportAll(runIds);
  });

  return { close };
};
