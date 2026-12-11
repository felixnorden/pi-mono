import { Context, Effect, Layer, Option, PubSub, Stream } from "effect";
import type { RunResult } from "../domain/run-records.ts";
import { LogSinkService } from "./log.ts";

/**
 * The host capability broker. A child never calls the host directly: it asks
 * the supervisor, and the broker is the one place a host notice or a parent
 * message is posted. In this slice its only member is the settle notice; the
 * parent message arrives with the settle bus.
 */

export interface SettleNotice {
  readonly runId: string;
  readonly sequence: number;
  readonly outcome: RunResult;
}

/** What a test reads after a settle notice is posted. */
export interface BrokerRecorder {
  readonly notices: SettleNotice[];
}

export const brokerRecorder = (): BrokerRecorder => ({ notices: [] });

export class Broker extends Context.Service<
  Broker,
  {
    readonly notifySettled: (notice: SettleNotice) => Effect.Effect<void>;
    /** Resolves when the named run settles; it never times out on its own. */
    readonly waitSettled: (runId: string) => Effect.Effect<SettleNotice>;
  }
>()("@ftrdotdev/pi-delegates/runtime/broker") {
  /** Production: one log line per settle; the parent message lands in Slice 4. */
  static readonly layer: Layer.Layer<Broker, never, LogSinkService> = Layer.effect(
    Broker,
    Effect.gen(function* () {
      const sink = yield* LogSinkService;
      const hub = yield* PubSub.unbounded<SettleNotice>();
      return Broker.of({
        notifySettled: Effect.fn("Broker.notifySettled")((notice: SettleNotice) =>
          Effect.gen(function* () {
            sink.write("info", "run.settled", {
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
      });
    }),
  );

  /** A recording broker for a router test. */
  static layerTest(recorder: BrokerRecorder = brokerRecorder()): Layer.Layer<Broker> {
    return Layer.succeed(
      Broker,
      Broker.of({
        notifySettled: Effect.fn("Broker.notifySettledTest")((notice: SettleNotice) =>
          Effect.sync(() => {
            recorder.notices.push(notice);
          }),
        ),
        waitSettled: Effect.fn("Broker.waitSettledTest")(() => Effect.never),
      }),
    );
  }
}
