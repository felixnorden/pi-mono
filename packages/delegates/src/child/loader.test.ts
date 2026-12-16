/* oxlint-disable effecttsgo/async-function -- the loader's import is a promise by contract, and it stops in this test */
import { assert, it } from "@effect/vitest";
import { String as Str } from "effect";
import { createJiti } from "jiti";
import { join, readText } from "../../test-support/platform.ts";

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

it("the shared skill module imports no host package at runtime", async () => {
  const source = await readText(join(import.meta.dirname, "../domain/skills.ts"));
  // Pi installs with peers suppressed and the child is outside Pi's loader aliases.
  assert.ok(
    !Str.includes(source, "@earendil-works/pi-coding-agent"),
    "skills.ts names the host package",
  );
  assert.ok(!/from\s+["']@earendil-works\/pi-/.test(source), "skills.ts imports a host package");
});
