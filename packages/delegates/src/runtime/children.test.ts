/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- a fixture inspects plain values; the Effect-native forms add no coverage */
import { assert, it } from "@effect/vitest";
import { ChildProcessSpawner } from "effect/process";
import { Deferred, Effect, Layer, Record as EffectRecord } from "effect";
import type { SpawnIdentity } from "../transport/contract.ts";
import { layerKit } from "../../test-support/layer-kit.ts";
import { Children } from "./children.ts";
import { LogSinkService, type LogSink } from "./log.ts";
import { Spawner, fakeSpawnRegistry, spawnEnv } from "./spawner.ts";

const identity = (runId: string): SpawnIdentity => ({
  version: 1,
  runId,
  sessionId: "s-1",
  token: `token-${runId}`,
  cwd: "/tmp/project",
  storePath: `/tmp/sessions/runs/${runId}.sqlite`,
  lockPath: `/tmp/sessions/runs/${runId}.sqlite.lock`,
});

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const registry = fakeSpawnRegistry();
const app = Children.layer({
  entry: "/tmp/launcher.mjs",
  socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
  agentDir: "/tmp/agent",
  log,
}).pipe(Layer.provideMerge(Layer.merge(Spawner.layerTest(registry), LogSinkService.layer(log))));

const perTest = it.layer(layerKit(app), { buildPerTest: true });

const reset = () => {
  registry.invocations.length = 0;
  registry.handles.clear();
  log.lines.length = 0;
};

perTest("the spawn table", (it) => {
  it.effect("a claim's ensure spawns one child from its identity and no credential", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;

      yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 1);
      const invocation = registry.invocations[0];
      assert.ok(invocation !== undefined);
      assert.strictEqual(invocation.socketPath, "/tmp/sessions/pi-delegates-s-1-7.sock");
      assert.strictEqual(invocation.token, "token-run-1");
      assert.strictEqual(invocation.runId, "run-1");
      assert.strictEqual(invocation.storePath, "/tmp/sessions/runs/run-1.sqlite");
      assert.strictEqual(invocation.lockPath, "/tmp/sessions/runs/run-1.sqlite.lock");
      const env = spawnEnv(invocation);
      const secrets = EffectRecord.keys(env).filter((key) => /key/i.test(key));
      assert.deepStrictEqual(secrets, []);
    }),
  );

  it.effect("a second ensure keeps the live child and spawns nothing", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;

      const first = yield* children.ensure(identity("run-1"));
      const second = yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 1);
      assert.strictEqual(first, second);
    }),
  );

  it.effect("a child leaves the table when its handle reports exit", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      const handle = yield* children.ensure(identity("run-1"));

      yield* Deferred.succeed(handle.exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.orDie);
      yield* Effect.yieldNow;
      // A fresh ensure after the exit starts the run's next process, from the same row.
      yield* children.ensure(identity("run-1"));

      assert.strictEqual(registry.invocations.length, 2);
    }),
  );

  it.effect("a park reaps the child with its reason and forgets it", () =>
    Effect.gen(function* () {
      reset();
      const children = yield* Children;
      yield* children.ensure(identity("run-1"));

      yield* children.reap("run-1", "park");

      const live = yield* children.live("run-1");
      assert.strictEqual(live, false);
      const reaped = log.lines.find((line) => line.code === "child.reaped");
      assert.ok(reaped !== undefined);
      assert.deepStrictEqual(reaped.fields, { runId: "run-1", reason: "park" });
    }),
  );
});
