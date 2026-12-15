// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  SessionLifecycleService,
  SessionLifecycleServiceTestLayer,
  SessionLifecycleServiceLayer,
} from "./session-lifecycle.ts";

// ---------------------------------------------------------------------------
// SessionLifecycleService — the generation counter resolved from the layer
// graph. Same behaviour as the plain class (session-lifecycle.test.ts), plus
// one instance per layer build.
// ---------------------------------------------------------------------------

it.effect("starting a session advances the current generation", () =>
  Effect.gen(function* () {
    // Arrange
    const lifecycle = yield* SessionLifecycleService;

    // Act
    lifecycle.start();

    // Assert
    assert.strictEqual(lifecycle.currentGeneration(), 1);
  }).pipe(Effect.provide(SessionLifecycleServiceTestLayer)),
);

it.effect("a generation captured before a restart is no longer current", () =>
  Effect.gen(function* () {
    // Arrange
    const lifecycle = yield* SessionLifecycleService;
    lifecycle.start();
    const generation = lifecycle.currentGeneration();

    // Act
    lifecycle.start();

    // Assert
    assert.strictEqual(lifecycle.isCurrent(generation), false);
    assert.strictEqual(lifecycle.isCurrent(lifecycle.currentGeneration()), true);
    assert.strictEqual(lifecycle.isCurrent(), true);
  }).pipe(Effect.provide(SessionLifecycleServiceTestLayer)),
);

it.effect("shutdown makes every generation stale, including the current one", () =>
  Effect.gen(function* () {
    // Arrange
    const lifecycle = yield* SessionLifecycleService;
    lifecycle.start();

    // Act
    lifecycle.shutdown();

    // Assert
    assert.strictEqual(lifecycle.isCurrent(), false);
    assert.strictEqual(lifecycle.isCurrent(lifecycle.currentGeneration()), false);
    assert.strictEqual(lifecycle.currentGeneration(), 1);
  }).pipe(Effect.provide(SessionLifecycleServiceTestLayer)),
);

it.effect("a restart after shutdown is current again", () =>
  Effect.gen(function* () {
    // Arrange
    const lifecycle = yield* SessionLifecycleService;
    lifecycle.start();
    lifecycle.shutdown();

    // Act
    lifecycle.start();

    // Assert
    assert.strictEqual(lifecycle.isCurrent(), true);
    assert.strictEqual(lifecycle.currentGeneration(), 2);
  }).pipe(Effect.provide(SessionLifecycleServiceTestLayer)),
);

it.effect("two layer builds have independent counters", () =>
  Effect.gen(function* () {
    // Arrange: one build advances twice.
    const first = yield* Effect.service(SessionLifecycleService).pipe(
      Effect.provide(SessionLifecycleServiceLayer),
    );
    first.start();
    first.start();

    // Act: a second layer build sees its own counter.
    const second = yield* Effect.service(SessionLifecycleService).pipe(
      Effect.provide(SessionLifecycleServiceLayer),
    );

    // Assert
    assert.strictEqual(first.currentGeneration(), 2);
    assert.strictEqual(second.currentGeneration(), 0);
    assert.strictEqual(second.isCurrent(), true);
  }),
);
