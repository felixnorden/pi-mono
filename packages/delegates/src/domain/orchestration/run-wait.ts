import type { Context } from "@earendil-works/chord/context";
import type { SessionRuntime } from "../../runtime/session.ts";
import type { Timers } from "../../runtime/timers.ts";
import { pendingGates } from "./gates.ts";
import { taskId as toTaskId } from "../ids.ts";

export type WaitOutcome = "settled" | "timeout" | "aborted" | "gate";
export type TaskWaitOutcome = Exclude<WaitOutcome, "gate">;

export interface WaitDeps {
  readonly runtime: SessionRuntime;
  readonly timers: Timers;
}

export interface TaskWaitInput {
  readonly taskId: number;
  readonly waitMs: number;
  readonly signal?: AbortSignal;
}

export interface RunWaitInput extends TaskWaitInput {
  readonly runId: string;
}

/** The gate poll interval the launch and the control wait share. */
export const GATE_POLL_MS = 50;

interface Racer<A> {
  readonly promise: Promise<A>;
  cancel(): void;
}

const deadline = (timers: Timers, waitMs: number): Racer<"timeout"> => {
  let handle: unknown;
  const promise = new Promise<"timeout">((resolve) => {
    handle = timers.setTimeout(() => resolve("timeout"), waitMs);
  });
  return {
    promise,
    cancel: () => {
      if (handle !== undefined) timers.clearTimeout(handle);
    },
  };
};

const abortRacer = (signal: AbortSignal | undefined): Racer<"aborted"> => {
  if (signal === undefined) {
    return { promise: new Promise<"aborted">(() => {}), cancel: () => {} };
  }
  let listener: (() => void) | undefined;
  const promise = new Promise<"aborted">((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    listener = () => resolve("aborted");
    signal.addEventListener("abort", listener, { once: true });
  });
  return {
    promise,
    cancel: () => {
      if (listener !== undefined) signal.removeEventListener("abort", listener);
    },
  };
};

/** A cancellable sleep: `cancel` clears the timer and resolves `done`. */
const sleepUntilNextPoll = (timers: Timers, ms: number) => {
  let handle: unknown;
  let wake: (() => void) | undefined;
  let live = true;
  const done = new Promise<void>((resolve) => {
    const settle = (): void => {
      if (!live) return;
      live = false;
      resolve();
    };
    wake = settle;
    handle = timers.setTimeout(settle, ms);
  });
  return {
    done,
    cancel: () => {
      if (handle !== undefined) timers.clearTimeout(handle);
      wake?.();
    },
  };
};

/**
 * Polls the run's pending gates every `GATE_POLL_MS`. Only a found gate resolves
 * the racer; `cancel` stops the loop and leaves no armed timer.
 */
const gatePoll = (runtime: SessionRuntime, runId: string, timers: Timers): Racer<"gate"> => {
  let cancelled = false;
  let sleep: ReturnType<typeof sleepUntilNextPoll> | undefined;
  const promise = (async (): Promise<"gate"> => {
    while (!cancelled) {
      if ((await pendingGates(runtime, runId)).length > 0) return "gate";
      if (cancelled) break;
      sleep = sleepUntilNextPoll(timers, GATE_POLL_MS);
      await sleep.done;
      sleep = undefined;
    }
    // Cancelled: the race is already decided, so this racer must not settle it.
    return new Promise<never>(() => {});
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      sleep?.cancel();
    },
  };
};

const race = async <A extends WaitOutcome = never>(
  deps: WaitDeps,
  input: TaskWaitInput,
  extra?: Racer<A>,
): Promise<TaskWaitOutcome | A> => {
  const controller = new AbortController();
  const signal =
    input.signal === undefined
      ? controller.signal
      : AbortSignal.any([input.signal, controller.signal]);
  let decided = false;
  const harness = deps.runtime
    .run(
      (context: Context) => deps.runtime.harness.waitForTask(toTaskId(input.taskId), context),
      signal,
    )
    .then(
      (): "settled" => "settled",
      (error: unknown) => {
        // A cancelled wait is not a failure: the timeout, gate or abort racer decided.
        if (!decided && input.signal?.aborted !== true) throw error;
        return "settled" as const;
      },
    );
  const timer = deadline(deps.timers, input.waitMs);
  const abort = abortRacer(input.signal);
  const racers: Promise<TaskWaitOutcome | A>[] = [harness, timer.promise, abort.promise];
  if (extra !== undefined) racers.push(extra.promise);
  try {
    return await Promise.race(racers);
  } finally {
    decided = true;
    timer.cancel();
    abort.cancel();
    extra?.cancel();
    controller.abort();
  }
};

/** Waits for the task, the deadline or the caller's signal; a gate is not part of this wait. */
export const waitForTask = (deps: WaitDeps, input: TaskWaitInput): Promise<TaskWaitOutcome> =>
  race(deps, input);

/** Waits for the task, the deadline, the caller's signal or a pending gate. */
export const waitForRun = (deps: WaitDeps, input: RunWaitInput): Promise<WaitOutcome> =>
  race(deps, input, gatePoll(deps.runtime, input.runId, deps.timers));
