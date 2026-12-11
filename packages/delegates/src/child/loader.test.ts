/* oxlint-disable effecttsgo/async-function -- the loader's import is a promise by contract, and it stops in this test */
import { assert, it } from "@effect/vitest";
import { createJiti } from "jiti";

/**
 * The boot test: the child entry has to load under the jiti version Pi ships, in
 * this process, with no spawn. A type-stripping error here is the failure that
 * only production would otherwise see, because every other test reaches the
 * child's parts through a double.
 */

/** The loader the launcher builds, with the launcher's own options. */
const jiti = createJiti(import.meta.url, { fsCache: true, moduleCache: true });

it("the child entry loads under the jiti version Pi ships", async () => {
  const loaded = (await jiti.import("./main.ts")) as { readonly bootstrap?: unknown };

  // The entry the launcher waits on: `main` boots, and `bootstrap` is the act.
  assert.strictEqual(typeof loaded.bootstrap, "function");
});
