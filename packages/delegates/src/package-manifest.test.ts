import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_MANIFEST = join(PACKAGE_ROOT, "package.json");
const WORKSPACE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

interface Manifest {
  readonly name?: string;
  readonly version?: string;
  readonly publishConfig?: { readonly access?: string };
  readonly exports?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly catalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly pi?: {
    readonly extensions?: readonly string[];
    readonly skills?: readonly string[];
  };
  readonly scripts?: Readonly<Record<string, string>>;
}

const readManifest = async (path: string): Promise<Manifest> =>
  JSON.parse(await readFile(path, "utf8")) as Manifest;

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

it("the manifest points Pi at paths that exist", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);

  assert.strictEqual(manifest.name, "pi-delegates");
  assert.strictEqual(manifest.publishConfig?.access, "public");
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-durable"], "1.6.0");
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-codemode"], "catalog:pi");
  assert.strictEqual(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "1.6.0");
  assert.strictEqual(
    manifest.scripts?.["check:identity"],
    "bun run scripts/check-dependency-identity.ts",
  );

  const declared = [
    ...(manifest.pi?.extensions ?? []),
    ...(manifest.pi?.skills ?? []),
    ...Object.values(manifest.exports ?? {}),
  ];
  assert.ok(declared.length > 0, "the manifest declares at least one entry");
  for (const relative of declared) {
    const path = join(PACKAGE_ROOT, relative);
    assert.ok(await exists(path), `${relative} exists`);
  }
});

const WORKSPACE_PACKAGES = ["inquiry", "qrspi", "test-kit", "tracker", "tui", "delegates"];

it("the workspace pins one effect version", async () => {
  const root = await readManifest(join(WORKSPACE_ROOT, "package.json"));
  const effect = root.catalogs?.effect;
  assert.strictEqual(effect?.["effect"], "4.1.5");
  assert.strictEqual(effect?.["@effect/vitest"], "4.1.5");
  assert.strictEqual(effect?.["@effect/platform-node"], "4.1.5");
  // 0.73.2 refuses the workspace oxlint build; the fallback in Slice 1 keeps 0.63.0.
  assert.strictEqual(effect?.["@effect/tsgo"], "0.63.0");

  const specifiers = ["effect", "@effect/vitest", "@effect/platform-node"];
  for (const packageName of WORKSPACE_PACKAGES) {
    const path = join(WORKSPACE_ROOT, "packages", packageName, "package.json");
    const manifest = await readManifest(path);
    for (const name of specifiers) {
      const specifier =
        manifest.dependencies?.[name] ??
        manifest.devDependencies?.[name] ??
        manifest.peerDependencies?.[name];
      if (specifier === undefined) continue;
      assert.strictEqual(specifier, "catalog:effect", `${packageName}: ${name}`);
    }
    const tsgo = manifest.devDependencies?.["@effect/tsgo"];
    if (tsgo !== undefined) {
      assert.strictEqual(tsgo, "catalog:effect", `${packageName}: @effect/tsgo`);
    }
  }
});

it("the package ships one changeset and a grouped roadmap", async () => {
  const changesetDir = join(WORKSPACE_ROOT, ".changeset");
  const entries = await readdir(changesetDir);
  const fixed = ["@ftrdotdev/pi-tui", "@ftrdotdev/pi-tracker", "@ftrdotdev/pi-inquiry"];

  const namingDelegates: string[] = [];
  for (const entry of entries.filter((name) => name.endsWith(".md"))) {
    const text = await readFile(join(changesetDir, entry), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    if (!frontmatter.includes('"pi-delegates"')) continue;
    namingDelegates.push(entry);
    for (const name of fixed) {
      assert.ok(!frontmatter.includes(`"${name}"`), `${entry} names ${name}`);
    }
  }
  assert.strictEqual(namingDelegates.length, 1, namingDelegates.join(", "));

  const roadmap = await readFile(join(PACKAGE_ROOT, "ROADMAP.md"), "utf8");
  for (const heading of [
    "Durability and hosts",
    "Work items and authorization",
    "Surfaces and observability",
    "Agent definitions and toolkits",
    "Isolation and execution",
  ]) {
    assert.ok(roadmap.includes(heading), `roadmap names ${heading}`);
  }
});
