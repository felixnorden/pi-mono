import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { RetryAttemptFailed, retryEffect, retryPromise } from "./retry.ts";

/** Succeed on the third attempt; fail with the attempt number before that. */
const succeedOnThird = (state: { attempts: number }): Effect.Effect<string, string> =>
  Effect.gen(function* () {
    state.attempts += 1;
    if (state.attempts < 3) return yield* Effect.fail(`attempt ${state.attempts}`);
    return "ok";
  });

/** Always fail, so the last attempt's message is observable. */
const alwaysFails = (state: { attempts: number }): Effect.Effect<string, string> =>
  Effect.gen(function* () {
    state.attempts += 1;
    return yield* Effect.fail(`attempt ${state.attempts}`);
  });

it.effect("retries on the test clock until an attempt succeeds", () =>
  Effect.gen(function* () {
    const state = { attempts: 0 };
    const fiber = yield* Effect.forkChild(
      retryEffect(succeedOnThird(state), { attempts: 3, everyMs: 1_000 }),
    );

    // The first attempt runs at once; the two delays come from the test clock.
    yield* TestClock.adjust(2_000);
    const value = yield* Fiber.join(fiber);

    assert.strictEqual(value, "ok");
    assert.strictEqual(state.attempts, 3);
  }),
);

it.effect("propagates the last failure when the attempts run out", () =>
  Effect.gen(function* () {
    const state = { attempts: 0 };
    const fiber = yield* Effect.forkChild(
      retryEffect(alwaysFails(state), { attempts: 2, everyMs: 1_000 }).pipe(Effect.flip),
    );
    yield* TestClock.adjust(1_000);
    const error = yield* Fiber.join(fiber);

    assert.strictEqual(state.attempts, 2);
    assert.strictEqual(error, "attempt 2");
  }),
);

it.effect("runs once when the policy allows a single attempt", () =>
  Effect.gen(function* () {
    const state = { attempts: 0 };
    const error = yield* Effect.flip(
      retryEffect(alwaysFails(state), { attempts: 1, everyMs: 1_000 }),
    );

    assert.strictEqual(state.attempts, 1);
    assert.strictEqual(error, "attempt 1");
  }),
);

const rejected = (state: { attempts: number }): Promise<string> => {
  state.attempts += 1;
  return state.attempts < 3
    ? Promise.reject(new Error(`attempt ${state.attempts}`))
    : Promise.resolve("ok");
};

it.effect("retries a rejected promise on the test clock", () =>
  Effect.gen(function* () {
    const state = { attempts: 0 };
    const fiber = yield* Effect.forkChild(
      retryPromise(() => rejected(state), { attempts: 3, everyMs: 1_000 }),
    );
    yield* TestClock.adjust(2_000);
    const value = yield* Fiber.join(fiber);

    assert.strictEqual(value, "ok");
    assert.strictEqual(state.attempts, 3);
  }),
);

it.effect("a promise that keeps rejecting fails with its own error", () =>
  Effect.gen(function* () {
    const state = { attempts: 0 };
    const fiber = yield* Effect.forkChild(
      retryPromise(() => rejected(state), { attempts: 2, everyMs: 1_000 }).pipe(Effect.flip),
    );
    yield* TestClock.adjust(1_000);
    const error = yield* Fiber.join(fiber);

    assert.ok(Schema.is(RetryAttemptFailed)(error));
    assert.ok(error.cause instanceof Error);
    assert.strictEqual(error.cause.message, "attempt 2");
    assert.strictEqual(state.attempts, 2);
  }),
);
