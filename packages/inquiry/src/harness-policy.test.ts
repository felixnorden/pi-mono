import { expect, it, vi } from "@effect/vitest";
import { withVitest } from "@ftrdotdev/pi-test-kit/node";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROBE = "PI_HARNESS_PROBE";

it.effect("this package resolves the shared policy although a second consumer states no key", () =>
  withVitest({ root: PACKAGE_ROOT, watch: false }, (vitest) =>
    Effect.sync(() => {
      const project = vitest.projects.at(0);
      expect(project?.config.name).toBe("inquiry");
      expect(project?.config.restoreMocks).toBe(true);
      expect(project?.config.unstubEnvs).toBe(true);
      expect(project?.config.unstubGlobals).toBe(true);
    }),
  ),
);

it("a stubbed environment variable is set for the test that stubs it", () => {
  vi.stubEnv(PROBE, "1");
});

it("a stubbed environment variable is absent in the next test", () => {
  // The policy under test is vitest restoring the real environment; a `Config`
  // read would go through the provider the harness provides, not `process.env`.
  // oxlint-disable-next-line effecttsgo/process-env -- the test asserts the real process environment
  expect(process.env[PROBE]).toBeUndefined();
});
