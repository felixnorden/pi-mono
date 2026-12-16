/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as Arr, Record as Rec, String as Str } from "effect";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
import { dirEntries, existsPath, join, readDir, readText } from "../test-support/platform.ts";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const PACKAGE_MANIFEST = join(PACKAGE_ROOT, "package.json");
const WORKSPACE_ROOT = join(import.meta.dirname, "../../..");

interface Manifest {
  readonly name?: string;
  readonly version?: string;
  readonly publishConfig?: { readonly access?: string };
  readonly exports?: Readonly<Record<string, string>>;
  readonly files?: readonly string[];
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
  jsonValue(await readText(path)) as Manifest;

const exists = (path: string): Promise<boolean> => existsPath(path);

it("the manifest points Pi at paths that exist", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);

  assert.strictEqual(manifest.name, "@ftrdotdev/pi-delegates");
  assert.strictEqual(manifest.publishConfig?.access, "public");
  assert.ok(manifest.files?.includes("examples"), "the package publishes examples");
  assert.ok(
    manifest.files?.includes("OPERATIONS.md"),
    "the package publishes the operations guide",
  );
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-durable"], "catalog:pi");
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-codemode"], "catalog:pi");
  assert.strictEqual(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
  assert.strictEqual(
    manifest.scripts?.["check:identity"],
    "bun run scripts/check-dependency-identity.ts",
  );

  const declared = [
    ...(manifest.pi?.extensions ?? []),
    ...(manifest.pi?.skills ?? []),
    ...Rec.values(manifest.exports ?? {}),
  ];
  assert.ok(declared.length > 0, "the manifest declares at least one entry");
  for (const relative of declared) {
    const path = join(PACKAGE_ROOT, relative);
    assert.ok(await exists(path), `${relative} exists`);
  }
});

const WORKSPACE_PACKAGES = ["inquiry", "qrspi", "test-kit", "tracker", "tui", "delegates"];

/** The host's own manifest: the package whose jiti version a child inherits. */
const hostManifestPath = async (): Promise<string> => {
  for (const base of [PACKAGE_ROOT, WORKSPACE_ROOT]) {
    const path = join(base, "node_modules/@earendil-works/pi-coding-agent/package.json");
    if (await exists(path)) return path;
  }
  throw new Error("the host package is not installed");
};

/** Every path the manifest points Pi at: the two groups and the two exports. */
const declaredPaths = (manifest: Manifest): readonly string[] => [
  ...(manifest.pi?.extensions ?? []),
  ...(manifest.pi?.skills ?? []),
  ...Rec.values(manifest.exports ?? {}),
];

it("the platform package is a runtime dependency when production code imports it", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);

  // The socket and spawner bindings in `src/layers.ts` are production imports.
  assert.strictEqual(manifest.dependencies?.["@effect/platform-node"], "catalog:effect");
  assert.strictEqual(
    manifest.devDependencies?.["@effect/platform-node"],
    undefined,
    "the platform package is not a dev dependency",
  );
});

it("package sources import platform subpaths, never the barrel", async () => {
  const collect = async (relative: string): Promise<readonly string[]> => {
    const found: string[] = [];
    for (const entry of await dirEntries(join(PACKAGE_ROOT, relative))) {
      const path = join(relative, entry.name);
      if (entry.directory) found.push(...(await collect(path)));
      else if (/\.[cm]?[jt]sx?$/.test(entry.name)) found.push(path);
    }
    return found;
  };

  const barrelImport =
    /(?:^|\n)[ \t]*(?:import|export)\b(?:[^;]*?\bfrom\s+|\s*)"@effect\/platform-node"/;
  assert.ok(barrelImport.test('import { NodeSocket } from "@effect/platform-node";'));
  assert.ok(barrelImport.test('import "@effect/platform-node";'));
  assert.ok(
    !barrelImport.test('import * as NodeSocket from "@effect/platform-node/NodeSocket";'),
    "a subpath import is allowed",
  );

  const violations: string[] = [];
  for (const relative of [...(await collect("src")), ...(await collect("test-support"))]) {
    const source = await readText(join(PACKAGE_ROOT, relative));
    if (barrelImport.test(source)) violations.push(relative);
  }

  // The barrel re-exports NodeRedis, whose module imports `redis`. Loading it
  // fails when the optional peer dependency is absent, before any layer runs.
  assert.deepStrictEqual(
    violations,
    [],
    "import @effect/platform-node/<Module> instead of the barrel",
  );
});

it("the loader is pinned to the version the host ships", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);
  const host = await readManifest(await hostManifestPath());

  // `src/child/launcher.mjs` transforms the entry at boot, so the loader's version
  // is a production decision and must be the host's own pinned version.
  assert.strictEqual(manifest.dependencies?.["jiti"], "2.7.0");
  assert.strictEqual(manifest.dependencies?.["jiti"], host.dependencies?.["jiti"]);

  const declared = declaredPaths(manifest);
  assert.ok(declared.length > 0, "the manifest declares at least one entry");
  for (const relative of declared) {
    assert.ok(await exists(join(PACKAGE_ROOT, relative)), `${relative} exists`);
  }
});

it("the manifest declares the house UI dependency and the host terminal peer", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);
  const houseUi = await readManifest(join(WORKSPACE_ROOT, "packages/tui/package.json"));

  assert.strictEqual(
    manifest.dependencies?.["@ftrdotdev/pi-tui"],
    `^${houseUi.version ?? ""}`,
    "the house UI dependency follows the published version",
  );
  assert.strictEqual(manifest.peerDependencies?.["@earendil-works/pi-tui"], "*");
  assert.strictEqual(manifest.devDependencies?.["@earendil-works/pi-tui"], "catalog:pi");
  assert.strictEqual(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
});

it("the house UI package resolves from inside this package", async () => {
  const house = (await import("@ftrdotdev/pi-tui")) as {
    readonly defineComponent?: unknown;
  };
  assert.strictEqual(typeof house.defineComponent, "function");
  const component = (
    house as unknown as {
      readonly defineComponent: (methods: {
        readonly render: (width: number) => string[];
        readonly invalidate: () => void;
      }) => { readonly render: (width: number) => string[] };
    }
  ).defineComponent({ render: () => ["row"], invalidate: () => {} });
  assert.ok(Arr.isArray(component.render(10)));
});

it("the terminal types resolve from inside this package", async () => {
  const terminal = (await import("@earendil-works/pi-tui")) as {
    readonly matchesKey?: unknown;
    readonly Key?: unknown;
    readonly visibleWidth?: unknown;
  };
  assert.strictEqual(typeof terminal.matchesKey, "function");
  assert.ok(terminal.Key !== undefined);
  assert.strictEqual(typeof terminal.visibleWidth, "function");
});

it("the workspace pins one effect version", async () => {
  const root = await readManifest(join(WORKSPACE_ROOT, "package.json"));
  const effect = root.catalogs?.effect;
  assert.strictEqual(effect?.["effect"], "4.2.1");
  assert.strictEqual(effect?.["@effect/vitest"], "4.2.1");
  assert.strictEqual(effect?.["@effect/platform-node"], "4.2.1");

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

it("the package ships a changeset or a changelog entry, and a grouped roadmap", async () => {
  const changesetDir = join(WORKSPACE_ROOT, ".changeset");
  const entries = await readDir(changesetDir);
  const fixed = ["@ftrdotdev/pi-tui", "@ftrdotdev/pi-tracker", "@ftrdotdev/pi-inquiry"];

  const namingDelegates: string[] = [];
  for (const entry of Arr.filter(entries, (name) => Str.endsWith(name, ".md"))) {
    const text = await readText(join(changesetDir, entry));
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    if (!Str.includes(frontmatter, '"@ftrdotdev/pi-delegates"')) continue;
    namingDelegates.push(entry);
    for (const name of fixed) {
      assert.ok(!Str.includes(frontmatter, `"${name}"`), `${entry} names ${name}`);
    }
  }

  // `changeset version` consumes the pending entries into the changelog, and the
  // release script publishes from the tree it leaves behind. A versioned tree
  // therefore proves the same rule the other way: the newest heading is the
  // version the manifest ships, so no version reaches npm without an entry.
  if (namingDelegates.length === 0) {
    const manifest = await readManifest(PACKAGE_MANIFEST);
    const changelog = await readText(join(PACKAGE_ROOT, "CHANGELOG.md"));
    const newest = /^## (\S+)$/m.exec(changelog)?.[1] ?? "";
    assert.strictEqual(
      newest,
      manifest.version,
      "no pending @ftrdotdev/pi-delegates changeset and no changelog heading for the shipped version",
    );
  }

  const roadmap = await readText(join(PACKAGE_ROOT, "ROADMAP.md"));
  for (const heading of [
    "Durability and hosts",
    "Work items and authorization",
    "Surfaces and observability",
    "Agent definitions and toolkits",
    "Isolation and execution",
  ]) {
    assert.ok(Str.includes(roadmap, heading), `roadmap names ${heading}`);
  }
});
