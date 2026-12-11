/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record, effecttsgo/prefer-effect-string -- a fixture inspects plain values; the Effect-native forms add no coverage */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  SPAWN_ENV,
  Spawner,
  fakeSpawnRegistry,
  renderSpawn,
  type SpawnInvocation,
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
const perTest = it.layer(Spawner.layerTest(registry), { buildPerTest: true });

perTest("spawn", (it) => {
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

it("the token rides the environment and never the argv", () => {
  const rendered = renderSpawn(invocation(), "/usr/bin/node");

  assert.strictEqual(rendered.env[SPAWN_ENV.token], "token-1");
  assert.deepStrictEqual(rendered.args, ["/tmp/launcher.mjs"]);
  assert.ok(!rendered.args.some((argument) => argument.includes("token-1")));
  assert.ok(!Object.keys(rendered.env).some((key) => /credential|api.?key|secret/i.test(key)));
  assert.strictEqual(rendered.cwd, "/tmp/project");
  assert.strictEqual(rendered.command, "/usr/bin/node");
});
