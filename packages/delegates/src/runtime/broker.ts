import { Context, Effect, Layer, Option, PubSub, Ref, Schema, Stream } from "effect";
import type { RunResult } from "../domain/run-records.ts";
import { LogSinkService, type LogSink } from "./log.ts";

/**
 * The host capability broker. A child never calls the host directly: it asks
 * the supervisor, and the broker is the one place a host notice or a parent
 * message is posted. A host effect is a reaction: a refused call is logged
 * once and never fails the run.
 */

export interface SettleNotice {
  readonly runId: string;
  readonly sequence: number;
  readonly outcome: RunResult;
}

/** The park fact a notice names: one gate or one request of one run. */
export type ParkNotice =
  | { readonly kind: "gate"; readonly runId: string; readonly gate: string }
  | { readonly kind: "request"; readonly runId: string; readonly requestId: string };

export const PARK_NOTICE = {
  gate: (runId: string, gate: string): ParkNotice => ({ kind: "gate", runId, gate }),
  request: (runId: string, requestId: string): ParkNotice => ({
    kind: "request",
    runId,
    requestId,
  }),
};

/** What a test reads after a notice is posted. */
export interface BrokerRecorder {
  readonly notices: SettleNotice[];
  readonly parks: ParkNotice[];
}

export const brokerRecorder = (): BrokerRecorder => ({ notices: [], parks: [] });

/** A host capability refused the call; the broker logs it once and the run continues. */
export class HostCallFailed extends Schema.TaggedError<
  HostCallFailed,
  { readonly code: string; readonly cause: Schema.Defect }
>()("HostCallFailed", { code: Schema.String, cause: Schema.Defect() }) {}

/** The broker's host seam: one notice per parked run, and the settle notice. */
export interface BrokerOptions {
  readonly notify?: (message: string) => void;
  readonly log?: LogSink;
}

const parkKey = (notice: ParkNotice): string =>
  notice.kind === "gate"
    ? `gate:${notice.runId}:${notice.gate}`
    : `request:${notice.runId}:${notice.requestId}`;

const parkText = (notice: ParkNotice): string =>
  notice.kind === "gate"
    ? `Run ${notice.runId} waits for gate ${notice.gate}.`
    : `Run ${notice.runId} waits for request ${notice.requestId}.`;

export class Broker extends Context.Service<
  Broker,
  {
    readonly notifySettled: (notice: SettleNotice) => Effect.Effect<void>;
    /** Resolves when the named run settles; it never times out on its own. */
    readonly waitSettled: (runId: string) => Effect.Effect<SettleNotice>;
    /** One host notice per parked gate or request; a repeat posts nothing. */
    readonly announcePark: (notice: ParkNotice) => Effect.Effect<void>;
  }
>()("@ftrdotdev/pi-delegates/runtime/broker") {}
export const BrokerLayer = (
  options: BrokerOptions = {},
): Layer.Layer<Broker, never, LogSinkService> =>
  Layer.effect(
    Broker,
    Effect.gen(function* () {
      const sink = yield* LogSinkService;
      const log = options.log ?? sink;
      const hub = yield* PubSub.unbounded<SettleNotice>();
      const posted = yield* Ref.make(new Set<string>());

      return Broker.of({
        notifySettled: Effect.fn("Broker.notifySettled")((notice: SettleNotice) =>
          Effect.gen(function* () {
            log.write("info", "run.settled", {
              runId: notice.runId,
              sequence: notice.sequence,
              outcome: notice.outcome.status,
            });
            yield* PubSub.publish(hub, notice);
          }),
        ),
        waitSettled: Effect.fn("Broker.waitSettled")((runId: string) =>
          hub.pipe(
            PubSub.subscribe,
            Effect.map((subscription) =>
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((notice) => notice.runId === runId),
              ),
            ),
            Stream.unwrap,
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          ),
        ),
        announcePark: Effect.fn("Broker.announcePark")(function* (notice: ParkNotice) {
          const key = parkKey(notice);
          const fresh = yield* Ref.modify(posted, (keys) =>
            keys.has(key) ? [false, keys] : [true, new Set(keys).add(key)],
          );
          if (!fresh) return;
          if (options.notify === undefined) return;
          yield* Effect.try({
            try: () => options.notify?.(parkText(notice)),
            catch: (cause) => HostCallFailed.make({ code: "notify", cause }),
          }).pipe(
            Effect.catch((failure) =>
              Effect.sync(() => {
                log.write("warn", "host.call_failed", {
                  code: failure.code,
                  detail: String(failure.cause),
                });
              }),
            ),
          );
        }),
      });
    }),
  );

/** A recording broker for a router test. */
export const BrokerTestLayer = (recorder: BrokerRecorder = brokerRecorder()): Layer.Layer<Broker> =>
  Layer.succeed(
    Broker,
    Broker.of({
      notifySettled: Effect.fn("Broker.notifySettledTest")((notice: SettleNotice) =>
        Effect.sync(() => {
          recorder.notices.push(notice);
        }),
      ),
      waitSettled: Effect.fn("Broker.waitSettledTest")(() => Effect.never),
      announcePark: Effect.fn("Broker.announceParkTest")((notice: ParkNotice) =>
        Effect.sync(() => {
          recorder.parks.push(notice);
        }),
      ),
    }),
  );
