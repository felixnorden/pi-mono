/* oxlint-disable effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array -- a developer diagnostic: it owns its temp paths and prints to the terminal */
import { Deferred, Duration, Effect, Exit, Option, Redacted, Result, Scope } from "effect";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlane } from "../src/control/plane.ts";
import { LaunchCatalog } from "../src/runtime/session-server.ts";
import { ControlOutbox } from "../src/runtime/outbox.ts";
import { Spawner, type SpawnInvocation } from "../src/runtime/spawner.ts";
import { retryEffect } from "../src/runtime/retry.ts";
import { sweep } from "../src/transport/endpoint.ts";
import { openSupervisorRuntime } from "../src/layers.ts";
import { EMPTY_SKILL_SCAN } from "../src/domain/skills.ts";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { LaunchPlan } from "../src/transport/contract.ts";

const plan = (runId: string): LaunchPlan => ({
  request: { kind: "single", agent: "scout", task: "probe" },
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
  prompt: "probe",
  policy: { env: "inherit", paths: { deny: [], allow: [] } },
});

const sessionDir = mkdtempSync(join(tmpdir(), "pi-delegates-probe-"));
const handle = await openSupervisorRuntime({
  identity: { sessionId: "probe", sessionDir, cwd: process.cwd(), agentDir: process.cwd() },
  skills: EMPTY_SKILL_SCAN,
});
const runId = "probe-run";
const token = "probe-token";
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
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        yield* catalog.put(runId, {
          plan: plan(runId),
          provider: {
            provider: getBuiltinProviders()[0] ?? "anthropic",
            model: String(
              getBuiltinModels((getBuiltinProviders()[0] ?? "anthropic") as "anthropic")[0]?.id ??
                "claude-sonnet-4-5",
            ),
            apiKey: Redacted.make("probe-key"),
          },
        });
      }),
    ),
  );

  const invocation: SpawnInvocation = {
    entry: join(import.meta.dirname, "../src/child/launcher.mjs"),
    socketPath: handle.runtime.socketPath,
    token,
    runId,
    sessionId: "probe",
    cwd: process.cwd(),
    agentDir: join(process.cwd(), ".pi"),
    storePath,
    lockPath,
  };

  const first = await Effect.runPromise(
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

  console.log(`bound=${handle.runtime.socketPath}`);
  console.log("contract=1");
  console.log("lock=held");
  console.log(`state=${row.status} cursor=${row.feedCursor} run=${runId}`);

  const controlId = await Effect.runPromise(
    handle.run(
      Effect.gen(function* () {
        const outbox = yield* ControlOutbox;
        const queued = yield* outbox.enqueue({
          kind: "steer",
          runId,
          requestId: "probe-steer",
          message: "narrow it",
        });
        if (Result.isFailure(queued)) throw new Error(`enqueue refused: ${queued.failure.code}`);
        const applied = yield* outbox.await(queued.success);
        if (Result.isFailure(applied)) {
          throw new Error(`control unacknowledged: ${applied.failure._tag}`);
        }
        return queued.success;
      }),
    ),
  );
  console.log(`control=applied id=${controlId}`);

  const second = await Effect.runPromise(
    handle.run(
      Effect.gen(function* () {
        const spawner = yield* Spawner;
        return yield* Effect.provideService(spawner.spawn(invocation), Scope.Scope, scope);
      }),
    ),
  );
  await Effect.runPromise(
    handle.run(Deferred.await(second.exited).pipe(Effect.timeoutOption(Duration.seconds(15)))),
  );
  console.log(`second=refused pid=${second.pid}`);
  await Effect.runPromise(
    handle.run(
      Effect.gen(function* () {
        yield* first.kill;
        yield* Deferred.await(first.exited).pipe(Effect.timeoutOption(Duration.seconds(15)));
      }),
    ),
  );
  await Effect.runPromise(handle.run(Scope.close(scope, Exit.void)));
  await Effect.runPromise(handle.run(sweep([handle.runtime.runStoreDir])));
  console.log("reaped");
} finally {
  await Effect.runPromise(handle.run(Scope.close(scope, Exit.void))).catch(() => undefined);
  await handle.close();
}
