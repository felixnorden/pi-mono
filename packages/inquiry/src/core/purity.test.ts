/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { assert, it } from "@effect/vitest";
import {
  Array as EffectArray,
  Option,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findViolations } from "../../test-support/purity.ts";

const CORE_DIR = fileURLToPath(new URL(".", import.meta.url));

/** Every non-test module of the real core, read as text (house technique). */
const realCore = (): Record<string, string> =>
  EffectRecord.fromEntries(
    EffectArray.map(
      EffectArray.filter(
        readdirSync(CORE_DIR),
        (file) => EffectString.endsWith(file, ".ts") && !EffectString.endsWith(file, ".test.ts"),
      ),
      (file) => [file, readFileSync(join(CORE_DIR, file), "utf8")],
    ),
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
  assert.ok(EffectString.includes(violations[0]!, "hot.ts"));
  assert.ok(EffectString.includes(violations[0]!, "@earendil-works/pi-tui"));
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
  assert.ok(EffectString.includes(platformViolations[0]!, "@effect/platform-node"));
  assert.strictEqual(builtinViolations.length, 1);
  assert.ok(EffectString.includes(builtinViolations[0]!, "node:fs"));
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
    EffectArray.map(violations, (violation) => EffectString.split(violation, ":")[0]).sort((a, b) =>
      a! < b! ? -1 : 1,
    ),
    ["dynamic.ts", "reexport.ts", "side-effect.ts"],
  );
  assert.ok(
    EffectArray.some(violations, (violation) => EffectString.includes(violation, "node:fs")),
  );
  assert.ok(
    EffectArray.some(violations, (violation) =>
      EffectString.includes(violation, "@effect/platform-node"),
    ),
  );
  assert.ok(
    EffectArray.some(violations, (violation) => EffectString.includes(violation, "node:path")),
  );
});

it("the detector reports a Layer in the core, including a static layer on a service", () => {
  // Arrange
  const sources = {
    "svc.ts": EffectArray.join(
      [
        'export class K extends Context.Service<K, {}>()("k") {',
        "  static readonly layer = Layer.succeed(K, K.of({}));",
        "}",
      ],
      "\n",
    ),
  };

  // Act / Assert
  const violations = findViolations(sources);
  assert.strictEqual(violations.length, 1);
  assert.ok(EffectString.includes(violations[0]!, "Layer"));
});

it("the real core is clean, and the box-frame carve-out is exercised", () => {
  // Arrange
  const sources = realCore();

  // Act / Assert: no violation in the real core.
  assert.deepStrictEqual(findViolations(sources), []);

  // The carve-out is real: the scene imports the allow-listed specifier...
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(sources["scene.ts"]?.includes("@ftrdotdev/pi-tui/box-frame"));

  // ...and the detector reading the same sources plus one injected violation
  // reports exactly that file, so the empty result above is proof, not a stub.
  const poisoned = { ...sources, "hot.ts": 'import { TUI } from "@earendil-works/pi-tui";' };
  assert.deepStrictEqual(
    EffectArray.map(findViolations(poisoned), (violation) => EffectString.split(violation, ":")[0]),
    ["hot.ts"],
  );
});

it("the three abstract services are still supplied per call, not layered", () => {
  // Arrange
  const services = readFileSync(join(CORE_DIR, "services.ts"), "utf8");
  const piUi = readFileSync(new URL("../sdk/pi-ui.ts", import.meta.url), "utf8");

  // Act / Assert: three tags, no layer machinery, and the fringe supplies them.
  assert.strictEqual(
    Option.match(EffectString.match(services, /Context\.Service/g), {
      onNone: () => 0,
      onSome: (matches) => matches.length,
    }),
    3,
  );
  assert.ok(!EffectString.includes(services, ".layer"));
  assert.ok(!/\bLayer\b/.test(services));
  assert.ok(EffectString.includes(piUi, "Effect.provideService(Keyboard"));
  assert.ok(EffectString.includes(piUi, "Effect.provideService(Renderer"));
  assert.ok(EffectString.includes(piUi, "Effect.provideService(FileSuggestions"));
});
