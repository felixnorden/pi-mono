/* oxlint-disable effecttsgo/async-function, effecttsgo/new-promise, effecttsgo/prefer-effect-array -- the wait loop is the released promise seam, and one crossing reads its indexes through DurableHarness */
import type { Context } from "@earendil-works/chord/context";
import type { SessionRuntime } from "../../runtime/session.ts";
import type { Timers } from "../../runtime/clock.ts";
import { observeSessionDoc, type Detach } from "../../runtime/observe.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { errorFields } from "../../runtime/log.ts";
import { READ_ATTEMPTS, READ_RETRY_MS } from "../../runtime/retry.ts";
import { GateIndexDoc, pendingGates } from "./gates.ts";
import { RequestIndexDoc } from "./requests.ts";
import { taskId as toTaskId } from "../ids.ts";
import { Effect } from "effect";

export type WaitOutcome = "settled" | "timeout" | "aborted" | "gate" | "request";
export type TaskWaitOutcome = Exclude<WaitOutcome, "gate" | "request">;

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

/** One retry while an index is absent; a present index pushes its changes instead. */
export const ATTENTION_RETRY_MS = 1_000;
/** The backstop that guards a missed push, so a wait cannot reintroduce the long block. */
export const ATTENTION_BACKSTOP_MS = 5_000;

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

/**
 * One racer over both indexes. It attaches to the gate index and the request
 * index; an advance only records, and one check outside the sink resolves when
 * this run has a pending gate or request. A retry attaches again while an index
 * is absent, a failed check retries on `runtime.retry`, and a backstop
 * re-checks after a missed push. Only a found gate or request resolves the
 * racer; `cancel` clears both timers and detaches both observations.
 */
const attention = (
  runtime: SessionRuntime,
  runId: string,
  timers: Timers,
): Racer<"gate" | "request"> => {
  let cancelled = false;
  let settled = false;
  let generation = 0;
  let detachGates: Detach | undefined;
  let detachRequests: Detach | undefined;
  let retry: unknown;
  let backstop: unknown;
  let chain: Promise<void> = Promise.resolve();
  let resolveOutcome: ((outcome: "gate" | "request") => void) | undefined;
  const promise = new Promise<"gate" | "request">((resolve) => {
    resolveOutcome = resolve;
  });

  const log = (error: unknown): void => {
    runtime.log.write("warn", "wait.check_failed", errorFields(error));
  };

  const settle = (outcome: "gate" | "request"): void => {
    if (cancelled || settled) return;
    settled = true;
    resolveOutcome?.(outcome);
  };

  const check = (): Promise<void> => {
    /** One decision pass; a read that fails throws, so the retry re-runs the pass. */
    const evaluate = async (): Promise<void> => {
      if (cancelled || settled) return;
      const now = runtime.now();
      // One crossing: both indexes read through the harness service, not the promise accessor.
      const { waiting, gates } = await Effect.runPromise(
        Effect.gen(function* () {
          const harness = yield* DurableHarness;
          const index = yield* harness.snapshot(RequestIndexDoc);
          const pending = yield* pendingGates(runId);
          return {
            waiting: (index?.rows ?? []).some(
              (row) =>
                row.runId === runId &&
                row.status === "pending" &&
                (row.deadline <= 0 || now < row.deadline),
            ),
            gates: pending,
          };
        }).pipe(
          Effect.provideService(
            DurableHarness,
            DurableHarness.make(runtime.harness, runtime.bridge),
          ),
        ),
      );
      if (cancelled || settled) return;
      // A pending gate keeps precedence over a request, so approve/deny ordering is unchanged.
      if (gates.length > 0) settle("gate");
      else if (waiting) settle("request");
    };

    chain = chain
      .then(async () => {
        await runtime.retry(evaluate, { attempts: READ_ATTEMPTS, everyMs: READ_RETRY_MS });
      })
      .catch(log);
    return chain;
  };

  const armBackstop = (): void => {
    if (cancelled || settled || backstop !== undefined) return;
    backstop = timers.setTimeout(() => {
      backstop = undefined;
      void check().then(armBackstop);
    }, ATTENTION_BACKSTOP_MS);
  };

  const scheduleAttach = (): void => {
    if (cancelled || settled || retry !== undefined) return;
    retry = timers.setTimeout(() => {
      retry = undefined;
      void attach();
    }, ATTENTION_RETRY_MS);
  };

  const dropAll = (): void => {
    detachGates?.();
    detachGates = undefined;
    detachRequests?.();
    detachRequests = undefined;
  };

  const sinkFor = () => ({
    advance: () => {
      void check();
    },
    end: () => {
      if (cancelled) return;
      generation += 1;
      dropAll();
      scheduleAttach();
    },
  });

  const attach = async (): Promise<void> => {
    if (cancelled || settled) return;
    const mine = generation;
    let gates: Detach | undefined;
    let requests: Detach | undefined;
    try {
      gates = await observeSessionDoc(runtime, GateIndexDoc, sinkFor());
      requests = await observeSessionDoc(runtime, RequestIndexDoc, sinkFor());
    } catch (error) {
      log(error);
      gates?.();
      requests?.();
      scheduleAttach();
      return;
    }
    if (cancelled || settled || generation !== mine) {
      gates?.();
      requests?.();
      return;
    }
    if (gates === undefined || requests === undefined) {
      gates?.();
      requests?.();
      scheduleAttach();
      return;
    }
    detachGates = gates;
    detachRequests = requests;
  };

  const cancel = (): void => {
    cancelled = true;
    generation += 1;
    if (retry !== undefined) timers.clearTimeout(retry);
    retry = undefined;
    if (backstop !== undefined) timers.clearTimeout(backstop);
    backstop = undefined;
    dropAll();
  };

  void attach();
  armBackstop();
  return { promise, cancel };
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
        // A cancelled wait is not a failure: the timeout, gate, request or abort racer decided.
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

/** Waits for the task, the deadline, the caller's signal, a pending gate or a pending request. */
export const waitForRun = (deps: WaitDeps, input: RunWaitInput): Promise<WaitOutcome> =>
  race(deps, input, attention(deps.runtime, input.runId, deps.timers));
