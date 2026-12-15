// The commit service requires the bridge, so each test provides both layers at
// its own boundary; there is no shared layer to hoist.
// oxlint-disable effecttsgo/strict-effect-provide
/* oxlint-disable effecttsgo/async-function -- the `HarnessCalls` and `Tx` doubles stand in for the Promise-shaped released port */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SessionFailed, type Tx } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Result, Schema } from "effect";
import { ProbeDoc } from "../../test-support/probe-doc.ts";
import { HarnessClosed, HarnessFailure, type HarnessCalls, DurableBridgeLayer } from "./bridge.ts";
import { CommitService, type Committer, TxService, CommitServiceLayer } from "./commit.ts";
import { operationContext } from "./context.ts";

const provideCommit = (calls: HarnessCalls) =>
  CommitServiceLayer.pipe(Layer.provide(DurableBridgeLayer(calls)));

/** The bridge double every commit crosses: it records the signal and runs the operation. */
const recordingCalls = (state: { signal: AbortSignal | undefined }): HarnessCalls => ({
  call: async (operation, signal) => {
    state.signal = signal;
    return operation(operationContext(signal));
  },
});

/** A released transaction with one document read, enough for the assertions here. */
const fakeTx = (marker = "tx"): Tx => ({ doc: async () => ({ marker }) }) as unknown as Tx;

it.effect(
  "a commit runs the callback's effect inside one released commit and returns its value",
  () => {
    const state: { signal: AbortSignal | undefined } = { signal: undefined };
    const committed = { marker: "tx" };
    let commits = 0;
    let forwarded: Context | undefined;
    let abortedDuringCommit: boolean | undefined;
    const committer: Committer = (change, context) => {
      commits += 1;
      forwarded = context;
      abortedDuringCommit = state.signal?.aborted;
      return Promise.resolve(change(fakeTx()));
    };
    return Effect.gen(function* () {
      const service = yield* CommitService;
      const value = yield* service.commit(committer, BACKGROUND_CONTEXT, (tx) => tx.doc(ProbeDoc));
      assert.deepStrictEqual(value as unknown, committed);
      assert.strictEqual(commits, 1);
      assert.strictEqual(forwarded, BACKGROUND_CONTEXT);
      assert.ok(state.signal instanceof AbortSignal);
      assert.strictEqual(abortedDuringCommit, false);
    }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
  },
);

it.effect("the transaction service is provided for the call and never outlives it", () => {
  const state: { signal: AbortSignal | undefined } = { signal: undefined };
  const first = fakeTx("first");
  const second = fakeTx("second");
  let handed = 0;
  const committer: Committer = (change) => {
    handed += 1;
    return Promise.resolve(change(handed === 1 ? first : second));
  };
  return Effect.gen(function* () {
    const service = yield* CommitService;
    const one = yield* service.commit(committer, BACKGROUND_CONTEXT, () => TxService);
    const two = yield* service.commit(committer, BACKGROUND_CONTEXT, () => TxService);
    assert.notStrictEqual(one, two);
    const firstDoc = yield* one.doc(ProbeDoc);
    const secondDoc = yield* two.doc(ProbeDoc);
    assert.deepStrictEqual(firstDoc, { marker: "first" } as never);
    assert.deepStrictEqual(secondDoc, { marker: "second" } as never);
  }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
});

it.effect("a typed failure crosses the transaction as the same value", () => {
  const state: { signal: AbortSignal | undefined } = { signal: undefined };
  const committer: Committer = (change) => Promise.resolve(change(fakeTx()));
  const raised = HarnessFailure.make({ reason: "refused", cause: new Error("refused") });
  return Effect.gen(function* () {
    const service = yield* CommitService;
    const failure = yield* service
      .commit(committer, BACKGROUND_CONTEXT, () => Effect.fail(raised))
      .pipe(Effect.flip);
    assert.strictEqual(failure, raised);
  }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
});

it.effect("a defect inside a callback crosses as the same defect", () => {
  const state: { signal: AbortSignal | undefined } = { signal: undefined };
  const committer: Committer = (change) => Promise.resolve(change(fakeTx()));
  const boom = new Error("boom");
  return Effect.gen(function* () {
    const service = yield* CommitService;
    const exit = yield* Effect.exit(
      service.commit(committer, BACKGROUND_CONTEXT, () => Effect.die(boom)),
    );
    assert.ok(Exit.isFailure(exit));
    const found = exit.cause.pipe(Cause.findDefect);
    assert.strictEqual(Result.getOrThrow(found), boom);
  }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
});

it.effect("a fatal committer rejection arrives as HarnessClosed", () => {
  const state: { signal: AbortSignal | undefined } = { signal: undefined };
  const fatal: Committer = () => Promise.reject(new SessionFailed(new Error("disk gone")));
  return Effect.gen(function* () {
    const service = yield* CommitService;
    const closed = yield* service
      .commit(fatal, BACKGROUND_CONTEXT, () => Effect.void)
      .pipe(Effect.flip);
    assert.ok(Schema.is(HarnessClosed)(closed));
    assert.strictEqual(closed.reason, "disk gone");
  }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
});

it.effect("a non-fatal committer rejection arrives as HarnessFailure", () => {
  const state: { signal: AbortSignal | undefined } = { signal: undefined };
  const ordinary: Committer = () => Promise.reject(new Error("nope"));
  return Effect.gen(function* () {
    const service = yield* CommitService;
    const failed = yield* service
      .commit(ordinary, BACKGROUND_CONTEXT, () => Effect.void)
      .pipe(Effect.flip);
    assert.ok(Schema.is(HarnessFailure)(failed));
    assert.strictEqual(failed.reason, "nope");
  }).pipe(Effect.provide(provideCommit(recordingCalls(state))));
});
