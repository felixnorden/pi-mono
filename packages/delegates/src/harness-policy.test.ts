/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { expect, it, vi } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { createVitest } from "vitest/node";
import { dirEntries, join, readText, relativePath } from "../test-support/platform.ts";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const PROBE = "PI_HARNESS_PROBE";
const REAL_LOG = console.log;

/** Every `*.test.ts` under `dir`, as paths relative to `PACKAGE_ROOT`. */
const walkTests = async (dir: string, found: string[] = []): Promise<string[]> => {
  for (const entry of await dirEntries(join(PACKAGE_ROOT, dir))) {
    const path = join(dir, entry.name);
    if (entry.directory) await walkTests(path, found);
    else if (EffectString.endsWith(entry.name, ".test.ts")) found.push(path);
  }
  return found;
};

/** The project's resolved config, read from the config this package ships. */
const project = async () => {
  const vitest = await createVitest({ root: PACKAGE_ROOT, watch: false });
  try {
    return { config: vitest.projects.at(0)?.config, specs: await vitest.globTestSpecifications() };
  } finally {
    await vitest.close();
  }
};

it("this package resolves the shared policy without stating it", async () => {
  const { config } = await project();

  expect(config?.name).toBe("delegates");
  expect(config?.restoreMocks).toBe(true);
  expect(config?.unstubEnvs).toBe(true);
  expect(config?.unstubGlobals).toBe(true);
  expect(config?.isolate).toBe(false);
});

it("the package config states no shared key", async () => {
  const source = await readText(join(import.meta.dirname, "../vitest.config.ts"));

  expect(source).toContain("baseTestConfig");
  for (const key of ["restoreMocks", "unstubEnvs", "unstubGlobals", "fakeTimers", "isolate"]) {
    expect(source).not.toContain(key);
  }
});

it("the project collects the source tree, the scripts and the test support", async () => {
  const { specs } = await project();
  const collected = EffectArray.map(specs, (spec) =>
    relativePath(PACKAGE_ROOT, spec.moduleId),
  ).sort();

  expect(collected).toEqual(
    [
      ...(await walkTests("src")),
      ...(await walkTests("scripts")),
      ...(await walkTests("test-support")),
    ].sort(),
  );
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
