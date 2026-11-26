import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { systemTimers } from "./timers.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("systemTimers runs the callback at the delay, not before", () => {
  let fired = 0;
  systemTimers.setTimeout(() => {
    fired += 1;
  }, 100);
  vi.advanceTimersByTime(99);
  assert.strictEqual(fired, 0);
  vi.advanceTimersByTime(1);
  assert.strictEqual(fired, 1);
});

it("clearTimeout cancels the armed callback", () => {
  let fired = 0;
  const handle = systemTimers.setTimeout(() => {
    fired += 1;
  }, 50);
  systemTimers.clearTimeout(handle);
  vi.advanceTimersByTime(1_000);
  assert.strictEqual(fired, 0);
});
