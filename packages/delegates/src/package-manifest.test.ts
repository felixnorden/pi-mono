import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, it } from "@effect/vitest";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_MANIFEST = join(PACKAGE_ROOT, "package.json");
const WORKSPACE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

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
  JSON.parse(await readFile(path, "utf8")) as Manifest;

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

it("the manifest points Pi at paths that exist", async () => {
  const manifest = await readManifest(PACKAGE_MANIFEST);

  assert.strictEqual(manifest.name, "@ftrdotdev/pi-delegates");
  assert.strictEqual(manifest.publishConfig?.access, "public");
  assert.ok(manifest.files?.includes("examples"), "the package publishes examples");
  assert.ok(
    manifest.files?.includes("OPERATIONS.md"),
    "the package publishes the operations guide",
  );
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-durable"], "1.6.0");
  assert.strictEqual(manifest.dependencies?.["@earendil-works/pi-codemode"], "catalog:pi");
  assert.strictEqual(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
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
  assert.ok(Array.isArray(component.render(10)));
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
  assert.strictEqual(effect?.["effect"], "4.1.5");
  assert.strictEqual(effect?.["@effect/vitest"], "4.1.5");
  assert.strictEqual(effect?.["@effect/platform-node"], "4.1.5");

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

it("the package ships at least one changeset and a grouped roadmap", async () => {
  const changesetDir = join(WORKSPACE_ROOT, ".changeset");
  const entries = await readdir(changesetDir);
  const fixed = ["@ftrdotdev/pi-tui", "@ftrdotdev/pi-tracker", "@ftrdotdev/pi-inquiry"];

  const namingDelegates: string[] = [];
  for (const entry of entries.filter((name) => name.endsWith(".md"))) {
    const text = await readFile(join(changesetDir, entry), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    if (!frontmatter.includes('"@ftrdotdev/pi-delegates"')) continue;
    namingDelegates.push(entry);
    for (const name of fixed) {
      assert.ok(!frontmatter.includes(`"${name}"`), `${entry} names ${name}`);
    }
  }
  assert.ok(namingDelegates.length >= 1, "no @ftrdotdev/pi-delegates changeset");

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
