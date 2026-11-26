import { assert, it } from "@effect/vitest";
import { SessionLifecycle } from "./session-lifecycle.ts";

// ---------------------------------------------------------------------------
// SessionLifecycle — characterisation of the pure generation counter.
// The class has no dependencies; these cases pin the behaviour the service
// wraps (D1), so the service conversion proves parity rather than existence.
// ---------------------------------------------------------------------------

it("starting a session advances the current generation", () => {
  // Arrange
  const lifecycle = new SessionLifecycle();

  // Act
  lifecycle.start();

  // Assert
  assert.strictEqual(lifecycle.currentGeneration(), 1);
});

it("a generation captured before a restart is no longer current", () => {
  // Arrange
  const lifecycle = new SessionLifecycle();
  lifecycle.start();
  const generation = lifecycle.currentGeneration();

  // Act
  lifecycle.start();

  // Assert
  assert.strictEqual(lifecycle.isCurrent(generation), false);
  assert.strictEqual(lifecycle.isCurrent(lifecycle.currentGeneration()), true);
  assert.strictEqual(lifecycle.isCurrent(), true);
});

it("shutdown makes every generation stale, including the current one", () => {
  // Arrange
  const lifecycle = new SessionLifecycle();
  lifecycle.start();

  // Act
  lifecycle.shutdown();

  // Assert
  assert.strictEqual(lifecycle.isCurrent(), false);
  assert.strictEqual(lifecycle.isCurrent(lifecycle.currentGeneration()), false);
  assert.strictEqual(lifecycle.currentGeneration(), 1);
});

it("a restart after shutdown is current again", () => {
  // Arrange
  const lifecycle = new SessionLifecycle();
  lifecycle.start();
  lifecycle.shutdown();

  // Act
  lifecycle.start();

  // Assert
  assert.strictEqual(lifecycle.isCurrent(), true);
  assert.strictEqual(lifecycle.currentGeneration(), 2);
});

it("two instances have independent counters", () => {
  // Arrange
  const first = new SessionLifecycle();
  const second = new SessionLifecycle();

  // Act
  first.start();
  first.start();

  // Assert
  assert.strictEqual(first.currentGeneration(), 2);
  assert.strictEqual(second.currentGeneration(), 0);
  assert.strictEqual(second.isCurrent(), true);
});
