import {
  Array as EffectArray,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Result,
  Schema,
  Stream,
} from "effect";
import { ClockService } from "./clock.ts";
import type { ControlRow } from "../control/schema.ts";
import { ControlPlane } from "../control/plane.ts";
import { LogSinkService } from "./log.ts";
import { ControlMessage } from "../transport/contract.ts";

/**
 * Durable downward control: every message is a `control_outbox` row written
 * before it is queued, the child applies it and publishes a control-applied
 * record, and a waiting action resolves on that record or on the ack deadline.
 * A dropped connection leaves the row pending; a reconnect resumes after the
 * child's applied cursor; a repeat is idempotent by request id.
 */

export type ControlId = number;

/** A message before the outbox assigns its row id. */
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
export type ControlDraft = WithoutId<ControlMessage>;

export type AppliedOutcome = "applied" | "duplicate";

/** The queue refused the message; the two buffered rows keep their order. */
export interface OutboxRefused {
  readonly code: "full" | "closed";
  readonly detail: string;
}

export class OutboxClosed extends Schema.TaggedError<
  OutboxClosed,
  { readonly brand: unique symbol }
>()("OutboxClosed", { cause: Schema.Defect() }) {}

export class Unacknowledged extends Schema.TaggedError<
  Unacknowledged,
  { readonly brand: unique symbol }
>()("Unacknowledged", { id: Schema.Finite }) {}

export interface ControlApplied {
  readonly id: ControlId;
  readonly requestId: string;
}

export type PendingControl = ControlRow;

/** The ack wait polls the row on the Clock, so TestClock proves the deadline. */
export const ACK_POLL_MS = 25;

const messageOf = (row: ControlRow): Option.Option<ControlMessage> => {
  const parsed = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(row.payload);
  if (Result.isFailure(parsed)) return Option.none();
  if (typeof parsed.success !== "object" || parsed.success === null) return Option.none();
  const decoded = Schema.decodeResult(ControlMessage)({
    ...(parsed.success as Record<string, unknown>),
    id: row.id,
  } as unknown as ControlMessage);
  return Result.isFailure(decoded) ? Option.none() : Option.some(decoded.success);
};

const encodeDraft = (draft: ControlDraft): Effect.Effect<string> =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(draft).pipe(Effect.orDie);

export class ControlOutbox extends Context.Service<
  ControlOutbox,
  {
    readonly enqueue: (
      draft: ControlDraft,
    ) => Effect.Effect<Result.Result<ControlId, OutboxRefused>>;
    readonly stream: (
      runId: string,
      from: ControlId,
    ) => Stream.Stream<ControlMessage, OutboxClosed>;
    readonly markApplied: (id: ControlId) => Effect.Effect<AppliedOutcome>;
    readonly await: (id: ControlId) => Effect.Effect<Result.Result<ControlApplied, Unacknowledged>>;
    readonly pending: Effect.Effect<readonly PendingControl[]>;
  }
>()("@ftrdotdev/pi-delegates/runtime/outbox/ControlOutbox") {
  static layer(options: {
    readonly feedDepth: number;
    readonly ackTimeoutMs: number;
  }): Layer.Layer<ControlOutbox, never, ControlPlane | LogSinkService | ClockService> {
    return Layer.effect(
      ControlOutbox,
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const log = yield* LogSinkService;
        const now = yield* ClockService;
        const live = yield* PubSub.unbounded<ControlMessage>();

        const enqueue = Effect.fn("ControlOutbox.enqueue")(function* (draft: ControlDraft) {
          const buffered = yield* plane.countPendingControls(draft.runId).pipe(Effect.orDie);
          if (buffered >= options.feedDepth) {
            return Result.fail<OutboxRefused>({
              code: "full",
              detail: `run ${draft.runId} has ${buffered} undelivered control rows`,
            });
          }
          const payload = yield* encodeDraft(draft);
          const at = now();
          const id = yield* plane
            .enqueueControl({
              runId: draft.runId,
              kind: draft.kind,
              payload,
              requestId: draft.requestId,
              createdAt: at,
            })
            .pipe(Effect.orDie);
          yield* PubSub.publish(live, { ...draft, id } as ControlMessage);
          return Result.succeed(id);
        });

        const stream = (
          runId: string,
          from: ControlId,
        ): Stream.Stream<ControlMessage, OutboxClosed> =>
          Stream.unwrap(
            Effect.gen(function* () {
              // Subscribe before the replay read: a message enqueued between the
              // read and a later subscription would otherwise fall into the gap.
              // `Stream.unwrap` provides the stream's scope, so the subscription
              // is released when the stream ends.
              const subscription = yield* PubSub.subscribe(live);
              const rows = yield* plane.pendingControls(runId, from).pipe(Effect.orDie);
              const replayed = EffectArray.flatMap(rows, (row) =>
                Option.match(messageOf(row), {
                  onNone: () => [],
                  onSome: (message) => [message],
                }),
              );
              const last = rows.at(-1)?.id ?? from;
              const liveAfter = Stream.fromSubscription(subscription).pipe(
                Stream.filter(
                  (message) => message.runId === runId && message.id > Math.max(from, last),
                ),
              );
              return Stream.concat(Stream.fromIterable(replayed), liveAfter);
            }),
          );

        const markApplied = Effect.fn("ControlOutbox.markApplied")(function* (id: ControlId) {
          const changed = yield* plane.markControlApplied(id, now()).pipe(Effect.orDie);
          return changed ? ("applied" as const) : ("duplicate" as const);
        });

        const awaitApplied = Effect.fn("ControlOutbox.await")(function* (id: ControlId) {
          const wait = Effect.gen(function* () {
            while (true) {
              const row = yield* plane.controlRow(id).pipe(Effect.orDie);
              if (Option.isSome(row) && row.value.appliedAt !== undefined) return row.value;
              yield* Effect.sleep(Duration.millis(ACK_POLL_MS));
            }
          });
          const found = yield* wait.pipe(
            Effect.timeoutOption(Duration.millis(options.ackTimeoutMs)),
          );
          return yield* Option.match(found, {
            onNone: () =>
              Effect.sync(() => {
                log.write("warn", "control.unacked", { controlId: id });
                return Result.fail<Unacknowledged>(Unacknowledged.make({ id }));
              }),
            onSome: (row) =>
              Effect.succeed<Result.Result<ControlApplied, Unacknowledged>>(
                Result.succeed({ id: row.id, requestId: row.requestId }),
              ),
          });
        });

        const pending = plane.allPendingControls().pipe(Effect.orDie);

        return ControlOutbox.of({
          enqueue,
          stream,
          markApplied,
          await: awaitApplied,
          pending,
        });
      }),
    );
  }

  static layerTest(handler: ControlOutbox["Service"]): Layer.Layer<ControlOutbox> {
    return Layer.succeed(ControlOutbox, handler);
  }
}
