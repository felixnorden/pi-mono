import { baseTestConfig, FALLBACK_RUNS, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit/vitest";
import { expect, it } from "@effect/vitest";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { readFileSync } from "node:fs";
import { String as EffectString } from "effect";

it("the policy subpath exports the run budget and the shared fragment unchanged", () => {
  expect(PROPERTY_RUNS).toBe(50);
  expect(FALLBACK_RUNS).toBe(25);
  expect(baseTestConfig.isolate).toBe(false);
  expect(baseTestConfig.restoreMocks).toBe(true);
  expect(baseTestConfig.unstubEnvs).toBe(true);
  expect(baseTestConfig.unstubGlobals).toBe(true);
  expect(baseTestConfig).not.toHaveProperty("fakeTimers");
  expect(baseTestConfig.exclude).toContain("**/.worktrees/**");
});

it("the fragment module imports nothing but types", () => {
  const source = readFileSync(new URL("./vitest-config.ts", import.meta.url), "utf8");
  const importLines = EffectString.split(source, "\n")
    .map((line) => EffectString.trim(line))
    .filter((line) => EffectString.startsWith(line, "import "));
  expect(importLines.length).toBeGreaterThan(0);
  for (const line of importLines) {
    expect(EffectString.startsWith(line, "import type ")).toBe(true);
  }
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  const relativeSources = [...source.matchAll(/from\s+"(\.[^"]+)"/g)].map((match) => match[1]);
  expect(relativeSources).toEqual(["./run-policy.ts"]);
});
