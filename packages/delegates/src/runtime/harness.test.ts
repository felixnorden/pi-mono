// Each test builds its own harness double and bridge, so the harness layer is
// provided at the test boundary; there is no shared layer to hoist.
// oxlint-disable effecttsgo/strict-effect-provide
/* oxlint-disable effecttsgo/async-function -- the `HarnessCalls` and `Harness` doubles stand in for the Promise-shaped released port */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type Harness,
  type HarnessInspection,
  SessionFailed,
  type Tx,
} from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { ProbeDoc } from "../../test-support/probe-doc.ts";
import { HarnessClosed, HarnessFailure, type HarnessCalls, DurableBridgeLayer } from "./bridge.ts";
import { operationContext } from "./context.ts";
import { DurableHarness, DurableHarnessLayer } from "./harness.ts";

/** The harness double a test needs; every other member is unused. */
const harnessDouble = (overrides: Record<string, unknown>): Harness =>
  overrides as unknown as Harness;

const provideHarness = (harness: Harness, calls: HarnessCalls) =>
  DurableHarnessLayer(harness).pipe(Layer.provide(DurableBridgeLayer(calls)));

it.effect("the harness service returns the harness value inside the effect", () => {
  let recorded: Context | undefined;
  const calls: HarnessCalls = {
    call: async (operation, signal) => {
      recorded = operationContext(signal);
      return operation(recorded);
    },
  };
  const harness = harnessDouble({ snapshot: async () => ({ counter: 1 }) });
  return Effect.gen(function* () {
    const service = yield* DurableHarness;
    const value = yield* service.snapshot(ProbeDoc);
    assert.deepStrictEqual(value as unknown, { counter: 1 });
    assert.ok(recorded?.abortSignal instanceof AbortSignal);
  }).pipe(Effect.provide(provideHarness(harness, calls)));
});

it.effect("a fatal rejection closes the service's channel as HarnessClosed", () => {
  const calls: HarnessCalls = {
    call: async () => {
      throw new SessionFailed(new Error("disk gone"));
    },
  };
  const harness = harnessDouble({ inspect: async () => ({}) });
  return Effect.gen(function* () {
    const service = yield* DurableHarness;
    const failure = yield* service.inspect.pipe(Effect.flip);
    assert.ok(Schema.is(HarnessClosed)(failure));
    assert.strictEqual(failure.reason, "disk gone");
  }).pipe(Effect.provide(provideHarness(harness, calls)));
});

it.effect("a non-fatal rejection is a HarnessFailure and the next read still runs", () => {
  let callCalls = 0;
  const cause = new Error("boom");
  const calls: HarnessCalls = {
    call: async (operation) => {
      callCalls += 1;
      if (callCalls === 1) throw cause;
      return operation(BACKGROUND_CONTEXT);
    },
  };
  const inspection = {} as unknown as HarnessInspection;
  const harness = harnessDouble({ inspect: async () => inspection });
  return Effect.gen(function* () {
    const service = yield* DurableHarness;
    const failure = yield* service.inspect.pipe(Effect.flip);
    assert.ok(Schema.is(HarnessFailure)(failure));
    assert.strictEqual(failure.cause, cause);
    const second = yield* service.inspect;
    assert.deepStrictEqual(second, inspection);
    assert.strictEqual(callCalls, 2);
  }).pipe(Effect.provide(provideHarness(harness, calls)));
});

it.effect("the borrowed committer stays bound to its harness", () => {
  // The `SessionImpl` shape: `commit` is a prototype method that reads `this`.
  const committed = { doc: "bound" } as unknown as Tx;
  class PrototypeHarness {
    private readonly marker = "bound";

    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T> {
      assert.strictEqual(this.marker, "bound");
      return Promise.resolve(change(committed));
    }
  }
  const harness = new PrototypeHarness() as unknown as Harness;
  const calls: HarnessCalls = { call: (operation) => operation(BACKGROUND_CONTEXT) };
  return Effect.gen(function* () {
    const service = yield* DurableHarness;
    const value = yield* Effect.promise(() => service.commit((tx) => tx, BACKGROUND_CONTEXT));
    assert.strictEqual(value, committed);
  }).pipe(Effect.provide(provideHarness(harness, calls)));
});
