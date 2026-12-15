/* oxlint-disable effecttsgo/yield-in-call-argument -- a row asserts the yielded verdict in the same line it reads, so the table stays one row per case */
import { assert, it } from "@effect/vitest";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  Array as EffectArray,
  Effect,
  Layer,
  Option,
  Order,
  PlatformError,
  Record as EffectRecord,
  Result,
  String as EffectString,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import { layerKit } from "../../test-support/layer-kit.ts";
import { join, makeDir, makeTempDir, symlinkTo, writeText } from "../../test-support/platform.ts";
import { DEFAULTS } from "../runtime/config.ts";
import type { ResolvedPolicy } from "../transport/contract.ts";
import {
  decide,
  inspectedPath,
  isEmptyPolicy,
  normalizeCallPath,
  parseRoot,
  resolveRoots,
  TOOL_POLICY,
  type PlatformKind,
} from "./policy.ts";

/**
 * The policy table: one row per way a delegated path can be refused or allowed.
 * Every row names its platform, so the darwin and win32 normalisation runs on any
 * host. This table is the whole correctness surface of the layer.
 */
const suite = it.layer(layerKit(Layer.empty));

/** A file URL for a host path, on either path separator. */
const fileUrlOf = (path: string): string =>
  `file:///${EffectString.replace(EffectString.replaceAll(path, "\\", "/"), /^\/+/, "")}`;

interface Fixture {
  readonly home: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly policy: ResolvedPolicy;
  /** The roots a row adds to the shipped pair, before `resolveRoots` canonicalises them. */
  readonly deny: readonly string[];
  readonly allow: readonly string[];
}

/** One workspace shaped like the roots the policy names: a home, a repo and the agent dir. */
/* oxlint-disable-next-line effecttsgo/async-function -- a fixture is a promise-shaped host call, as its siblings are */
const makeFixture = async (
  extra: { readonly deny?: readonly string[]; readonly allow?: readonly string[] } = {},
): Promise<Omit<Fixture, "policy">> => {
  const root = await makeTempDir("delegates-policy-");
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await makeDir(join(home, ".ssh"));
  await makeDir(join(home, ".aws"));
  await makeDir(join(workspace, "src"));
  await makeDir(join(workspace, "certs"));
  await makeDir(agentDir);
  await writeText(join(home, ".ssh", "id_rsa"), "PRIVATE KEY");
  await writeText(join(home, ".aws", "README"), "how to configure the cli");
  await writeText(join(agentDir, "auth.json"), '{"key":"sk-live-file"}');
  await writeText(join(workspace, ".env"), "SECRET=1");
  await writeText(join(workspace, ".env.example"), "SECRET=");
  await writeText(join(workspace, "src", "child.ts"), "export const main = 1;");
  return {
    home,
    workspace,
    agentDir,
    deny: extra.deny ?? [],
    allow: extra.allow ?? [],
  };
};

const resolveFor = (fixture: Omit<Fixture, "policy">) =>
  resolveRoots(
    {
      env: "inherit",
      paths: {
        deny: [...DEFAULTS.policy.paths.deny, ...fixture.deny],
        allow: [...DEFAULTS.policy.paths.allow, ...fixture.allow],
      },
    },
    { agentDir: fixture.agentDir, home: fixture.home },
  );

/** One row's answer: allowed, or refused for the reason the row names. */
const verdict = (
  fixture: Fixture,
  request: { readonly tool: string; readonly path: string },
  cwd: string = fixture.workspace,
  platform: PlatformKind = "linux",
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.map(decide(request, fixture.policy, cwd, platform, fixture.home), (decision) =>
    decision.allowed ? "allowed" : decision.cause,
  );

suite((it) => {
  it.effect("a path inside a denied root is refused", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const policy = yield* resolveFor(fixture);
      const resolved: Fixture = { ...fixture, policy };
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.agentDir, "auth.json") }),
        "root",
      );
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.home, ".ssh", "id_rsa") }),
        "root",
      );
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.workspace, ".env") }),
        "root",
      );
      assert.strictEqual(
        yield* verdict(resolved, {
          tool: "read",
          path: join(fixture.workspace, "certs", "site.pem"),
        }),
        "root",
      );
    }),
  );

  it.effect("a path outside every denied root is allowed", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(resolved, {
          tool: "read",
          path: join(fixture.workspace, "src", "child.ts"),
        }),
        "allowed",
      );
    }),
  );

  it.effect("an allow entry overrides a deny for its run", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = {
        ...fixture,
        policy: yield* resolveFor({ ...fixture, allow: [join(fixture.workspace, ".env.example")] }),
      };
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.workspace, ".env.example") }),
        "allowed",
      );
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.workspace, ".env") }),
        "root",
      );
    }),
  );

  it.effect("a relative path resolves against the call's cwd", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      // The same relative text names a different file in each directory.
      assert.strictEqual(yield* verdict(resolved, { tool: "read", path: ".env" }), "root");
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: "src/child.ts" }),
        "allowed",
      );
      // The shipped `.env` root is any-depth, so a subdirectory copy is refused too.
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: ".env" }, join(fixture.workspace, "src")),
        "root",
      );
    }),
  );

  it.effect("a .. whose target exists is resolved as a real path", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() => makeDir(join(fixture.home, "docs")));
      assert.strictEqual(
        yield* verdict(
          resolved,
          { tool: "read", path: "../.ssh/id_rsa" },
          join(fixture.home, "docs"),
        ),
        "root",
      );
    }),
  );

  it.effect("a .. whose target does not exist is denied", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: "src/missing/../child.ts" }),
        "traversal",
      );
    }),
  );

  it.effect("a .. across a symlink is refused where the text and the kernel disagree", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      // The text collapses to <workspace>/id_rsa, which no root denies; the kernel
      // opens <home>/id_rsa, which does not exist, so the path is refused (D12).
      yield* Effect.promise(() =>
        symlinkTo(join(fixture.home, ".ssh"), join(fixture.workspace, "link")),
      );
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: "link/../id_rsa" }),
        "traversal",
      );
    }),
  );

  it.effect("a file URL and a ~user path resolve the way the tools resolve them", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(
          resolved,
          { tool: "read", path: fileUrlOf(join(fixture.home, ".ssh", "id_rsa")) },
          fixture.workspace,
          process.platform === "win32" ? "win32" : "linux",
        ),
        "root",
      );
      // A `~user` name is relative to cwd for the tool; a workspace symlink named
      // `~user` can therefore point at the denied home directory.
      yield* Effect.promise(() =>
        symlinkTo(join(fixture.home, ".ssh"), join(fixture.workspace, "~user")),
      );
      assert.strictEqual(yield* verdict(resolved, { tool: "read", path: "~user/id_rsa" }), "root");
    }),
  );

  it.effect("a .. path is checked at the lexical path the tool opens", () =>
    Effect.gen(function* () {
      const base = yield* Effect.promise(() => makeFixture());
      yield* Effect.promise(() => writeText(join(base.workspace, "id_rsa"), "LOCAL"));
      yield* Effect.promise(() => writeText(join(base.home, "id_rsa"), "OUTSIDE"));
      yield* Effect.promise(() => symlinkTo(join(base.home, ".ssh"), join(base.workspace, "dir")));
      const resolved: Fixture = {
        ...base,
        policy: yield* resolveFor({ ...base, deny: [join(base.workspace, "id_rsa")] }),
      };
      // The kernel resolves `dir/../id_rsa` to <home>/id_rsa (outside the deny root),
      // while the tool's lexical resolver opens <workspace>/id_rsa (inside it).
      assert.strictEqual(yield* verdict(resolved, { tool: "read", path: "dir/../id_rsa" }), "root");
    }),
  );

  it.effect("a read variant is resolved the way the read tool opens it", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() =>
        symlinkTo(join(fixture.home, ".ssh"), join(fixture.workspace, "foo\u2019")),
      );
      // The exact straight-quote path does not exist; read falls back to the
      // curly-quote variant, which points into the denied home directory.
      assert.strictEqual(yield* verdict(resolved, { tool: "read", path: "foo'/id_rsa" }), "root");
      // write does not try read's variants, so the same text is not refused there.
      assert.strictEqual(
        yield* verdict(resolved, { tool: "write", path: "foo'/id_rsa" }),
        "allowed",
      );
    }),
  );

  it.effect("a symlink into a denied root is refused", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() =>
        symlinkTo(join(fixture.home, ".ssh"), join(fixture.workspace, "keys")),
      );
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.workspace, "keys", "id_rsa") }),
        "root",
      );
    }),
  );

  it.effect("a deny root reached through a symlink still refuses the canonical target", () =>
    Effect.gen(function* () {
      const base = yield* Effect.promise(() => makeFixture());
      // The root is a symlink: `resolveRoots` realpaths it once, so the canonical
      // target is what every later call is compared against (D11, D31).
      yield* Effect.promise(() =>
        symlinkTo(join(base.home, ".ssh"), join(base.workspace, "vault")),
      );
      const policy = yield* resolveFor({ ...base, deny: [join(base.workspace, "vault")] });
      const resolved: Fixture = { ...base, policy };
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(base.home, ".ssh", "id_rsa") }),
        "root",
      );
    }),
  );

  it.effect("a write target that does not exist yet is compared as an absolute path", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() => writeText(join(fixture.workspace, ".env"), "SECRET=1"));
      assert.strictEqual(
        yield* verdict(resolved, { tool: "write", path: join(fixture.workspace, ".env") }),
        "root",
      );
    }),
  );

  it.effect("an @-prefixed path is resolved the way the tool resolves it", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(resolved, {
          tool: "read",
          path: `@${join(fixture.home, ".ssh", "id_rsa")}`,
        }),
        "root",
      );
      assert.strictEqual(yield* verdict(resolved, { tool: "read", path: "@.env" }), "root");
      // The tools fold Unicode spaces before they open the path, so the policy does too.
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: "name\u202Fspaces/.env" }),
        "root",
      );
    }),
  );

  it.effect("a bare directory root refuses the files beneath it", () =>
    Effect.gen(function* () {
      const base = yield* Effect.promise(() => makeFixture());
      const secrets = join(base.workspace, "secrets");
      const key = join(secrets, "key.txt");
      yield* Effect.promise(() => makeDir(secrets));
      yield* Effect.promise(() => writeText(key, "hidden"));
      const denied = yield* resolveFor({ ...base, deny: [secrets] });
      assert.strictEqual(
        yield* verdict({ ...base, policy: denied }, { tool: "read", path: key }),
        "root",
      );
      // An allow on the same path wins, because allow is checked first (D37).
      const allowed = yield* resolveFor({ ...base, deny: [secrets], allow: [key] });
      assert.strictEqual(
        yield* verdict({ ...base, policy: allowed }, { tool: "read", path: key }),
        "allowed",
      );
    }),
  );

  it.effect("a new file under a symlinked directory is refused", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() =>
        symlinkTo(join(fixture.home, ".ssh"), join(fixture.workspace, "link")),
      );
      // The leaf does not exist: the kernel would create it inside the deny root.
      assert.strictEqual(
        yield* verdict(resolved, { tool: "write", path: "link/authorized_keys" }),
        "root",
      );
    }),
  );

  it.effect("a Windows-style path is compared through the /-rooted form", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(
          resolved,
          { tool: "read", path: "C:\\repo\\.env" },
          fixture.workspace,
          "win32",
        ),
        "root",
      );
      // A different drive-letter case is the same drive.
      assert.strictEqual(
        yield* verdict(
          resolved,
          { tool: "read", path: "c:/repo/keys/site.pem" },
          fixture.workspace,
          "win32",
        ),
        "root",
      );
    }),
  );

  it.effect("a win32 drive-root path keeps one slash when canonicalised", () =>
    Effect.gen(function* () {
      const windowsFs = FileSystem.makeNoop({
        realPath: (path) =>
          path === "C:/"
            ? Effect.succeed("C:\\")
            : path === "C:/repo/.env"
              ? Effect.succeed("C:\\repo\\.env")
              : path === "C:/repo"
                ? Effect.succeed("C:\\repo")
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "realPath",
                      pathOrDescriptor: path,
                    }),
                  ),
      });
      const policy = yield* resolveRoots(
        { env: "inherit", paths: { deny: ["C:/**"], allow: [] } },
        { agentDir: "C:/agent" },
      ).pipe(Effect.provideService(FileSystem.FileSystem, windowsFs));
      const decision = yield* decide(
        { tool: "read", path: "C:\\repo\\.env" },
        policy,
        "C:\\repo",
        "win32",
      ).pipe(Effect.provideService(FileSystem.FileSystem, windowsFs));
      assert.deepStrictEqual(decision, { allowed: false, cause: "root", rule: "C:/**" });
    }),
  );

  it.effect("an any-depth root carries a leading /**", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      assert.strictEqual(
        yield* verdict(resolved, { tool: "read", path: join(fixture.workspace, "src", ".env") }),
        "root",
      );
      // The variant root denies the siblings, and the shipped template allow still
      // wins over it at any depth (D15, D34).
      assert.strictEqual(
        yield* verdict(resolved, {
          tool: "read",
          path: join(fixture.workspace, "src", ".env.local"),
        }),
        "root",
      );
      assert.strictEqual(
        yield* verdict(resolved, {
          tool: "read",
          path: join(fixture.workspace, "src", ".env.example"),
        }),
        "allowed",
      );
      // The relative form never reaches this table: it does not parse (D35).
      assert.ok(Result.isFailure(parseRoot("**/.env")));
    }),
  );

  it.effect("a tool without a path argument is allowed and never inspected", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      // The policy does not inspect a shell's path; layer 3's OS sandbox binds `bash` (D7).
      assert.strictEqual(TOOL_POLICY.bash, "never");
      assert.ok(Option.isNone(inspectedPath("bash", { command: "cat ~/.ssh/id_rsa" })));
      assert.ok(Option.isSome(inspectedPath("read", { path: "x" })));
      assert.strictEqual(resolved.policy.paths.deny.length > 0, true);
    }),
  );

  it.effect("a case variant is refused on a case-insensitive file system", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      for (const platform of ["darwin", "win32"] as const) {
        assert.strictEqual(
          yield* verdict(
            resolved,
            { tool: "read", path: join(fixture.home, ".SSH", "id_rsa") },
            fixture.workspace,
            platform,
          ),
          "root",
          `${platform} folds the case of a denied root`,
        );
      }
    }),
  );

  it("the tool table covers every coding tool", () => {
    const names = EffectArray.map(CodingTools.tools ?? [], (tool) => tool.name);
    for (const name of names) {
      assert.ok(
        TOOL_POLICY[name] === "path" || TOOL_POLICY[name] === "never",
        `the table classifies ${name}`,
      );
    }
    // A stale row is a defect too: the table names exactly the coding tools.
    // One sorted list of each, so the two compare as sets.
    assert.deepStrictEqual(
      EffectArray.sort(EffectRecord.keys(TOOL_POLICY), Order.String),
      EffectArray.sort(names, Order.String),
    );
  });

  it("the environment, login and nested-JSON roots refuse their own forms", () =>
    Effect.gen(function* () {
      const fixture = { ...(yield* Effect.promise(() => makeFixture())), policy: undefined };
      const resolved: Fixture = { ...fixture, policy: yield* resolveFor(fixture) };
      yield* Effect.promise(() => makeDir(join(fixture.agentDir, "config")));
      for (const path of [
        join(fixture.workspace, ".envrc"),
        join(fixture.workspace, "prod.env"),
        join(fixture.home, ".pgpass"),
        join(fixture.agentDir, "config", "credentials.json"),
      ]) {
        assert.strictEqual(yield* verdict(resolved, { tool: "read", path }), "root", path);
      }
    }));

  it("the normalisation mirrors the tools and an empty policy denies nothing", () => {
    assert.strictEqual(normalizeCallPath("@~/.ssh/id_rsa"), "~/.ssh/id_rsa");
    assert.strictEqual(normalizeCallPath("name\u202Fspaces"), "name spaces");
    assert.strictEqual(normalizeCallPath("@@two"), "@two");
    assert.ok(isEmptyPolicy({ env: "inherit", paths: { deny: [], allow: [] } }));
    assert.ok(!isEmptyPolicy({ env: "inherit", paths: { deny: ["/x"], allow: [] } }));
  });
});
