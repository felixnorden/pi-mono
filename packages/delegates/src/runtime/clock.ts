import { Context, Layer } from "effect";

/** Injectable timers, so orchestration tests never sleep on wall-clock time. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemTimers: Timers = {
  // oxlint-disable-next-line effecttsgo/global-timers -- this seam hands real timers to code outside Effect
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The session's clock: the host's `now`, shared by the domain and the harness. */
export class ClockService extends Context.Service<
  ClockService,
  {
    /** The host's `now`, as the one clock every seam reads. */
    readonly now: () => number;
  }
>()("@ftrdotdev/pi-delegates/runtime/clock/ClockService") {}
export const ClockServiceLayer = (now: () => number): Layer.Layer<ClockService> =>
  Layer.succeed(ClockService, { now });

/** The session's one timer source, shared by the harness and every wait. */
export class TimersService extends Context.Service<
  TimersService,
  {
    readonly setTimeout: (callback: () => void, ms: number) => unknown;
    readonly clearTimeout: (handle: unknown) => void;
  }
>()("@ftrdotdev/pi-delegates/runtime/clock/TimersService") {}
export const TimersServiceLayer = (timers: Timers): Layer.Layer<TimersService> =>
  Layer.succeed(TimersService, timers);
