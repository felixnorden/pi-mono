import { Deferred, Effect, Exit } from "effect";
import type { Timers } from "../src/runtime/timers.ts";

export interface InspectorClock extends Timers {
  /** Delay of every armed timer, in arm order. */
  readonly delays: readonly number[];
  /** Timers armed right now. */
  readonly armed: number;
  /** The callback of the timer armed right now, for a teardown assertion. */
  readonly current: () => (() => void) | undefined;
  /** Resume the sleeping fiber, then yield until it has re-armed: one whole iteration. */
  readonly fire: Effect.Effect<void>;
}

/**
 * The repaint's timer as a double: every arm is recorded and completed by
 * `fire`, so no test sleeps on wall-clock time and no test polls. It is
 * injected into the owner only, because the harness arms timers of its own.
 */
export const inspectorClock = (): InspectorClock => {
  const delays: number[] = [];
  const timers = new Map<number, { readonly callback: () => void }>();
  let nextHandle = 1;
  let currentHandle: number | undefined;
  // Completed by the next arm: `fire` waits on it instead of polling.
  let nextArm = Deferred.makeUnsafe<void>();

  return {
    get delays() {
      return delays;
    },
    get armed() {
      return timers.size;
    },
    current: () => {
      if (currentHandle === undefined) return undefined;
      return timers.get(currentHandle)?.callback;
    },
    setTimeout: (callback, ms) => {
      const handle = nextHandle;
      nextHandle += 1;
      delays.push(ms);
      timers.set(handle, { callback });
      currentHandle = handle;
      const armedAgain = nextArm;
      nextArm = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(armedAgain, Exit.void);
      return handle;
    },
    clearTimeout: (handle) => {
      if (typeof handle === "number") timers.delete(handle);
      if (currentHandle === handle) currentHandle = undefined;
    },
    fire: Effect.gen(function* () {
      const handle = currentHandle;
      if (handle === undefined) return;
      const entry = timers.get(handle);
      if (entry === undefined) return;
      // Capture the next arm before resuming: the fiber may arm it at once.
      const rearmed = nextArm;
      currentHandle = undefined;
      timers.delete(handle);
      entry.callback();
      yield* Deferred.await(rearmed);
    }),
  };
};
