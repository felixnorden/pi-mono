import {
  Array as EffectArray,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { ControlPlane } from "../control/plane.ts";
import { isTerminalLifecycle, settleRequestId, type SettleRow } from "../control/schema.ts";
import { runResultOf, type RunResult } from "../domain/run-records.ts";
import { isTerminalStatus, type RunView } from "../domain/view.ts";
import { Children } from "./children.ts";
import { ClockService } from "./clock.ts";
import { LogSinkService } from "./log.ts";
import { ControlOutbox } from "./outbox.ts";
import { RunRouter } from "./router.ts";

/**
 * The settle fact as one bus. A finished run is announced once, a host waiter
 * parked on it wakes, and the delivery pass owes the run that launched it one
 * control message: enqueued while the recipient is live, marked delivered when
 * the recipient is gone or already terminal. A workflow's scripted wait parks on
 * its sibling's settle, so the parent is the only recipient there is. The
 * plane's row is the backstop, so a missed announcement costs a wake and never
 * the fact.
 */

/** The waiter's poll; the wait's deadline and this delay both run on the Clock. */
export const SETTLE_POLL_MS = 25;

/** One finished run, as the supervisor announces it. */
export interface SettleAnnouncement {
  readonly runId: string;
  readonly sequence: number;
  readonly outcome: RunResult;
}

/** What a parked waiter learns: the settled outcome, or that its deadline came first. */
export type SettleWait =
  | { readonly status: "settled"; readonly outcome: RunResult }
  | { readonly status: "timeout" };

/** The run's outcome as a value; a row the package cannot read is a failure with its own text. */
const outcomeOf = (row: SettleRow): RunResult => {
  const decoded = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(row.outcome);
  return (
    Option.match(decoded, {
      onNone: () => undefined,
      onSome: (value) => runResultOf(value),
    }) ?? { status: "failed", diagnostic: row.outcome }
  );
};

/** The result a terminal run row already holds, for a waiter that missed the announcement. */
const outcomeOfView = (view: RunView): RunResult => {
  switch (view.status) {
    case "answered":
      return { status: "answered", answer: view.answer ?? "" };
    case "failed":
      return { status: "failed", diagnostic: view.diagnostic ?? "" };
    case "denied":
      return {
        status: "denied",
        ...(view.diagnostic === null ? {} : { diagnostic: view.diagnostic }),
      };
    case "stopped":
      return { status: "stopped" };
    case "queued":
    case "running":
    case "waiting":
      return { status: "failed", diagnostic: `run ${view.runId} is ${view.status}` };
  }
};

export class SettleBus extends Context.Service<
  SettleBus,
  {
    /** `false` when this `(runId, sequence)` was already announced. */
    readonly announce: (announcement: SettleAnnouncement) => Effect.Effect<boolean>;
    /** Polls for the announcement or the run's terminal row, until the deadline. */
    readonly wait: (waiter: {
      readonly runId: string;
      readonly waitMs: number;
    }) => Effect.Effect<SettleWait>;
    /** One delivery pass, count of what it enqueued; the open runs it before the first turn. */
    readonly pass: Effect.Effect<number>;
    readonly pending: Effect.Effect<readonly SettleRow[]>;
  }
>()("@ftrdotdev/pi-delegates/runtime/settle-bus/SettleBus") {
  static layer: Layer.Layer<
    SettleBus,
    never,
    ControlPlane | Children | ControlOutbox | RunRouter | ClockService | LogSinkService
  > = Layer.effect(
    SettleBus,
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const children = yield* Children;
      const outbox = yield* ControlOutbox;
      const router = yield* RunRouter;
      const now = yield* ClockService;
      const log = yield* LogSinkService;
      const announced = yield* Ref.make(new Map<string, SettleAnnouncement>());

      /** One read of everything a waiter can resolve from, in the order it prefers them. */
      const settledNow = (runId: string): Effect.Effect<Option.Option<RunResult>> =>
        Effect.gen(function* () {
          const notice = (yield* Ref.get(announced)).get(runId);
          if (notice !== undefined) return Option.some(notice.outcome);
          const view = yield* router.read(runId);
          // A live row is not a settle fact: the wait must keep polling instead of
          // answering the `failed` outcome `outcomeOfView` names for a running run.
          return Option.match(view, {
            onNone: () => Option.none<RunResult>(),
            onSome: (value) =>
              isTerminalStatus(value.status)
                ? Option.some(outcomeOfView(value))
                : Option.none<RunResult>(),
          });
        });

      return SettleBus.of({
        announce: Effect.fn("SettleBus.announce")(function* (announcement: SettleAnnouncement) {
          return yield* Ref.modify(announced, (current) => {
            const previous = current.get(announcement.runId);
            if (previous !== undefined && previous.sequence === announcement.sequence) {
              return [false, current] as const;
            }
            return [true, new Map(current).set(announcement.runId, announcement)] as const;
          });
        }),

        wait: Effect.fn("SettleBus.wait")(function* (waiter: {
          readonly runId: string;
          readonly waitMs: number;
        }) {
          const poll = Effect.gen(function* () {
            // The poll delay is the Clock's, so TestClock proves the deadline without sleeping.
            while (true) {
              const settled = yield* settledNow(waiter.runId);
              if (Option.isSome(settled)) return settled.value;
              yield* Effect.sleep(Duration.millis(SETTLE_POLL_MS));
            }
          });
          const found = yield* poll.pipe(Effect.timeoutOption(Duration.millis(waiter.waitMs)));
          return yield* Option.match(found, {
            onNone: () => Effect.succeed<SettleWait>({ status: "timeout" as const }),
            onSome: (outcome) =>
              Effect.succeed<SettleWait>({ status: "settled" as const, outcome }),
          });
        }),

        pass: Effect.gen(function* () {
          const rows = yield* plane.undeliveredSettles().pipe(Effect.orDie);
          let enqueued = 0;
          const closed = new Map<string, string[]>();
          for (const row of rows) {
            const recipient = yield* plane.run(row.recipientRunId).pipe(Effect.orDie);
            if (Option.exists(recipient, (value) => isTerminalLifecycle(value.status))) {
              yield* plane
                .markSettleDelivered(
                  row.settledRunId,
                  row.finishedSequence,
                  row.recipientRunId,
                  "terminal_recipient",
                  now(),
                )
                .pipe(Effect.orDie);
              // The plane is the backstop, so this never loops.
              const listed = closed.get("terminal_recipient") ?? [];
              closed.set("terminal_recipient", [...listed, row.recipientRunId]);
              continue;
            }
            const live = yield* children.live(row.recipientRunId);
            if (!live) {
              yield* plane
                .markSettleDelivered(
                  row.settledRunId,
                  row.finishedSequence,
                  row.recipientRunId,
                  "projection_only",
                  now(),
                )
                .pipe(Effect.orDie);
              const listed = closed.get("projection_only") ?? [];
              closed.set("projection_only", [...listed, row.recipientRunId]);
              continue;
            }
            const queued = yield* outbox.enqueue({
              kind: "settle",
              runId: row.recipientRunId,
              requestId: settleRequestId(row.settledRunId, row.finishedSequence),
              settledRunId: row.settledRunId,
              sequence: row.finishedSequence,
              outcome: outcomeOf(row),
            });
            if (Result.isSuccess(queued)) enqueued += 1;
          }
          // One line per reason per pass: a workflow that settled first owes no message
          // to anyone, and a recipient with no child left is answered by the plane.
          for (const [reason, recipients] of closed) {
            log.write("info", "settle.skipped", {
              count: recipients.length,
              recipients: EffectArray.join(recipients, ","),
              reason,
            });
          }
          return enqueued;
        }),

        pending: plane.undeliveredSettles().pipe(Effect.orDie),
      });
    }),
  );

  /** A bus over handed-back answers, for a caller that owns neither the plane nor a child. */
  static layerTest(handler: SettleBus["Service"]): Layer.Layer<SettleBus> {
    return Layer.succeed(SettleBus, handler);
  }
}
