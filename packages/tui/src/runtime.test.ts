// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/process-env -- these tests pin what the live process environment held, so they read it directly */
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it, vi } from "@effect/vitest";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test joins a path outside the runtime graph */
import { join } from "node:path";
import { Array as EffectArray, Effect, Layer, Path, PlatformError } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as CP from "effect/process";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  discoverRuntimes,
  platformRuntimeEnv,
  type RuntimeEnv,
  type RuntimeInfo,
} from "./runtime.ts";

// Env-based runtimes (no marker file) would leak the host environment into
// the "no marker matches" case, so that test clears them.
const ENV_KEYS = [
  "MESON_DEVENV",
  "IN_NIX_SHELL",
  "GUIX_ENVIRONMENT",
  "CONDA_DEFAULT_ENV",
  "PIXI_ENVIRONMENT_NAME",
  "SPACK_ENV",
] as const;

/** The environment the runner started with; a stub must not outlive its test. */
const ENV_AT_MODULE_LOAD = new Map(
  EffectArray.map(ENV_KEYS, (key) => [key, process.env[key]] as const),
);

type Platform = FileSystem.FileSystem | CP.ChildProcessSpawner.ChildProcessSpawner | Path.Path;

const platformLayer = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
  NodeChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.merge(NodePath.layer, NodeFileSystem.layer)),
  ),
);

/** The production env over real platform services; env reads stay live for `vi.stubEnv`. */
const platformEnv = (
  fs: FileSystem.FileSystem,
  spawner: CP.ChildProcessSpawner.ChildProcessSpawner["Service"],
): Effect.Effect<RuntimeEnv, never, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return platformRuntimeEnv(fs, spawner, path, (name) => process.env[name]);
  });

/** Discovery over the production env (the only platform construction, D8). */
const discoverIn = (dir: string): Effect.Effect<readonly RuntimeInfo[], never, Platform> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
    const env = yield* platformEnv(fs, spawner);
    return yield* discoverRuntimes(dir, env);
  });

/** One real temp directory per test, removed when its scope closes. */
const withTempDir = <A, E>(
  use: (fs: FileSystem.FileSystem, dir: string) => Effect.Effect<A, E, Platform>,
): Effect.Effect<A, E | PlatformError.PlatformError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pi-tui-runtime-" });
      return yield* use(fs, dir);
    }),
  ).pipe(Effect.provide(platformLayer));

it.effect("returns every matching runtime in table order", () =>
  withTempDir((fs, dir) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(join(dir, "CMakeLists.txt"), "");
      const runtimes = yield* discoverIn(dir);
      assert.deepStrictEqual(
        EffectArray.map(runtimes, (r) => r.name),
        ["cpp", "c", "cmake"],
      );
    }),
  ),
);

it.effect("returns an empty list when no marker matches", () =>
  withTempDir((_fs, dir) =>
    Effect.gen(function* () {
      for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
      const found = yield* discoverIn(dir);
      assert.deepStrictEqual(found, []);
    }),
  ),
);

it("the runtime keys are restored without a finally", () => {
  for (const key of ENV_KEYS) assert.strictEqual(process.env[key], ENV_AT_MODULE_LOAD.get(key));
});

it.effect("matches env-based runtimes without a marker file", () =>
  withTempDir((_fs, dir) =>
    Effect.gen(function* () {
      vi.stubEnv("CONDA_DEFAULT_ENV", "pi-tui-test");
      const runtimes = yield* discoverIn(dir);
      assert.deepStrictEqual(
        EffectArray.map(runtimes, (r) => r.name),
        ["conda"],
      );
    }),
  ),
);

/** A one-command definition the production env can probe in a temp dir. */
const probeDef = (script: string) => ({
  name: "probe",
  files: [],
  versionCommand: {
    cmd: process.execPath,
    args: ["-e", script],
    pattern: /v(\d+\.\d+\.\d+)/,
  },
});

it.effect("the probe extracts a version through the platform env", () =>
  withTempDir((fs, dir) =>
    Effect.gen(function* () {
      const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* (yield* platformEnv(fs, spawner)).version(
        probeDef("console.log('v20.11.0')"),
        dir,
      );
      assert.strictEqual(version, "20.11.0");
    }),
  ),
);

it.effect("a version command that exits non-zero has no version", () =>
  withTempDir((fs, dir) =>
    Effect.gen(function* () {
      // Arrange: the old `execFile` rejected on this exit, so the catch made it
      // undefined; the platform string helper ignores the code, the probe must not.
      const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* (yield* platformEnv(fs, spawner)).version(
        probeDef("console.log('v20.11.0'); process.exit(1)"),
        dir,
      );
      assert.strictEqual(version, undefined);
    }),
  ),
);

it.effect("a large stdout and stderr keep the version and still drain", () =>
  withTempDir((fs, dir) =>
    Effect.gen(function* () {
      // Arrange: the version first, then 2 MiB on each pipe. An unread stream
      // blocks the child, which would hit the 2 500 ms timeout and lose it.
      const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* (yield* platformEnv(fs, spawner)).version(
        probeDef(
          EffectArray.join(
            [
              "console.log('v20.11.0')",
              "process.stdout.write('x'.repeat(2 * 1024 * 1024))",
              "process.stderr.write('y'.repeat(2 * 1024 * 1024))",
            ],
            "; ",
          ),
        ),
        dir,
      );
      assert.strictEqual(version, "20.11.0");
    }),
  ),
);

it.effect("a version past the 64 KiB cap is not found", () =>
  withTempDir((fs, dir) =>
    Effect.gen(function* () {
      // Arrange: the version sits behind 2 MiB of noise, so only the head is parsed.
      const spawner = yield* CP.ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* (yield* platformEnv(fs, spawner)).version(
        probeDef("process.stdout.write('x'.repeat(2 * 1024 * 1024)); console.log('v20.11.0')"),
        dir,
      );
      assert.strictEqual(version, undefined);
    }),
  ),
);
