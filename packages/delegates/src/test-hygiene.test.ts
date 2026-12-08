/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { describeViolations, scanHygiene, type HygieneViolation } from "../test-support/hygiene.ts";
import { dirEntries, join, readText } from "../test-support/platform.ts";

/** Test files allowed to import a `node:` module. Empty: the suite needs none. */
const allowList: readonly string[] = [];

/** Paths the tree scan never reads: a Node-only script tree and this guard's own bad examples. */
const exemptFromTreeScan: readonly string[] = ["scripts/**", "test-support/fixtures/**"];

const PACKAGE_ROOT = join(import.meta.dirname, "..");

interface Source {
  readonly path: string;
  readonly source: string;
}

/** Every file under `dir`, as paths relative to the package root. */
const collect = async (dir: string, found: Source[] = []): Promise<Source[]> => {
  for (const entry of await dirEntries(join(PACKAGE_ROOT, dir))) {
    const path = join(dir, entry.name);
    if (entry.directory) await collect(path, found);
    else found.push({ path, source: await readText(join(PACKAGE_ROOT, path)) });
  }
  return found;
};

/** The tree as the guard reads it: the source tree and the shims, never the exemptions. */
const tree = async (): Promise<readonly Source[]> =>
  EffectArray.filter(
    [...(await collect("src")), ...(await collect("test-support"))],
    (source) => !EffectString.startsWith(source.path, "test-support/fixtures/"),
  );

const kinds = (violations: readonly HygieneViolation[]): string[] =>
  EffectArray.map(violations, (violation) => violation.kind).sort();

it("the scanner reports a node import when a fixture test file imports one", async () => {
  const source = await readText(
    join(PACKAGE_ROOT, "test-support/fixtures/hygiene/node-import.fixture.ts"),
  );
  const violations = scanHygiene([{ path: "src/fixtures/node-import.test.ts", source }]);

  assert.strictEqual(violations.length, 1, describeViolations(violations));
  assert.strictEqual(violations[0]?.kind, "node-import");
  assert.strictEqual(violations[0]?.path, "src/fixtures/node-import.test.ts");
});

it("the scanner reports a hand-built provider when a fixture shapes a runtime object", async () => {
  const source = await readText(
    join(PACKAGE_ROOT, "test-support/fixtures/hygiene/hand-built-provider.fixture.ts"),
  );
  const violations = scanHygiene([{ path: "src/fixtures/hand-built-provider.ts", source }]);

  assert.deepStrictEqual(
    kinds(violations),
    ["hand-built-provider", "layer-build", "layer-call"],
    describeViolations(violations),
  );
  assert.ok(
    EffectArray.every(
      violations,
      (violation) => violation.path === "src/fixtures/hand-built-provider.ts",
    ),
  );
});

it("the scanner ignores a pattern that appears only in a comment", () => {
  const violations = scanHygiene([
    {
      path: "src/extension/example.ts",
      source:
        "// a call site would do `Thing.layer(1)`, and this comment is not code\nconst a = 1;\n",
    },
  ]);

  assert.deepStrictEqual(violations, [], describeViolations(violations));
});

it("the tree has no node imports in test files and builds layers in one place when the scanner reads src", async () => {
  assert.deepStrictEqual(allowList, [], "a test file needed a node: import");
  assert.deepStrictEqual(
    exemptFromTreeScan,
    ["scripts/**", "test-support/fixtures/**"],
    "a path joined the exemption list",
  );

  const violations = scanHygiene(await tree());
  const nodeImports = EffectArray.filter(
    violations,
    (violation) => violation.kind === "node-import" && !allowList.includes(violation.path),
  );
  const builders = EffectArray.filter(
    violations,
    (violation) =>
      violation.kind !== "node-import" &&
      violation.path !== "src/layers.ts" &&
      !allowList.includes(violation.path),
  );

  assert.deepStrictEqual(nodeImports, [], describeViolations(nodeImports));
  assert.deepStrictEqual(builders, [], describeViolations(builders));
});
