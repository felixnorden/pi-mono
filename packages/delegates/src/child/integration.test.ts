/* oxlint-disable effecttsgo/global-date, effecttsgo/unnecessary-effect-gen -- the test measures a real process start with wall-clock time */
/* oxlint-disable effecttsgo/async-function -- the test drives the promise-shaped supervisor handle and a real child process */
import { assert, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Option, Redacted, Scope } from "effect";
import { join, existsPath, makeTempDir } from "../../test-support/platform.ts";
import { ControlPlane } from "../../src/control/plane.ts";
import { LaunchCatalog } from "../../src/runtime/session-server.ts";
import { Spawner, type SpawnInvocation } from "../../src/runtime/spawner.ts";
import { retryEffect } from "../../src/runtime/retry.ts";
import { sweep } from "../../src/transport/endpoint.ts";
import { openSupervisorRuntime } from "../../src/layers.ts";
import { DEFAULTS } from "../../src/runtime/config.ts";
import type { LaunchPlan } from "../../src/transport/contract.ts";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

const skipped = process.versions.bun !== undefined || process.platform === "win32";

/** The gate's ceiling over the spawn budget; see the cold-start test's reason. */
const COLD_START_CEILING_FACTOR = 3;
const builtinProvider = getBuiltinProviders()[0] ?? "anthropic";
const builtinModel = String(
  getBuiltinModels(builtinProvider as "anthropic")[0]?.id ?? "claude-sonnet-4-5",
);

const plan = (runId: string): LaunchPlan => ({
  request: { kind: "single", agent: "scout", task: "inspect" },
  definition: {
    name: "scout",
    role: "explorer",
    prompt: { role: "explore" },
    tools: ["read"],
    extensions: [],
    approval: { gates: [] },
  },
  toolkit: {
    definition: "scout",
    runId,
    runTaskId: 1,
    childRunId: runId,
    approval: { gates: [] },
    skills: [],
  },
  maxTurns: 40,
  prompt: "inspect",
});

interface Probe {
  readonly sessionId: string;
  readonly runId: string;
  readonly token: string;
  readonly elapsedMs: number;
}

/** Boot one child over a real socket, wait for its first state, and reap it. */
const bootAndReap = async (sessionId: string): Promise<Probe> => {
  const sessionDir = await makeTempDir(`delegates-integration-${sessionId}-`);
  const handle = await openSupervisorRuntime({
    identity: { sessionId, sessionDir, cwd: process.cwd(), agentDir: process.cwd() },
  });
  const runId = `run-${sessionId}`;
  const token = `token-${sessionId}`;
  const storePath = join(handle.runtime.runStoreDir, `${runId}.sqlite`);
  const lockPath = `${storePath}.lock`;
  const scope = await Effect.runPromise(Scope.make());

  try {
    await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const catalog = yield* LaunchCatalog;
          yield* plane.upsertRun({
            runId,
            status: "claimed",
            generation: token,
            feedCursor: 0,
            appliedControl: 0,
            createdAt: 0,
            updatedAt: 0,
          });
          yield* catalog.put(runId, {
            plan: plan(runId),
            provider: {
              provider: builtinProvider,
              model: builtinModel,
              apiKey: Redacted.make("sk-invalid"),
            },
          });
        }),
      ),
    );

    const invocation: SpawnInvocation = {
      entry: join(import.meta.dirname, "launcher.mjs"),
      socketPath: handle.runtime.socketPath,
      token,
      runId,
      sessionId,
      cwd: process.cwd(),
      agentDir: join(process.cwd(), ".pi"),
      storePath,
      lockPath,
    };

    const started = Date.now();
    const child = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const spawner = yield* Spawner;
          return yield* Effect.provideService(spawner.spawn(invocation), Scope.Scope, scope);
        }),
      ),
    );

    const row = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          return yield* retryEffect(
            Effect.gen(function* () {
              const current = yield* plane.run(runId).pipe(Effect.orDie);
              if (Option.isNone(current) || current.value.feedCursor < 1) {
                return yield* Effect.fail("waiting");
              }
              return current.value;
            }),
            { attempts: 80, everyMs: 100 },
          );
        }),
      ),
    );
    const elapsedMs = Date.now() - started;

    assert.strictEqual(row.status, "running");
    assert.strictEqual(row.feedCursor, 1);
    const lockHeld = await existsPath(lockPath);
    assert.strictEqual(lockHeld, true, "the child holds its store lock while it lives");

    await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          yield* child.kill;
          yield* Deferred.await(child.exited).pipe(Effect.timeoutOption(Duration.seconds(10)));
        }),
      ),
    );
    await Effect.runPromise(handle.run(Scope.close(scope, Exit.void)));
    await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          yield* sweep([handle.runtime.runStoreDir]);
        }),
      ),
    );
    assert.strictEqual(await existsPath(lockPath), false, "the dead lock was reclaimed");

    return { sessionId, runId, token, elapsedMs };
  } finally {
    await Effect.runPromise(handle.run(Scope.close(scope, Exit.void))).catch(() => undefined);
    await handle.close();
  }
};

it.skipIf(skipped)(
  "a real child boots over a real socket and its first state is readable (skips under Bun and on Windows)",
  async () => {
    const probe = await bootAndReap("s-1");
    assert.strictEqual(probe.sessionId, "s-1");
  },
  30_000,
);

it.skipIf(skipped)(
  "the cold-start budget holds when the jiti cache is warm (skips under Bun and on Windows)",
  async () => {
    const probe = await bootAndReap("s-2");
    // The gate is a regression ceiling, not a stopwatch: the recorded median is
    // 819 ms, and a loaded full-suite run has measured 5.1 s, so three times the
    // spawn budget fails a real regression without failing the machine.
    const ceiling = DEFAULTS.process.spawnTimeoutMs * COLD_START_CEILING_FACTOR;
    assert.ok(
      probe.elapsedMs < ceiling,
      `spawn to first state took ${probe.elapsedMs} ms, over the ${ceiling} ms ceiling`,
    );
  },
  30_000,
);
