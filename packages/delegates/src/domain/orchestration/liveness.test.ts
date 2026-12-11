import { assert, it } from "@effect/vitest";
import { MISSED_BEATS, isUnresponsive } from "./liveness.ts";

const BEAT_MS = 5_000;

it("a run is unresponsive after three missed beats", () => {
  assert.strictEqual(isUnresponsive(0, BEAT_MS * MISSED_BEATS + 1, BEAT_MS), true);
});

it("a run is kept when only two beats are missed", () => {
  assert.strictEqual(isUnresponsive(0, BEAT_MS * 2, BEAT_MS), false);
});

it("three beats exactly is not yet unresponsive", () => {
  assert.strictEqual(isUnresponsive(0, BEAT_MS * MISSED_BEATS, BEAT_MS), false);
});

it("a fresh heartbeat keeps the run", () => {
  assert.strictEqual(isUnresponsive(1_000, 1_000, BEAT_MS), false);
});

it("a row with no heartbeat is never unresponsive", () => {
  assert.strictEqual(isUnresponsive(undefined, BEAT_MS * MISSED_BEATS + 1, BEAT_MS), false);
});

it("an idle window shorter than three beats is the real bound", () => {
  const idleMs = 1_000;
  assert.strictEqual(isUnresponsive(0, idleMs + 1, BEAT_MS, idleMs), true);
  assert.strictEqual(isUnresponsive(0, idleMs, BEAT_MS, idleMs), false);
});

it("an idle window longer than three beats leaves the missed-beat bound in place", () => {
  const idleMs = BEAT_MS * 10;
  assert.strictEqual(isUnresponsive(0, BEAT_MS * MISSED_BEATS + 1, BEAT_MS, idleMs), true);
  assert.strictEqual(isUnresponsive(0, BEAT_MS * MISSED_BEATS, BEAT_MS, idleMs), false);
});
