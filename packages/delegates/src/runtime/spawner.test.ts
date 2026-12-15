/* oxlint-disable effecttsgo/async-function, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/multiple-effect-provide, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record, effecttsgo/prefer-effect-string, effecttsgo/strict-effect-provide -- a fixture inspects plain values and drives one real process, so it provides its two layers at this entry point and writes and reads JSON text */
import { assert, it } from "@effect/vitest";
import { Deferred, Duration, Effect } from "effect";
import { join, makeTempDir, readText } from "../../test-support/platform.ts";
import { PlatformServicesLayer } from "../../test-support/layer-kit.ts";
import {
  ALLOWLIST_ENV,
  SPAWN_ENV,
  Spawner,
  envFor,
  fakeSpawnRegistry,
  renderSpawn,
  spawnEnv,
  type SpawnInvocation,
  SpawnerTestLayer,
  SpawnerLayer,
} from "./spawner.ts";

const invocation = (runId = "run-1"): SpawnInvocation => ({
  entry: "/tmp/launcher.mjs",
  socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
  token: "token-1",
  runId,
  sessionId: "s-1",
  cwd: "/tmp/project",
  agentDir: "/tmp/agent",
  storePath: "/tmp/sessions/runs/run-1.sqlite",
  lockPath: "/tmp/sessions/runs/run-1.sqlite.lock",
});

const registry = fakeSpawnRegistry();
const PerTestLayer = it.layer(SpawnerTestLayer(registry), { buildPerTest: true });

PerTestLayer("spawn", (it) => {
  it.effect("one invocation carries identity only, and the table refuses a second spawn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* Spawner;

        yield* spawner.spawn(invocation());

        assert.deepStrictEqual(Object.keys(registry.invocations[0] ?? {}).sort(), [
          "agentDir",
          "cwd",
          "entry",
          "lockPath",
          "runId",
          "sessionId",
          "socketPath",
          "storePath",
          "token",
        ]);
        const refused = yield* spawner.spawn(invocation()).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "SpawnFailed");
        assert.strictEqual(refused.runId, "run-1");
        assert.strictEqual(registry.invocations.length, 1);
        assert.strictEqual(registry.handles.size, 1);
      }),
    ),
  );
});

it("the runtime names the command, and inherit keeps the host's own", () => {
  const inherited = renderSpawn(invocation(), "/usr/bin/node");
  assert.strictEqual(inherited.command, "/usr/bin/node", "inherit is the executable it is given");

  const forcedNode = renderSpawn(invocation(), "/usr/bin/node", "node");
  assert.strictEqual(
    forcedNode.command,
    "node",
    "a named runtime is a PATH name, not a derived path",
  );

  const forcedBun = renderSpawn(invocation(), "/usr/bin/node", "bun");
  assert.strictEqual(forcedBun.command, "bun");
  assert.deepStrictEqual(forcedBun.args, inherited.args, "the entry is the only argument");
  assert.deepStrictEqual(forcedBun.env, inherited.env, "the runtime never changes the environment");
});

it("the token rides the environment and never the argv", () => {
  const rendered = renderSpawn(invocation(), "/usr/bin/node");

  assert.strictEqual(rendered.env[SPAWN_ENV.token], "token-1");
  assert.deepStrictEqual(rendered.args, ["/tmp/launcher.mjs"]);
  assert.ok(!rendered.args.some((argument) => argument.includes("token-1")));
  assert.ok(!Object.keys(rendered.env).some((key) => /credential|api.?key|secret/i.test(key)));
  assert.strictEqual(rendered.cwd, "/tmp/project");
  assert.strictEqual(rendered.command, "/usr/bin/node");
});

/** A host environment with one of every shape an allowlist must drop or keep. */
const hostEnv: Readonly<Record<string, string | undefined>> = {
  PATH: "/usr/bin",
  HOME: "/home/tester",
  TMPDIR: "/tmp",
  SHELL: "/bin/zsh",
  TERM: "xterm-256color",
  USER: "tester",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  LC_CTYPE: "UTF-8",
  TZ: "Europe/Stockholm",
  OPENAI_API_KEY: "sk-live-openai",
  GITHUB_TOKEN: "ghp_live",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  MY_SECRET: "a secret",
  HTTPS_PROXY: "http://proxy.invalid:3128",
  NODE_OPTIONS: "--require some-hook",
};

it("inherit renders the identity only and lets the spawn extend the host's env", () => {
  const rendered = renderSpawn(invocation(), "/usr/bin/node", "inherit", "inherit");
  assert.deepStrictEqual(rendered.env, spawnEnv(invocation()));
  assert.strictEqual(rendered.command, "/usr/bin/node");
});

it("allowlist keeps exactly the named variables", () => {
  const env = envFor(invocation(), "allowlist", hostEnv);
  assert.deepStrictEqual(
    Object.keys(env).sort(),
    [
      ...ALLOWLIST_ENV,
      ...Object.keys(SPAWN_ENV).map((name) => SPAWN_ENV[name as keyof typeof SPAWN_ENV]),
    ].sort(),
  );
  // Every identity value is present and wins over a same-named host entry.
  const identity = spawnEnv(invocation());
  for (const [name, value] of Object.entries(identity)) {
    assert.strictEqual(env[name], value, `${name} carries the identity`);
  }
});

it("a secret-shaped variable never survives allowlist", () => {
  const env = envFor(invocation(), "allowlist", hostEnv);
  for (const name of [
    "OPENAI_API_KEY",
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "SSH_AUTH_SOCK",
    "MY_SECRET",
    "HTTPS_PROXY",
    "NODE_OPTIONS",
  ]) {
    assert.strictEqual(env[name], undefined, `${name} is gone`);
  }
});

it("a spawn's env mode overrides the layer's mode", async () => {
  const root = await makeTempDir("delegates-spawn-mode-");
  const entry = join(import.meta.dirname, "../../test-support/fixtures/spawn/env-writer.mjs");
  const out = join(root, "env.json");
  const program = Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* Spawner;
      const child = yield* spawner.spawn({ ...invocation(), entry, cwd: root }, "allowlist");
      yield* Deferred.await(child.exited).pipe(Effect.timeoutOption(Duration.seconds(30)));
    }),
  ).pipe(Effect.provide(SpawnerLayer("inherit", "inherit")), Effect.provide(PlatformServicesLayer));
  await Effect.runPromise(program);

  const carried = JSON.parse(await readText(out)) as readonly string[];
  for (const name of [
    "OPENAI_API_KEY",
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "SSH_AUTH_SOCK",
    "HTTPS_PROXY",
    "NODE_OPTIONS",
  ]) {
    assert.ok(!carried.includes(name), `${name} survived the per-spawn allowlist`);
  }
  assert.ok(carried.includes("PATH"), "the child still finds its executables");
});

it("an allowlisted child really has no inherited secret", async () => {
  // One short-lived Node process through the production spawner: it writes its own
  // environment's names to a file, and the file is the whole assertion.
  const root = await makeTempDir("delegates-spawn-env-");
  // The probe is a committed fixture, so this test file imports no `node:` module.
  const entry = join(import.meta.dirname, "../../test-support/fixtures/spawn/env-writer.mjs");
  const out = join(root, "env.json");
  const program = Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* Spawner;
      const child = yield* spawner.spawn({ ...invocation(), entry, cwd: root });
      yield* Deferred.await(child.exited).pipe(Effect.timeoutOption(Duration.seconds(30)));
    }),
  ).pipe(
    Effect.provide(SpawnerLayer("inherit", "allowlist")),
    Effect.provide(PlatformServicesLayer),
  );
  await Effect.runPromise(program);

  const carried = JSON.parse(await readText(out)) as readonly string[];
  for (const name of [
    "OPENAI_API_KEY",
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "SSH_AUTH_SOCK",
    "HTTPS_PROXY",
    "NODE_OPTIONS",
  ]) {
    assert.ok(!carried.includes(name), `${name} survived the allowlist`);
  }
  assert.ok(carried.includes("PATH"), "the child still finds its executables");
  for (const name of Object.values(SPAWN_ENV)) {
    assert.ok(carried.includes(name), `${name} reaches the child`);
  }
});
