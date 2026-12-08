import { expect, it, vi } from "@effect/vitest";
import { withVitest } from "@ftrdotdev/pi-test-kit/node";
import { Effect } from "effect";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REAL_LOG = console.log;
const PROBE = "PI_HARNESS_PROBE";

it.effect("this package's run resolves the shared policy without stating it", () =>
  withVitest({ root: PACKAGE_ROOT, watch: false }, (vitest) =>
    Effect.sync(() => {
      const project = vitest.projects.at(0);
      expect(project?.config.name).toBe("tui");
      expect(project?.config.restoreMocks).toBe(true);
      expect(project?.config.unstubEnvs).toBe(true);
      expect(project?.config.unstubGlobals).toBe(true);
      expect(project?.config.isolate).toBe(false);
    }),
  ),
);

it("the package config states no shared key", () => {
  const source = readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
  expect(source).toContain("baseTestConfig");
  for (const key of ["restoreMocks", "unstubEnvs", "unstubGlobals", "fakeTimers", "isolate"]) {
    expect(source).not.toContain(key);
  }
});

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
