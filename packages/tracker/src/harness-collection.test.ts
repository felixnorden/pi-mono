/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { expect, it } from "@effect/vitest";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";
import { Array as EffectArray, String as EffectString } from "effect";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Every `*.test.ts` under `dir`, as paths relative to `PACKAGE_ROOT`. */
const walkTests = (dir: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(join(PACKAGE_ROOT, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkTests(path, found);
    else if (EffectString.endsWith(entry.name, ".test.ts")) found.push(path);
  }
  return found;
};

/** The eval project's config, resolved from this file so the cwd cannot move it. */
const EVAL_CONFIG = fileURLToPath(new URL("../evals/vitest.config.ts", import.meta.url));

/** The unit project's collected file ids. */
const unitSpecs = async (): Promise<readonly string[]> => {
  const vitest = await createVitest({ root: PACKAGE_ROOT, watch: false });
  try {
    return EffectArray.map(await vitest.globTestSpecifications(), (spec) => spec.moduleId);
  } finally {
    await vitest.close();
  }
};

/** The eval project's collected file ids and its resolved project config. */
const evalSpecs = async () => {
  const vitest = await createVitest({
    config: EVAL_CONFIG,
    watch: false,
  });
  try {
    const specs = await vitest.globTestSpecifications();
    return {
      ids: EffectArray.map(specs, (spec) => spec.moduleId),
      config: vitest.projects.at(0)?.config,
    };
  } finally {
    await vitest.close();
  }
};

it("the unit project's file set is the source tree, and nothing else", async () => {
  const vitest = await createVitest({ root: PACKAGE_ROOT, watch: false });
  try {
    const specs = await vitest.globTestSpecifications();
    const collected = EffectArray.map(specs, (spec) =>
      relative(PACKAGE_ROOT, spec.moduleId),
    ).sort();

    expect(collected).toEqual(walkTests("src").sort());
    expect(EffectArray.some(specs, (spec) => EffectString.includes(spec.moduleId, "/evals/"))).toBe(
      false,
    );
    expect(vitest.projects.at(0)?.config.name).toBe("tracker");
  } finally {
    await vitest.close();
  }
});

it("the eval project collects exactly the eval tree and keeps isolation", async () => {
  const { ids, config } = await evalSpecs();

  expect(ids).toHaveLength(22);
  expect(EffectArray.every(ids, (id) => EffectString.includes(id, "/evals/"))).toBe(true);
  expect(config?.name).toBe("tracker-evals");
  expect(config?.isolate).toBe(true);
  expect(config?.include).toEqual(["**/*.test.ts"]);
});

it("the two projects are disjoint", async () => {
  const unit = new Set(await unitSpecs());
  const { ids } = await evalSpecs();

  expect(EffectArray.filter(ids, (id) => unit.has(id))).toEqual([]);
});
