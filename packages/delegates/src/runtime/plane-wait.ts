import { Duration, Effect, Option } from "effect";
import { ControlPlane } from "../control/plane.ts";
import { isTerminalLifecycle } from "../control/schema.ts";
import type { RunRow } from "../control/schema.ts";
import { Broker } from "./broker.ts";
import { ClockService } from "./clock.ts";

/**
 * The supervisor's launch wait: the plane is the source, a settle notice wakes
 * it early, and the poll is the backstop for a notice that never came. It never
 * contacts a child; a read of the row is the whole wait.
 */

/** The backstop interval; short enough that a lost notice costs one tick. */
export const PLANE_POLL_MS = 25;

export interface PlaneWaitOptions {
  readonly runId: string;
  readonly waitMs: number;
}

/** The last row read when the wait ends: terminal, the deadline, or the caller's abort. */
export const waitForPlane = (
  options: PlaneWaitOptions,
): Effect.Effect<Option.Option<RunRow>, never, ControlPlane | Broker | ClockService> =>
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const broker = yield* Broker;
    const { now: clock } = yield* ClockService;
    const deadline = clock() + options.waitMs;
    const read = plane.run(options.runId).pipe(Effect.orDie);

    let last = yield* read;
    while (!Option.exists(last, (row) => isTerminalLifecycle(row.status))) {
      if (clock() >= deadline) break;
      // One wake source per tick: the notice, or the poll when none arrives.
      yield* broker
        .waitSettled(options.runId)
        .pipe(Effect.timeoutOption(Duration.millis(PLANE_POLL_MS)));
      last = yield* read;
    }
    return last;
  });
