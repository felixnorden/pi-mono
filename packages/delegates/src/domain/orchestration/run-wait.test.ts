/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import type { SessionRuntime } from "../../runtime/session.ts";
import type { Timers } from "../../runtime/clock.ts";
import { fakeDocRuntime } from "../../../test-support/fake-doc-runtime.ts";
import { textFor } from "./launch.ts";
import { ATTENTION_BACKSTOP_MS, ATTENTION_RETRY_MS, waitForRun, waitForTask } from "./run-wait.ts";
import { READ_ATTEMPTS, READ_RETRY_MS } from "../../runtime/retry.ts";
import { gateKey } from "./gates.ts";
import type { RequestIndexRow } from "./requests.ts";
import type { RunView } from "../view.ts";
import { Array as EffectArray } from "effect";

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
        if (signal?.aborted ?? false) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    retry: <A>(operation: () => Promise<A>): Promise<A> => operation(),
    harness: { waitForTask: () => new Promise(() => {}) },
  }) as unknown as SessionRuntime;

// oxlint-disable-next-line effecttsgo/global-timers -- a flush needs a real macrotask turn, and there is no fiber to yield
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const requestRow = (input: Partial<RequestIndexRow> = {}): RequestIndexRow => ({
  key: "12:c1",
  runId: "run:abc",
  requestId: "12:c1",
  requestedAt: 1_000,
  deadline: 2_000,
  status: "pending",
  ...input,
});

const waitingView = (input: Partial<RunView> = {}): RunView => ({
  runId: "run:abc",
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: 7,
  status: "waiting",
  answer: null,
  durationMs: null,
  children: [],
  missing: [],
  gates: [],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: null,
  failure: null,
  ...input,
});

const emptyIndexes = {
  "delegates.gate-index": { keys: [] },
  "delegates.request-index": { rows: [] },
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

it("a waiting parent returns on the commit, not on a poll", async () => {
  const fake = fakeDocRuntime({ now: () => 1_500, docs: emptyIndexes });
  const pending = waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  );
  await flush();
  fake.commitDoc("delegates.request-index", { rows: [requestRow()] });

  assert.strictEqual(await pending, "request");
  assert.ok(
    !fake.delays().includes(50),
    EffectArray.join(EffectArray.map(fake.delays(), String), ","),
  );
  assert.strictEqual(
    textFor(waitingView({ requests: ["12:c1"] })),
    "Run run:abc waits for request 12:c1.",
  );
});

it("a spurious advance re-checks instead of returning", async () => {
  const fake = fakeDocRuntime({ now: () => 1_500, docs: emptyIndexes });
  let outcome: string | undefined;
  const pending = waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  ).then((value) => {
    outcome = value;
    return value;
  });
  await flush();
  const other = requestRow({ key: "12:c2", requestId: "12:c2", runId: "run:other" });
  fake.commitDoc("delegates.request-index", { rows: [other] });
  await flush();
  assert.strictEqual(outcome, undefined);
  fake.commitDoc("delegates.request-index", { rows: [other, requestRow()] });

  assert.strictEqual(await pending, "request");
});

it("the backstop re-checks after a missed push", async () => {
  const fake = fakeDocRuntime({ now: () => 1_500, docs: emptyIndexes });
  const pending = waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 60_000 },
  );
  await flush();
  // A commit whose push is lost: the document moves and no observer hears it.
  fake.setDoc("delegates.request-index", { rows: [requestRow()] });
  fake.fireDelay(ATTENTION_BACKSTOP_MS);

  assert.strictEqual(await pending, "request");
});

it("an absent index attaches on a retry, not a read loop", async () => {
  const fake = fakeDocRuntime({
    now: () => 1_500,
    docs: { "delegates.gate-index": { keys: [] } },
  });
  const pending = waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 60_000 },
  );
  await flush();
  fake.setDoc("delegates.request-index", { rows: [requestRow()] });
  fake.fireDelay(ATTENTION_RETRY_MS);

  assert.strictEqual(await pending, "request");
  assert.strictEqual(
    EffectArray.filter(fake.delays(), (delay) => delay === ATTENTION_RETRY_MS).length,
    1,
    EffectArray.join(EffectArray.map(fake.delays(), String), ","),
  );
  assert.ok(
    !fake.delays().includes(50),
    EffectArray.join(EffectArray.map(fake.delays(), String), ","),
  );
});

it("a failed check retries on its own policy before the backstop", async () => {
  const fake = fakeDocRuntime({ now: () => 1_500, docs: emptyIndexes });
  let failures = 1;
  const runtime = new Proxy(fake.runtime, {
    get(target, property) {
      if (property === "harness") {
        const harness = target.harness;
        return new Proxy(harness, {
          get(source, member) {
            if (member === "snapshot") {
              return (...args: readonly unknown[]) => {
                if (failures > 0) {
                  failures -= 1;
                  return Promise.reject(new Error("read failed"));
                }
                return (source.snapshot as (...rest: readonly unknown[]) => Promise<unknown>)(
                  ...args,
                );
              };
            }
            const value = Reflect.get(source, member, source) as unknown;
            return typeof value === "function" ? value.bind(source) : value;
          },
        });
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SessionRuntime;
  const pending = waitForRun(
    { runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  );
  await flush();

  assert.deepStrictEqual(fake.retries()[0], { attempts: READ_ATTEMPTS, everyMs: READ_RETRY_MS });
  assert.strictEqual(failures, 0);
  fake.commitDoc("delegates.request-index", { rows: [requestRow()] });

  assert.strictEqual(await pending, "request");
  // The backstop arms the only wall-clock timer; the retry owns its own wait.
  assert.deepStrictEqual(
    EffectArray.filter(fake.delays(), (delay) => delay !== ATTENTION_BACKSTOP_MS),
    [],
    EffectArray.join(EffectArray.map(fake.delays(), String), ","),
  );
});

it("a gate wakes the wait and stops the poll", async () => {
  const key = gateKey("run:abc", "approve-deploy");
  const fake = fakeDocRuntime({
    now: () => 1_500,
    docs: {
      "delegates.gate-index": { keys: [] },
      "delegates.request-index": { rows: [] },
      [`delegates.gate:${key}`]: {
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
      },
    },
  });
  const pending = waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  );
  await flush();
  fake.commitDoc("delegates.gate-index", { keys: [key] });

  assert.strictEqual(await pending, "gate");
  await flush();
  assert.deepStrictEqual([...fake.detaches].sort(), [
    "delegates.gate-index",
    "delegates.request-index",
  ]);
  assert.ok(
    !fake.delays().includes(50),
    EffectArray.join(EffectArray.map(fake.delays(), String), ","),
  );
});

it("a run waiting on a gate and a request names both", async () => {
  const key = gateKey("run:abc", "deploy");
  const fake = fakeDocRuntime({
    now: () => 1_500,
    docs: {
      "delegates.gate-index": { keys: [key] },
      "delegates.request-index": { rows: [requestRow()] },
      [`delegates.gate:${key}`]: {
        runId: "run:abc",
        gate: "deploy",
        status: "pending",
        tool: "bash",
        taskId: 7,
        taskIds: [7],
        childRunIds: ["run:abc"],
        requestedAt: 0,
        deadline: Number.MAX_SAFE_INTEGER,
        decision: null,
        decidedBy: null,
        reason: null,
      },
    },
  });
  const outcome = await waitForRun(
    { runtime: fake.runtime, timers: fake.timers },
    { runId: "run:abc", taskId: 7, waitMs: 5_000 },
  );

  assert.strictEqual(outcome, "gate");
  assert.strictEqual(
    textFor(waitingView({ gates: ["deploy"], requests: ["12:c1"] })),
    "Run run:abc waits for gate deploy and request 12:c1.",
  );
});
