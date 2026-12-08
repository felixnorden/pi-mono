/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { assert, it } from "@effect/vitest";
import { Record as EffectRecord } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findViolations } from "../../test-support/purity.ts";

const CORE_DIR = fileURLToPath(new URL(".", import.meta.url));

/** Every non-test module of the real core, read as text (house technique). */
const realCore = (): Record<string, string> =>
  EffectRecord.fromEntries(
    readdirSync(CORE_DIR)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => [file, readFileSync(join(CORE_DIR, file), "utf8")]),
  );

// ---------------------------------------------------------------------------
// The detector is developed red-first: a guard that cannot fail proves nothing.
// ---------------------------------------------------------------------------

it("the detector reports a pi import outside the carve-out", () => {
  // Arrange: the same specifier the sdk fringe may import, in core code.
  const sources = { "hot.ts": 'import { TUI } from "@earendil-works/pi-tui";' };

  // Act
  const violations = findViolations(sources);

  // Assert: one violation, naming the file and the specifier.
  assert.strictEqual(violations.length, 1);
  assert.ok(violations[0]!.includes("hot.ts"));
  assert.ok(violations[0]!.includes("@earendil-works/pi-tui"));
});

it("the detector reports a platform import and a node: builtin", () => {
  // Arrange
  const platform = { "a.ts": 'import { NodeFileSystem } from "@effect/platform-node";' };
  const builtin = { "b.ts": 'import { readFileSync } from "node:fs";' };

  // Act
  const platformViolations = findViolations(platform);
  const builtinViolations = findViolations(builtin);

  // Assert: one violation each, with the offending specifier in the message.
  assert.strictEqual(platformViolations.length, 1);
  assert.ok(platformViolations[0]!.includes("@effect/platform-node"));
  assert.strictEqual(builtinViolations.length, 1);
  assert.ok(builtinViolations[0]!.includes("node:fs"));
});

it("the detector reports bare imports, re-exports and dynamic imports", () => {
  // Arrange: the three forms the `import … from` clause does not cover.
  const sources = {
    "side-effect.ts": 'import "node:fs";',
    "reexport.ts": 'export * from "@effect/platform-node";',
    "dynamic.ts": 'const load = () => import("node:path");',
  };

  // Act
  const violations = findViolations(sources);

  // Assert: one per file, each naming its specifier.
  assert.deepStrictEqual(
    violations.map((violation) => violation.split(":")[0]).sort((a, b) => (a! < b! ? -1 : 1)),
    ["dynamic.ts", "reexport.ts", "side-effect.ts"],
  );
  assert.ok(violations.some((violation) => violation.includes("node:fs")));
  assert.ok(violations.some((violation) => violation.includes("@effect/platform-node")));
  assert.ok(violations.some((violation) => violation.includes("node:path")));
});

it("the detector reports a Layer in the core, including a static layer on a service", () => {
  // Arrange
  const sources = {
    "svc.ts": [
      'export class K extends Context.Service<K, {}>()("k") {',
      "  static readonly layer = Layer.succeed(K, K.of({}));",
      "}",
    ].join("\n"),
  };

  // Act / Assert
  const violations = findViolations(sources);
  assert.strictEqual(violations.length, 1);
  assert.ok(violations[0]!.includes("Layer"));
});

it("the real core is clean, and the box-frame carve-out is exercised", () => {
  // Arrange
  const sources = realCore();

  // Act / Assert: no violation in the real core.
  assert.deepStrictEqual(findViolations(sources), []);

  // The carve-out is real: the scene imports the allow-listed specifier...
  assert.ok(sources["scene.ts"]?.includes("@ftrdotdev/pi-tui/box-frame"));

  // ...and the detector reading the same sources plus one injected violation
  // reports exactly that file, so the empty result above is proof, not a stub.
  const poisoned = { ...sources, "hot.ts": 'import { TUI } from "@earendil-works/pi-tui";' };
  assert.deepStrictEqual(
    findViolations(poisoned).map((violation) => violation.split(":")[0]),
    ["hot.ts"],
  );
});

it("the three abstract services are still supplied per call, not layered", () => {
  // Arrange
  const services = readFileSync(join(CORE_DIR, "services.ts"), "utf8");
  const piUi = readFileSync(new URL("../sdk/pi-ui.ts", import.meta.url), "utf8");

  // Act / Assert: three tags, no layer machinery, and the fringe supplies them.
  assert.strictEqual((services.match(/Context\.Service/g) ?? []).length, 3);
  assert.ok(!services.includes(".layer"));
  assert.ok(!/\bLayer\b/.test(services));
  assert.ok(piUi.includes("Effect.provideService(Keyboard"));
  assert.ok(piUi.includes("Effect.provideService(Renderer"));
  assert.ok(piUi.includes("Effect.provideService(FileSuggestions"));
});
