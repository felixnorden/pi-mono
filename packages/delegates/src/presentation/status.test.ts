import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { activeStatus, isIdle, offStatus, STATUS_KEY } from "./status.ts";

const counts = (
  input: Partial<Record<"running" | "queued" | "waiting" | "gates" | "requests", number>>,
) => ({
  running: 0,
  queued: 0,
  waiting: 0,
  gates: 0,
  requests: 0,
  ...input,
});

it("the footer key is one entry", () => {
  assert.strictEqual(STATUS_KEY, "delegates");
});

it("the off line names the command, not the inert shortcut", () => {
  assert.strictEqual(offStatus(), "delegates off · /delegates");
});

it("the idle line names the shortcut and no counter", () => {
  assert.strictEqual(activeStatus(counts({})), "delegates idle · ctrl+space");
});

it("the live line carries every non-zero counter in a fixed order", () => {
  assert.strictEqual(
    activeStatus(counts({ running: 2, waiting: 1, gates: 1, queued: 3, requests: 1 })),
    "delegates running 2 · queued 3 · waiting 1 · gates 1 · requests 1 · ctrl+space",
  );
});

it("zero counters never print", () => {
  assert.strictEqual(
    activeStatus(counts({ running: 1, queued: 0, waiting: 0, gates: 0, requests: 0 })),
    "delegates running 1 · ctrl+space",
  );
});

it("isIdle is true only when every counter is zero", () => {
  assert.strictEqual(isIdle(counts({})), true);
  for (const input of [
    { running: 1 },
    { queued: 1 },
    { waiting: 1 },
    { gates: 1 },
    { requests: 1 },
  ]) {
    assert.strictEqual(isIdle(counts(input)), false, jsonText(input));
  }
});

it("a custom shortcut replaces the default in the line", () => {
  assert.strictEqual(activeStatus(counts({}), "f2"), "delegates idle · f2");
});
