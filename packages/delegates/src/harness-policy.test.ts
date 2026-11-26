import { expect, it, vi } from "@effect/vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROBE = "PI_HARNESS_PROBE";
const REAL_LOG = console.log;

/** Every `*.test.ts` under `dir`, as paths relative to `PACKAGE_ROOT`. */
const walkTests = (dir: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(join(PACKAGE_ROOT, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkTests(path, found);
    else if (entry.name.endsWith(".test.ts")) found.push(path);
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

it("the package config states no shared key", () => {
  const source = readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");

  expect(source).toContain("baseTestConfig");
  for (const key of ["restoreMocks", "unstubEnvs", "unstubGlobals", "fakeTimers", "isolate"]) {
    expect(source).not.toContain(key);
  }
});

it("the project collects the source tree, the scripts and the test support", async () => {
  const { specs } = await project();
  const collected = specs.map((spec) => relative(PACKAGE_ROOT, spec.moduleId)).sort();

  expect(collected).toEqual(
    [...walkTests("src"), ...walkTests("scripts"), ...walkTests("test-support")].sort(),
  );
});

it("a stubbed environment variable is set for the test that stubs it", () => {
  vi.stubEnv(PROBE, "1");
});

it("a stubbed environment variable is absent in the next test", () => {
  expect(process.env[PROBE]).toBeUndefined();
});

it("a spy made in one test replaces the function for that test", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

it("a spy made in one test is not a mock in the next", () => {
  expect(vi.isMockFunction(console.log)).toBe(false);
  expect(console.log).toBe(REAL_LOG);
});
