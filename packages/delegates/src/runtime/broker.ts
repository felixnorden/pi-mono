import { Context, Effect, Layer } from "effect";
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
  }
>()("@ftrdotdev/pi-delegates/runtime/broker") {
  /** Production: one log line per settle; the parent message lands in Slice 4. */
  static readonly layer: Layer.Layer<Broker, never, LogSinkService> = Layer.effect(
    Broker,
    Effect.gen(function* () {
      const sink = yield* LogSinkService;
      return Broker.of({
        notifySettled: Effect.fn("Broker.notifySettled")((notice: SettleNotice) => {
          sink.write("info", "run.settled", {
            runId: notice.runId,
            sequence: notice.sequence,
            outcome: notice.outcome.status,
          });
          return Effect.void;
        }),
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
      }),
    );
  }
}
