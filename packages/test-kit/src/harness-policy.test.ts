import { SHUFFLE_SEEDS } from "@ftrdotdev/pi-test-kit/vitest";
import { expect, it, vi } from "@effect/vitest";

const REAL_LOG = console.log;
const PROBE = "PI_HARNESS_PROBE";

it("a stubbed environment variable is set for the test that stubs it", () => {
  vi.stubEnv(PROBE, "1");
});

it("a stubbed environment variable is absent in the next test", () => {
  // The policy under test is vitest restoring the real environment; a `Config`
  // read would go through the provider the harness provides, not `process.env`.
  // oxlint-disable-next-line effecttsgo/process-env -- the test asserts the real process environment
  expect(process.env[PROBE]).toBeUndefined();
});

it("a spy made in one test replaces the function for that test", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

it("a spy made in one test is not a mock in the next", () => {
  expect(vi.isMockFunction(console.log)).toBe(false);
  expect(console.log).toBe(REAL_LOG);
});

it("the shuffle policy states three distinct integer seeds and no override", () => {
  expect(SHUFFLE_SEEDS).toHaveLength(3);
  expect(new Set(SHUFFLE_SEEDS).size).toBe(3);
  for (const seed of SHUFFLE_SEEDS) expect(Number.isInteger(seed)).toBe(true);
});
