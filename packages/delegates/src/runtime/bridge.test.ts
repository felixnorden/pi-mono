// Each test builds its own harness double, so the bridge layer is provided at
// the test boundary; there is no shared layer to hoist.
// oxlint-disable effecttsgo/strict-effect-provide
/* oxlint-disable effecttsgo/async-function -- the `HarnessCalls` double stands in for the Promise-shaped bridge port */
import type { Context } from "@earendil-works/chord/context";
import { assert, it } from "@effect/vitest";
import { SessionFailed } from "@earendil-works/pi-durable";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Deferred, Effect, Fiber, Schema, String as Str } from "effect";
import { sessionIdArbitrary, singleRequestArbitrary } from "../../test-support/arbitraries.ts";
import {
  DurableBridge,
  HarnessClosed,
  HarnessFailure,
  requestId,
  type HarnessCalls,
  DurableBridgeLayer,
} from "./bridge.ts";
import { operationContext } from "./context.ts";

it.effect("a bridged call returns the harness value inside the effect", () => {
  let recorded: Context | undefined;
  let abortedDuringCall: boolean | undefined;
  const calls: HarnessCalls = {
    call: async (operation, signal) => {
      recorded = operationContext(signal);
      abortedDuringCall = recorded.abortSignal?.aborted;
      return operation(recorded);
    },
  };
  return Effect.gen(function* () {
    const bridge = yield* DurableBridge;
    const value = yield* bridge.call(async () => 42);
    assert.strictEqual(value, 42);
    assert.ok(recorded?.abortSignal instanceof AbortSignal);
    assert.strictEqual(abortedDuringCall, false);
  }).pipe(Effect.provide(DurableBridgeLayer(calls)));
});

it.effect("interrupting the effect aborts the operation's signal once", () => {
  let aborts = 0;
  const entered = Deferred.makeUnsafe<void>();
  const calls: HarnessCalls = {
    call: <A>(_operation: (context: Context) => Promise<A>, signal?: AbortSignal) =>
      // oxlint-disable-next-line effecttsgo/new-promise -- the harness seam is a Promise API; the double resolves it on abort
      new Promise<A>((resolve) => {
        signal?.addEventListener("abort", () => {
          aborts += 1;
          resolve("aborted" as A);
        });
        Deferred.doneUnsafe(entered, Effect.void);
      }),
  };
  return Effect.gen(function* () {
    const bridge = yield* DurableBridge;
    const fiber = yield* bridge.call(() => Promise.resolve("")).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    assert.strictEqual(aborts, 1);
  }).pipe(Effect.provide(DurableBridgeLayer(calls)));
});

it.effect("a storage failure reports one closed state and short-circuits", () => {
  let callCalls = 0;
  const reported: unknown[] = [];
  const calls: HarnessCalls = {
    call: async () => {
      callCalls += 1;
      throw new SessionFailed(new Error("disk gone"));
    },
    report: (error) => reported.push(error),
  };
  return Effect.gen(function* () {
    const bridge = yield* DurableBridge;
    const first = yield* bridge.call(async () => 1).pipe(Effect.flip);
    assert.ok(Schema.is(HarnessClosed)(first));
    assert.strictEqual(first.reason, "disk gone");
    const closed = yield* bridge.closed;
    assert.strictEqual(closed?.reason, "disk gone");
    const second = yield* bridge.call(async () => 2).pipe(Effect.flip);
    assert.strictEqual(second.reason, "disk gone");
    assert.strictEqual(callCalls, 1);
    assert.strictEqual(reported.length, 1);
  }).pipe(Effect.provide(DurableBridgeLayer(calls)));
});

it.effect("a non-fatal rejection fails once and leaves the bridge open", () => {
  let callCalls = 0;
  const reported: unknown[] = [];
  const calls: HarnessCalls = {
    call: async () => {
      callCalls += 1;
      if (callCalls === 1) throw new Error("malformed operation");
      return 2 as never;
    },
    report: (error) => reported.push(error),
  };
  return Effect.gen(function* () {
    const bridge = yield* DurableBridge;
    const first = yield* bridge.call(async () => 1).pipe(Effect.flip);
    assert.ok(Schema.is(HarnessFailure)(first));
    assert.strictEqual(first.reason, "malformed operation");
    assert.ok(first.cause instanceof Error);
    const closed = yield* bridge.closed;
    assert.strictEqual(closed, undefined);
    const second = yield* bridge.call(async () => 2);
    assert.strictEqual(second, 2);
    assert.strictEqual(callCalls, 2);
    assert.strictEqual(reported.length, 0);
  }).pipe(Effect.provide(DurableBridgeLayer(calls)));
});

it("the same launch identity produces the same request id", () => {
  const request = { kind: "single", agent: "scout", task: "look around" };
  assert.strictEqual(requestId("s-1", request), requestId("s-1", request));
  assert.notStrictEqual(
    requestId("s-1", request),
    requestId("s-1", { ...request, agent: "builder" }),
  );
  assert.notStrictEqual(requestId("s-1", request), requestId("s-2", request));
  assert.match(requestId("s-1", request), /^run:s-1:[0-9a-f]{16}$/);
});

it.prop(
  "an identity is deterministic and session-scoped",
  { sessionId: sessionIdArbitrary, request: singleRequestArbitrary },
  ({ sessionId, request }) => {
    const first = requestId(sessionId, request);
    assert.strictEqual(first, requestId(sessionId, { ...request }));
    assert.notStrictEqual(first, requestId(`${sessionId}x`, request));
    if (request.task.length >= 4) assert.ok(!Str.includes(first, request.task), first);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
