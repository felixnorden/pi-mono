/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { expect, it } from "@effect/vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Array as EffectArray, String as EffectString } from "effect";

const PACKAGES_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKIP = new Set(["node_modules", ".git", ".worktrees", "coverage"]);
const RUNNER_MODULES = ["vitest", "@effect/vitest", "bun:test"];

/** Every test file under `packages/`, as absolute paths. */
const testFiles = (dir: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, found);
    else if (EffectString.endsWith(entry.name, ".test.ts")) found.push(path);
  }
  return found;
};

/** The runner modules a file imports. */
const runnersOf = (source: string): string[] =>
  EffectArray.filter(RUNNER_MODULES, (module) => EffectString.includes(source, `from "${module}"`));

it("every test file imports at most one runner module", () => {
  const violations = EffectArray.map(
    EffectArray.filter(
      EffectArray.map(testFiles(PACKAGES_ROOT), (path) => ({
        path,
        runners: runnersOf(readFileSync(path, "utf8")),
      })),
      (entry) => entry.runners.length > 1,
    ),
    (entry) =>
      `${EffectString.replace(entry.path, `${PACKAGES_ROOT}/`, "")}: ${EffectArray.join(entry.runners, ", ")}`,
  );

  expect(violations).toEqual([]);
});

it("no file asserts with both expect and node:assert", () => {
  const violations = EffectArray.map(
    EffectArray.filter(testFiles(PACKAGES_ROOT), (path) => {
      const source = readFileSync(path, "utf8");
      const usesExpect = /\bexpect\(/.test(source);
      const importsNodeAssert = /from "node:assert(\/strict)?"/.test(source);
      return usesExpect && importsNodeAssert;
    }),
    (path) => EffectString.replace(path, `${PACKAGES_ROOT}/`, ""),
  );

  expect(violations).toEqual([]);
});
