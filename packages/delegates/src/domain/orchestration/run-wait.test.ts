import assert from "node:assert/strict";
import { it } from "vitest";
import type { SessionRuntime } from "../../runtime/session.ts";
import { systemTimers, type Timers } from "../../runtime/timers.ts";
import { gateKey } from "./gates.ts";
import { waitForRun, waitForTask } from "./run-wait.ts";

const fakeTimers = () => {
  const armed = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = {
    setTimeout: (callback) => {
      const id = next;
      next += 1;
      armed.set(id, callback);
      return id;
    },
    clearTimeout: (handle) => {
      armed.delete(handle as number);
    },
  };
  return {
    timers,
    /** Fires every armed callback once, as an elapsed deadline would. */
    fire: () => {
      const callbacks = [...armed.values()];
      armed.clear();
      for (const callback of callbacks) callback();
    },
    size: () => armed.size,
  };
};

/** A runtime whose harness wait never settles and whose call rejects on abort. */
const neverRuntime = (state: { aborted: boolean }): SessionRuntime =>
  ({
    run: <A>(_operation: unknown, signal?: AbortSignal): Promise<A> =>
      new Promise<A>((_resolve, reject) => {
        const abort = () => {
          state.aborted = true;
          reject(new Error("aborted"));
        };
        if (signal?.aborted === true) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    harness: { waitForTask: () => new Promise(() => {}) },
  }) as unknown as SessionRuntime;

const gateRuntime = (gateAfter: number) => {
  let indexReads = 0;
  const key = gateKey("run:abc", "approve-deploy");
  const record = {
    runId: "run:abc",
    gate: "approve-deploy",
    status: "pending",
    tool: null,
    taskId: 7,
    taskIds: [7],
    childRunIds: ["run:abc"],
    requestedAt: 0,
    deadline: Number.MAX_SAFE_INTEGER,
    decision: null,
    decidedBy: null,
    reason: null,
  };
  const runtime = {
    snapshot: (token: { readonly definition: { readonly kind: string } }) => {
      if (token.definition.kind === "delegates.gate-index") {
        indexReads += 1;
        return Promise.resolve(indexReads > gateAfter ? { keys: [key] } : { keys: [] });
      }
      return Promise.resolve(record);
    },
    run: <A>(_operation: unknown, signal?: AbortSignal): Promise<A> =>
      new Promise<A>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    harness: { waitForTask: () => new Promise(() => {}) },
  };
  return { runtime: runtime as unknown as SessionRuntime, reads: () => indexReads };
};

it("a timeout returns and cancels the harness wait", async () => {
  const fake = fakeTimers();
  const state = { aborted: false };
  const pending = waitForTask(
    { runtime: neverRuntime(state), timers: fake.timers },
    {
      taskId: 7,
      waitMs: 1_000,
    },
  );
  fake.fire();

  assert.strictEqual(await pending, "timeout");
  assert.strictEqual(state.aborted, true);
  assert.strictEqual(fake.size(), 0);
});

it("the caller signal ends the wait as aborted", async () => {
  const fake = fakeTimers();
  const controller = new AbortController();
  const pending = waitForTask(
    { runtime: neverRuntime({ aborted: false }), timers: fake.timers },
    { taskId: 7, waitMs: 60_000, signal: controller.signal },
  );
  controller.abort();

  assert.strictEqual(await pending, "aborted");
  assert.strictEqual(fake.size(), 0);
});

it("a gate wakes the wait and stops the poll", async () => {
  const gates = gateRuntime(1);
  const outcome = await waitForRun(
    { runtime: gates.runtime, timers: systemTimers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  );

  assert.strictEqual(outcome, "gate");
  assert.strictEqual(gates.reads(), 2);
});
