import { defineDocFamily, defineSignal, type JsonObject } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { Effect, Option, Schema } from "effect";
import type { SessionRuntime } from "../runtime/session.ts";
import { CommitService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { operationContext } from "../runtime/context.ts";
import type { HarnessClosed, HarnessFailure } from "../runtime/bridge.ts";
import { RunResultSchema, type RunResult } from "../domain/run-records.ts";
import { taskId as toTaskId } from "../domain/ids.ts";

/**
 * The run-settled signal, in the child that waits for a sibling. The supervisor
 * delivers a settle as a control message; this module commits it as one durable
 * document and signals every task parked on the sibling's run id, so a repeated
 * delivery answers `duplicate` and a delivery that arrives before the waiter is
 * read from the document instead of missed.
 */

/** The durable wake a delivered settle fires: one key, the settled run's id. */
export const SettleSignal = defineSignal({
  name: "delegates.run-settled",
  version: 1,
  schema: obj({ runId: str() }),
});

/** One sibling's settlement as the waiting child stores it. */
export const SettleRecord = Schema.Struct({
  /** The settled sibling's run id; the document's family key. */
  runId: Schema.String,
  /** The sibling's committed sequence, for the log and the redelivery check. */
  sequence: Schema.Finite,
  /** The settled outcome; `null` until a delivery commits it. */
  outcome: Schema.NullOr(RunResultSchema),
  /** Every task that parked on this settlement. */
  taskIds: Schema.Array(Schema.Finite),
});
export type SettleRecord = typeof SettleRecord.Type;

export const SettleDoc = defineDocFamily<SettleRecord & JsonObject, { runId: string } & JsonObject>(
  {
    kind: "delegates.settle",
    version: 1,
    scope: "session",
    family: true,
    initial: (seed) => ({ runId: seed.runId, sequence: 0, outcome: null, taskIds: [] }),
    checkpointWhen: () => true,
  },
);

/** The document key and the signal key are the sibling's run id. */
export const settleKey = (runId: string): string => runId;

/** One settle as the supervisor delivers it. */
export interface SettleDelivery {
  readonly runId: string;
  readonly sequence: number;
  readonly outcome: RunResult;
}

/**
 * Commits a delivered settle and wakes the tasks parked on it. The outcome is
 * written once: a second delivery of the same run finds it and answers
 * `duplicate` without signalling again, so the payload is never re-committed.
 * The signal result follows the harness's own word, as the gate decision does.
 */
export const deliverSettle = Effect.fn("deliverSettle")(function* (
  delivery: SettleDelivery,
  runtime: SessionRuntime,
): Effect.fn.Return<
  "applied" | "duplicate",
  HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const key = settleKey(delivery.runId);
  // One scope owns the caller's signal for the commit and the deliveries.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      const committed = yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(SettleDoc, key, { runId: delivery.runId });
          const won = doc.outcome === null;
          if (won) {
            doc.sequence = delivery.sequence;
            doc.outcome = delivery.outcome;
          }
          return { won, taskIds: [...doc.taskIds] };
        }),
      );
      if (!committed.won) return "duplicate" as const;
      const results: string[] = [];
      for (const taskId of committed.taskIds) {
        const result = yield* Effect.promise(() =>
          runtime.run((runContext) =>
            runtime.harness.signal(
              toTaskId(taskId),
              SettleSignal,
              key,
              { runId: delivery.runId },
              runContext,
            ),
          ),
        );
        results.push(result);
      }
      return results.includes("duplicate") ? ("duplicate" as const) : ("applied" as const);
    }),
  );
});

/** What a waiting script asks for: its own parked task and the sibling it waits on. */
export interface SettleWaitRequest {
  readonly siblingRunId: string;
  /** The task that parks on the signal when the outcome is not there yet. */
  readonly taskId: number;
}

/**
 * Reads the sibling's settlement, or records this task as parked on it. A settle
 * that already landed answers at once; otherwise the caller parks on
 * `SettleSignal.key(siblingRunId)` and reads the outcome when the signal fires.
 */
export const waitForSettle = Effect.fn("waitForSettle")(function* (
  _runtime: SessionRuntime,
  request: SettleWaitRequest,
): Effect.fn.Return<
  Option.Option<RunResult>,
  HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const key = settleKey(request.siblingRunId);
  const current = yield* harness.snapshot(SettleDoc, key);
  if (current !== undefined && current.outcome !== null) return Option.some(current.outcome);
  const parked = yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      return yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(SettleDoc, key, { runId: request.siblingRunId });
          const taskIds = doc.taskIds ?? [];
          if (!taskIds.includes(request.taskId)) taskIds.push(request.taskId);
          doc.taskIds = taskIds;
          return doc.outcome;
        }),
      );
    }),
  );
  // A settle can land between the first read and this commit; the commit's read wins.
  return parked === null ? Option.none() : Option.some(parked);
});
