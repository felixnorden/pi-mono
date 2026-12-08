import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { dirEntries, join, readText } from "../test-support/platform.ts";

/**
 * A file that carries the "no Effect module" header keeps the `effectNative`
 * rules off. The header is only true while the file imports no Effect module, so
 * this guard fails when one gains an import and the header outlives its reason.
 *
 * The scan is workspace-wide: the exempt set spans all five packages and
 * `oxlint-plugins/`, so a package-scoped walk would miss most of it.
 */
const WORKSPACE_ROOT = join(import.meta.dirname, "../../..");

/** Directories the guard never reads: generated output and other checkouts. */
const SKIP = new Set([".git", ".worktrees", "node_modules", "dist", "coverage"]);

/** The header this test owns. A header with another reason is not its business. */
const HEADER = /^\/\* oxlint-disable [^*]*imports no Effect module/m;

/**
 * An Effect module import. It must start with an `import` or `export` keyword at
 * a line start and reach `from "effect…"` before a `;`, so a message that
 * quotes an example (`oxlint-plugins/effect-conventions.ts:220`) does not count.
 */
const EFFECT_IMPORT = /(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s+"effect(?:\/[^"]*)?"/;

/** The plugin this guard must always see, as the anchor that the walk works. */
const ANCHOR = /oxlint-plugins\/effect-conventions\.ts$/;

const collect = (absolute: string): Effect.Effect<readonly string[]> =>
  Effect.gen(function* () {
    const found: string[] = [];
    for (const entry of yield* Effect.promise(() => dirEntries(absolute))) {
      if (SKIP.has(entry.name)) continue;
      const path = join(absolute, entry.name);
      if (entry.directory) {
        for (const nested of yield* collect(path)) found.push(nested);
      } else {
        found.push(path);
      }
    }
    return found;
  });

const isSource = (path: string): boolean => /\.(ts|tsx|mjs)$/.test(path);

it.effect("no file under a no-Effect-module header imports an Effect module", () =>
  Effect.gen(function* () {
    const marked: string[] = [];
    const stale: string[] = [];
    let seesPlugin = false;

    for (const path of yield* collect(WORKSPACE_ROOT)) {
      if (!isSource(path)) continue;
      const text = yield* Effect.promise(() => readText(path));
      if (!HEADER.test(text)) continue;
      marked.push(path);
      if (ANCHOR.test(path)) seesPlugin = true;
      if (EFFECT_IMPORT.test(text)) stale.push(path);
    }

    assert.deepStrictEqual(
      stale,
      [],
      "these files carry a no-Effect-module header and import an Effect module; delete the header",
    );
    assert.ok(marked.length > 0, "the no-Effect-module header set is empty");
    assert.ok(seesPlugin, "the guard cannot see oxlint-plugins/effect-conventions.ts");
  }),
);
