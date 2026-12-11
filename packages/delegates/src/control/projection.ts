import { Context, Duration, Effect, Layer, Option, Schema } from "effect";
import { LogSinkService } from "../runtime/log.ts";
import type { PublishedRecord, StateRecord } from "../transport/contract.ts";
import { ControlPlane, type ControlPlaneFailed, type PlaneTransaction } from "./plane.ts";
import {
  isTerminalLifecycle,
  settleRefOf,
  type RunLifecycle,
  type RunRow,
  type TraceKind,
} from "./schema.ts";

/**
 * Turns a published batch into idempotent plane writes, advancing the cursor in
 * the same transaction as the rows it describes. A replay at or below the
 * cursor writes nothing; a gap is retried a bounded number of times, then
 * recorded and reconciled, never skipped and never written backwards.
 */

export type FoldOutcome = "applied" | "duplicate" | "stale" | "gap";

/** Three attempts in total for a missing record, then one diagnostic. */
export const GAP_ATTEMPTS = 3;
/** Short enough that a record already in flight fills the gap. */
export const GAP_RETRY_MS = 25;

const traceKindOf = (record: PublishedRecord): TraceKind | undefined => {
  switch (record.kind) {
    case "state":
    case "log":
    case "usage":
    case "gate":
    case "request":
    case "controlApplied":
      return record.kind;
    case "heartbeat":
      return undefined;
  }
};

const baseRow = (
  record: PublishedRecord,
  status: RunLifecycle,
  existing: Option.Option<RunRow>,
): RunRow => {
  const previous = Option.getOrUndefined(existing);
  const at = record.at;
  return {
    runId: record.runId,
    status,
    feedCursor: record.sequence,
    appliedControl: previous?.appliedControl ?? 0,
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
    // Only a liveness record moves last-seen; a log or usage row never does.
    ...(record.kind === "heartbeat" || record.kind === "state"
      ? { lastSeenAt: at }
      : previous?.lastSeenAt === undefined
        ? {}
        : { lastSeenAt: previous.lastSeenAt }),
    ...(previous?.sessionId === undefined ? {} : { sessionId: previous.sessionId }),
    ...(previous?.lane === undefined ? {} : { lane: previous.lane }),
    ...(previous?.definition === undefined ? {} : { definition: previous.definition }),
    ...(previous?.mode === undefined ? {} : { mode: previous.mode }),
    ...(previous?.parentRunId === undefined ? {} : { parentRunId: previous.parentRunId }),
    ...(previous?.execution === undefined ? {} : { execution: previous.execution }),
    ...(previous?.generation === undefined ? {} : { generation: previous.generation }),
    ...(record.kind === "state" && isTerminalLifecycle(record.status)
      ? { terminalAt: previous?.terminalAt ?? at }
      : previous?.terminalAt === undefined
        ? {}
        : { terminalAt: previous.terminalAt }),
    ...(answerOf(record) === undefined ? {} : { answer: answerOf(record) }),
    ...(diagnosticOf(record) === undefined ? {} : { diagnostic: diagnosticOf(record) }),
  };
};

const answerOf = (record: PublishedRecord): string | undefined =>
  record.kind === "state" && record.outcome?.status === "answered"
    ? record.outcome.answer
    : undefined;

const diagnosticOf = (record: PublishedRecord): string | undefined =>
  record.kind === "state"
    ? (record.diagnostic ??
      (record.outcome?.status === "failed" || record.outcome?.status === "denied"
        ? record.outcome.diagnostic
        : undefined))
    : undefined;

/**
 * The outcome a settle row carries: the record's own result, or the diagnostic
 * that replaced it. A terminal record with neither still names its status, so the
 * row is always readable JSON.
 */
const settleOutcomeValue = (record: StateRecord): unknown =>
  record.outcome ?? {
    status: record.status,
    ...(record.diagnostic === undefined ? {} : { diagnostic: record.diagnostic }),
  };

const encodeSettleOutcome = (record: StateRecord): Effect.Effect<string> =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(settleOutcomeValue(record)).pipe(
    Effect.orDie,
  );

/**
 * One settle row for the run that launched this one: a workflow's scripted wait
 * is parked on its sibling's settle, so the recipient is the parent, never a
 * child. The row is written by the same transaction as the terminal state, so a
 * recipient exists if and only if the finished run's row does.
 */
const writeSettles = (
  tx: PlaneTransaction,
  record: StateRecord,
): Effect.Effect<void, ControlPlaneFailed> =>
  Effect.gen(function* () {
    const row = yield* tx.readRun(record.runId);
    const recipient = Option.getOrUndefined(row)?.parentRunId;
    if (recipient === undefined || recipient.length === 0) return;
    const outcome = yield* encodeSettleOutcome(record);
    yield* tx.upsertSettle({
      settledRunId: record.runId,
      finishedSequence: record.sequence,
      recipientRunId: recipient,
      outcome,
      announcedAt: record.at,
    });
  });

const fold = (
  tx: PlaneTransaction,
  record: PublishedRecord,
): Effect.Effect<FoldOutcome, ControlPlaneFailed> =>
  Effect.gen(function* () {
    const current = yield* tx.readRun(record.runId);
    const traceKind = traceKindOf(record);
    if (traceKind !== undefined) {
      const payload = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        record,
      ).pipe(Effect.orDie);
      const inserted = yield* tx.insertTrace({
        runId: record.runId,
        sequence: record.sequence,
        kind: traceKind,
        at: record.at,
        payload,
      });
      if (!inserted) return "duplicate" as const;
    }

    if (record.kind === "gate") {
      yield* tx.upsertGate({
        runId: record.runId,
        gate: record.gate,
        status: "pending",
        requestedAt: record.requestedAt,
        deadline: record.deadline,
        childRunIds: record.childRunIds,
      });
    }
    if (record.kind === "request") {
      yield* tx.upsertRequest({
        runId: record.runId,
        requestId: record.requestId,
        status: "pending",
        questions: record.questions,
        requestedAt: record.requestedAt,
        deadline: record.deadline,
      });
    }
    if (record.kind === "state" && isTerminalLifecycle(record.status)) {
      yield* writeSettles(tx, record);
    }

    const status: RunLifecycle =
      record.kind === "state"
        ? record.status
        : Option.match(current, {
            onNone: () => "running" as const,
            onSome: (row) => row.status,
          });
    const row = baseRow(record, status, current);
    yield* tx.upsertRun(
      record.kind === "controlApplied" ? { ...row, appliedControl: record.controlId } : row,
    );
    if (record.kind === "controlApplied") {
      // The outbox row and the run's applied cursor advance in the same transaction.
      yield* tx.markControlApplied(record.controlId, record.at);
      // A settle delivery closes the settle row it was owed to, in the same transaction.
      const settled = settleRefOf(record.requestId);
      if (settled !== undefined) {
        yield* tx.markSettleDelivered(
          settled.settledRunId,
          settled.finishedSequence,
          record.runId,
          "applied",
          record.at,
        );
      }
    }
    yield* tx.setCursor(record.runId, record.sequence, record.at);
    return "applied" as const;
  });

/**
 * A park fact may share its sequence with the state record that made it: one
 * commit can write the parked task and the gate document it waits on, and both
 * belong to the same cursor position.
 */
const ridesTheCursor = (record: PublishedRecord): boolean =>
  record.kind === "gate" || record.kind === "request";

/** One attempt; a missing predecessor reports `gap` without writing anything. */
const attemptOnce = (
  plane: ControlPlane["Service"],
  record: PublishedRecord,
): Effect.Effect<FoldOutcome, ControlPlaneFailed> =>
  plane.transaction((tx) =>
    Effect.gen(function* () {
      const cursor = yield* tx.readCursor(record.runId);
      if (record.sequence < cursor) return "duplicate" as const;
      if (record.sequence === cursor && !ridesTheCursor(record)) return "duplicate" as const;
      if (record.sequence > cursor + 1) return "gap" as const;
      return yield* fold(tx, record);
    }),
  );

export class Projection extends Context.Service<
  Projection,
  {
    readonly apply: (record: PublishedRecord) => Effect.Effect<FoldOutcome>;
    readonly applyBatch: (records: readonly PublishedRecord[]) => Effect.Effect<FoldOutcome>;
  }
>()("@ftrdotdev/pi-delegates/control/projection") {
  static readonly layer: Layer.Layer<Projection, never, ControlPlane | LogSinkService> =
    Layer.effect(
      Projection,
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const log = yield* LogSinkService;

        const settleGap = Effect.fnUntraced(function* (record: PublishedRecord, cursor: number) {
          log.write("warn", "projection.gap", {
            runId: record.runId,
            sequence: record.sequence,
            cursor,
            attempts: GAP_ATTEMPTS,
          });
          // One reconciliation read: the plane's rows are the recovery, not a silent skip.
          yield* plane.traceCount(record.runId);
          return "gap" as const;
        });

        const apply = Effect.fn("Projection.apply")(function* (record: PublishedRecord) {
          const cursorOf = plane
            .run(record.runId)
            .pipe(
              Effect.map((row) =>
                Option.match(row, { onNone: () => 0, onSome: (r) => r.feedCursor }),
              ),
            );
          let cursor = yield* cursorOf;
          let outcome = yield* attemptOnce(plane, record);
          for (let attempt = 1; attempt < GAP_ATTEMPTS && outcome === "gap"; attempt += 1) {
            // The delay comes from the Effect Clock, so TestClock proves it.
            yield* Effect.sleep(Duration.millis(GAP_RETRY_MS));
            cursor = yield* cursorOf;
            outcome = yield* attemptOnce(plane, record);
          }
          return outcome === "gap" ? yield* settleGap(record, cursor) : outcome;
        });

        const applyBatch = Effect.fn("Projection.applyBatch")(function* (
          records: readonly PublishedRecord[],
        ) {
          let outcome: FoldOutcome = "applied";
          for (const record of records) {
            const next = yield* apply(record);
            if (next === "gap") return "gap" as const;
            if (next !== "applied") outcome = next;
          }
          return outcome;
        });

        return Projection.of({
          apply: Effect.fn("Projection.apply")((record) => apply(record).pipe(Effect.orDie)),
          applyBatch: Effect.fn("Projection.applyBatch")((records) =>
            applyBatch(records).pipe(Effect.orDie),
          ),
        });
      }),
    );

  static layerTest(handler: Projection["Service"]): Layer.Layer<Projection> {
    return Layer.succeed(Projection, handler);
  }
}
