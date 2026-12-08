import { expect, it } from "@effect/vitest";
import { Array as EffectArray, Effect, Record as EffectRecord } from "effect";
import { withVitest } from "@ftrdotdev/pi-test-kit/node";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** The workspace manifests: the root and every package. */
const manifests = (): readonly {
  readonly path: string;
  readonly json: Record<string, unknown>;
}[] =>
  EffectArray.map(
    [
      "package.json",
      "packages/test-kit/package.json",
      "packages/tui/package.json",
      "packages/inquiry/package.json",
      "packages/tracker/package.json",
      "packages/qrspi/package.json",
    ],
    (path) => ({
      path,
      json: jsonValue(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8")) as Record<
        string,
        unknown
      >,
    }),
  );

it.effect("the coverage surface is one root provider over the package source trees", () =>
  withVitest({ root: REPOSITORY_ROOT, watch: false }, (vitest) =>
    Effect.sync(() => {
      const coverage = vitest.config.coverage;
      expect(coverage.provider).toBe("v8");
      expect(coverage.enabled).toBe(false);
      expect(coverage.include).toContain("packages/*/src/**/*.ts");
      expect(coverage.exclude).toContain("**/*.test.ts");
      expect(coverage.exclude).toContain("**/test-support/**");
      expect(coverage.exclude).toContain("**/test-fixtures/**");
      expect(coverage.exclude).toContain(".worktrees/**");
      expect(coverage.thresholds).toBeUndefined();
    }),
  ),
);

it("the provider is installed once, at the root", () => {
  const [root, ...packages] = manifests();

  for (const manifest of packages) {
    const dependencies = {
      ...(manifest.json.dependencies as object),
      ...(manifest.json.devDependencies as object),
    };
    expect(EffectRecord.keys(dependencies)).not.toContain("@vitest/coverage-v8");
  }

  const rootDev = root?.json.devDependencies as Record<string, string>;
  expect(rootDev["@vitest/coverage-v8"]).toBe("catalog:tooling");

  const catalogs = root?.json.catalogs as Record<string, Record<string, string>>;
  expect(catalogs.tooling?.["@vitest/coverage-v8"]).toBeDefined();
});
