/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { expect, it } from "@effect/vitest";
import { withVitest } from "@ftrdotdev/pi-test-kit/node";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Array as EffectArray, Effect, String as EffectString } from "effect";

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
const unitSpecs = (): Effect.Effect<readonly string[]> =>
  withVitest({ root: PACKAGE_ROOT, watch: false }, (vitest) =>
    Effect.map(
      Effect.promise(() => vitest.globTestSpecifications()),
      (specs) => EffectArray.map(specs, (spec) => spec.moduleId),
    ),
  );

/** The eval project's collected file ids and its resolved project config. */
const evalSpecs = () =>
  withVitest({ config: EVAL_CONFIG, watch: false }, (vitest) =>
    Effect.map(
      Effect.promise(() => vitest.globTestSpecifications()),
      (specs) => ({
        ids: EffectArray.map(specs, (spec) => spec.moduleId),
        config: vitest.projects.at(0)?.config,
      }),
    ),
  );

it.effect("the unit project's file set is the source tree, and nothing else", () =>
  withVitest({ root: PACKAGE_ROOT, watch: false }, (vitest) =>
    Effect.gen(function* () {
      const specs = yield* Effect.promise(() => vitest.globTestSpecifications());
      const collected = EffectArray.map(specs, (spec) =>
        relative(PACKAGE_ROOT, spec.moduleId),
      ).sort();

      expect(collected).toEqual(walkTests("src").sort());
      expect(
        EffectArray.some(specs, (spec) => EffectString.includes(spec.moduleId, "/evals/")),
      ).toBe(false);
      expect(vitest.projects.at(0)?.config.name).toBe("tracker");
    }),
  ),
);

it.effect("the eval project collects exactly the eval tree and keeps isolation", () =>
  Effect.gen(function* () {
    const { ids, config } = yield* evalSpecs();

    expect(ids).toHaveLength(22);
    expect(EffectArray.every(ids, (id) => EffectString.includes(id, "/evals/"))).toBe(true);
    expect(config?.name).toBe("tracker-evals");
    expect(config?.isolate).toBe(true);
    expect(config?.include).toEqual(["**/*.test.ts"]);
  }),
);

it.effect("the two projects are disjoint", () =>
  Effect.gen(function* () {
    const unitIds = yield* unitSpecs();
    const unit = new Set(unitIds);
    const { ids } = yield* evalSpecs();

    expect(EffectArray.filter(ids, (id) => unit.has(id))).toEqual([]);
  }),
);
