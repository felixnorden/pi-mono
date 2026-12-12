/* oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-array, effecttsgo/strict-effect-provide, effecttsgo/unsafe-effect-type-assertion, effecttsgo/unnecessary-effect-gen, effecttsgo/yield-in-call-argument -- the test measures a real process start with wall-clock time, writes its config as JSON text, asserts over plain arrays, and builds the production link in its own scope */
/* oxlint-disable effecttsgo/async-function -- the test drives the promise-shaped supervisor handle and a real child process */
import { assert, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Option, Redacted, Scope } from "effect";
import { join, existsPath, makeTempDir, writeText } from "../../test-support/platform.ts";
import { ControlPlane } from "../../src/control/plane.ts";
import { Children } from "../../src/runtime/children.ts";
import { RunRouter } from "../../src/runtime/router.ts";
import { ChildLink } from "../../src/runtime/link.ts";
import { Retention } from "../../src/runtime/retention.ts";
import type { SupervisorHandle } from "../../src/runtime/supervisor.ts";
import { createCatalogue, defineAgent } from "../../src/domain/definitions.ts";
import type { HostDefaults } from "../../src/domain/orchestration/launch.ts";
import type { LogSink } from "../../src/runtime/log.ts";
import type { Models } from "@earendil-works/pi-ai/models";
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

/**
 * The plan's delivery path over a real supervisor and real children, in one
 * scenario because the steps share one session and one plane: the pre-change
 * store is named once per open and nothing is resumed from it, an overdue gate
 * and an open group are handled at open, a claim boots a child, a restart's
 * resume rebuilds the frame from the persisted plan, a workflow run mints a
 * sibling, the sibling's settle reaches the workflow child as a control message,
 * and a closed run's store, plan and lock are pruned. No model is called: the
 * sibling's terminal state is published over the same wire a child uses.
 */
it.skipIf(skipped)(
  "the plan's delivery path holds end to end (skips under Bun and on Windows)",
  async () => {
    const sessionDir = await makeTempDir("delegates-delivery-");
    const agentDir = await makeTempDir("delegates-delivery-agent-");
    const sessionId = "delivery";
    await writeText(
      join(agentDir, "delegates.json"),
      JSON.stringify({
        process: { heartbeatMs: 1_000, idleMs: 600_000, handshakeTimeoutMs: 10_000 },
        retention: { windowMs: 1_000 },
      }),
    );
    const legacyPath = join(sessionDir, `delegates-${sessionId}.sqlite`);
    const legacyBytes = "pre-change-store";
    await writeText(legacyPath, legacyBytes);

    const codes: string[] = [];
    const log: LogSink = {
      write: (_level, code) => {
        codes.push(code);
      },
    };
    const countOf = (code: string): number => codes.filter((entry) => entry === code).length;

    // One fake model and one fake key: the frame carries a value, no request is sent.
    const fakeModel = {
      provider: builtinProvider,
      id: builtinModel,
      api: "anthropic-messages",
      name: builtinModel,
    } as unknown as ReturnType<Models["getModel"]>;
    const models = {
      getModel: (provider: string, id: string) =>
        provider === builtinProvider && id === builtinModel ? fakeModel : undefined,
      // The real host read is asynchronous, so the double answers a promise too.
      getAuth: async () => ({ auth: { apiKey: "delivery-key" }, source: "stub" }),
    } as unknown as Models;
    const host: HostDefaults = {
      model: { provider: builtinProvider, modelId: builtinModel },
      thinkingLevel: "off",
    };
    const catalogue = createCatalogue([
      defineAgent({
        name: "script-runner",
        role: "programmer",
        prompt: { role: "code" },
        tools: ["read"],
        extensions: [],
        approval: { gates: [] },
        codemode: "runs",
      }),
    ]);
    const open = (): Promise<SupervisorHandle> =>
      openSupervisorRuntime({
        identity: { sessionId, sessionDir, cwd: process.cwd(), agentDir },
        models,
        catalogue,
        host: () => host,
        log,
      });
    const runOf = <A, E, R>(handle: SupervisorHandle, effect: Effect.Effect<A, E, R>): Promise<A> =>
      Effect.runPromise(handle.run(effect as Effect.Effect<A, E, never>));
    const waitFor = <A, E>(
      handle: SupervisorHandle,
      effect: Effect.Effect<A, E, ControlPlane | Children>,
      attempts = 120,
    ): Promise<A> =>
      runOf(handle, retryEffect(effect, { attempts, everyMs: 100 }) as Effect.Effect<A, E, never>);

    const first = await open();
    let second: SupervisorHandle | undefined;
    try {
      // 1. The first open names the pre-change store exactly once.
      assert.strictEqual(countOf("store.legacy"), 1, "the pre-change store is named once per open");

      // Seed what a restart finds: an overdue gate and an open group with a queued member.
      await runOf(
        first,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const at = Date.now() - 20_000;
          yield* plane.upsertRun({
            runId: "run-gate",
            sessionId,
            lane: "default",
            definition: "scout",
            mode: "single",
            execution: "wait",
            status: "parked",
            generation: "gate-generation",
            feedCursor: 2,
            appliedControl: 0,
            createdAt: at,
            updatedAt: at,
          });
          yield* plane.upsertGate({
            runId: "run-gate",
            gate: "vault-access",
            status: "pending",
            requestedAt: at,
            deadline: at + 5_000,
          });
          yield* plane.upsertGroup({
            groupId: "group-open",
            runId: "run-group",
            mode: "fanout",
            lane: "default",
            policy: "allSettled",
            status: "open",
            openedAt: at,
          });
          yield* plane.upsertGroupMember({
            groupId: "group-open",
            position: 1,
            agent: "scout",
            task: "one member",
            status: "queued",
          });
        }),
      );
      await first.close();
      const legacyAfterFirst = countOf("store.legacy");

      // 2. A reopen sweeps the overdue gate, resumes the open group and names the
      //    legacy store once more, because the file is still there.
      second = await open();
      assert.strictEqual(countOf("store.legacy"), legacyAfterFirst + 1);
      assert.ok(countOf("expiry.swept") <= 1, "one expiry pass, at most, per open");
      const restarted = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const gate = yield* plane.gateOf("run-gate", "vault-access");
          const members = yield* plane.membersOf("group-open");
          return {
            gate: Option.isNone(gate) ? "none" : gate.value.status,
            member: members[0]?.status ?? "none",
            diagnostic: members[0]?.diagnostic ?? "none",
            childRunId: members[0]?.childRunId,
          };
        }),
      );
      assert.strictEqual(restarted.gate, "expired", `the overdue gate is ${restarted.gate}`);
      assert.notStrictEqual(restarted.member, "queued", `the member is still ${restarted.member}`);
      assert.notStrictEqual(
        restarted.childRunId,
        undefined,
        `the member never got a child: ${restarted.member} ${restarted.diagnostic}`,
      );
      assert.strictEqual(countOf("group.resumed"), 1, "the open group is resumed once");

      // 3. A claim boots a real child and its first state is the readiness fold.
      const claimed = await runOf(
        second,
        Effect.gen(function* () {
          const router = yield* RunRouter;
          const outcome = yield* router.claim(
            { kind: "single", agent: "scout", task: "read nothing" },
            host,
          );
          if (outcome._tag === "Failure") throw new Error(`claim refused: ${outcome.failure.code}`);
          return outcome.success;
        }),
      );
      const ready = await waitFor(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const row = yield* plane.run(claimed.runId).pipe(Effect.orDie);
          if (Option.isNone(row) || row.value.feedCursor < 1) {
            return yield* Effect.fail(
              `waiting for the claim's first fold: ${Option.isNone(row) ? "absent" : `${row.value.status} cursor=${row.value.feedCursor}`} log=${codes.join(",")}`,
            );
          }
          return row.value;
        }),
      );
      assert.strictEqual(ready.status, "running");
      const traceKinds = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          return (yield* plane.traceRows(claimed.runId)).map((row) => row.kind);
        }),
      );
      assert.ok(!traceKinds.includes("heartbeat" as never), "a heartbeat became a trace row");

      // 4. A restart's resume rebuilds the frame from the persisted plan row.
      await runOf(
        second,
        Effect.gen(function* () {
          const catalog = yield* LaunchCatalog;
          const children = yield* Children;
          const router = yield* RunRouter;
          yield* catalog.remove(claimed.runId);
          yield* children.reap(claimed.runId, "stop");
          const resumed = yield* router.act(claimed.runId, { kind: "resume" });
          if (resumed._tag === "Failure")
            throw new Error(`resume refused: ${resumed.failure.code}`);
        }),
      );
      const resumedRow = await waitFor(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const children = yield* Children;
          const row = yield* plane.run(claimed.runId).pipe(Effect.orDie);
          const held = (yield* children.list).some((child) => child.runId === claimed.runId);
          // The child has to boot before it asks for its frame, so the rehydrate line
          // arrives after the spawn; wait for both rather than for the spawn alone.
          if (Option.isNone(row) || !held || countOf("run.rehydrated") < 1) {
            return yield* Effect.fail("waiting");
          }
          return row.value;
        }),
      );
      assert.strictEqual(resumedRow.status, "running");
      assert.ok(countOf("run.rehydrated") >= 1, "the frame was not rebuilt from the plan row");

      // 5. A workflow claim records its mode, and its child mints a sibling.
      const workflow = await runOf(
        second,
        Effect.gen(function* () {
          const router = yield* RunRouter;
          const outcome = yield* router.claim(
            { kind: "single", agent: "script-runner", task: "return 6 * 7" },
            host,
            { mode: "workflow", execution: "workflow", lane: "workflow" },
          );
          if (outcome._tag === "Failure") {
            throw new Error(`workflow refused: ${outcome.failure.detail}`);
          }
          return outcome.success;
        }),
      );
      const workflowRow = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const row = yield* plane.run(workflow.runId).pipe(Effect.orDie);
          if (Option.isNone(row)) throw new Error("the workflow row is absent");
          return row.value;
        }),
      );
      assert.strictEqual(workflowRow.mode, "workflow");
      assert.strictEqual(workflowRow.execution, "workflow");

      // The link is the production client: one connection per effect, so the scope is
      // alive while the call runs and the socket is closed afterwards.
      const workflowInvocation: SpawnInvocation = {
        entry: join(import.meta.dirname, "launcher.mjs"),
        socketPath: second.runtime.socketPath,
        token: workflow.generation,
        runId: workflow.runId,
        sessionId,
        cwd: process.cwd(),
        agentDir,
        storePath: workflow.storePath,
        lockPath: workflow.lockPath,
      };
      const sibling = await runOf(
        second,
        Effect.provide(
          Effect.gen(function* () {
            const client = yield* ChildLink;
            yield* client.bootstrap(workflowInvocation);
            const launched = yield* client.launchRun({
              request: { kind: "single", agent: "scout", task: "the sibling" },
              host,
            });
            if (launched._tag === "Failure") {
              throw new Error(`sibling refused: ${launched.failure.code}`);
            }
            return launched.success;
          }),
          ChildLink.layer(second.runtime.socketPath),
        ),
      );
      const siblingRow = await waitFor(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const row = yield* plane.run(sibling).pipe(Effect.orDie);
          // The child this claim spawned folds its own running state first; wait for
          // that cursor, then reap it, so this test owns every record after it.
          if (Option.isNone(row) || row.value.feedCursor < 1) {
            return yield* Effect.fail(
              `waiting sibling: ${Option.isNone(row) ? "absent" : `${row.value.status} cursor=${row.value.feedCursor}`} log=${codes.join(",")}`,
            );
          }
          return row.value;
        }),
        60,
      );
      assert.strictEqual(siblingRow.parentRunId, workflow.runId);
      assert.strictEqual(siblingRow.mode, "single");
      // Reap the child before publishing: it would otherwise race the record below
      // and, once killed, could leave the run with no terminal record at all.
      await runOf(
        second,
        Effect.gen(function* () {
          const children = yield* Children;
          yield* children.reap(sibling, "stop");
        }),
      );
      const siblingToken = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const store = yield* plane.store(sibling).pipe(Effect.orDie);
          if (Option.isNone(store)) throw new Error("the sibling has no store row");
          return store.value.generation;
        }),
      );

      // 6. The sibling's terminal state settles, and the settle reaches the workflow
      //    child as a control message, which marks the row delivered as applied.
      await runOf(
        second,
        Effect.provide(
          Effect.gen(function* () {
            const client = yield* ChildLink;
            yield* client.publish({
              runId: sibling,
              token: siblingToken,
              records: [
                {
                  kind: "state",
                  runId: sibling,
                  sequence: siblingRow.feedCursor + 1,
                  status: "answered",
                  at: Date.now(),
                  outcome: { status: "answered", answer: "42" },
                },
              ],
            });
          }),
          ChildLink.layer(second.runtime.socketPath),
        ),
      );
      const delivered = await waitFor(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const rows = yield* plane.allSettles().pipe(Effect.orDie);
          const served = rows.find(
            (row) => row.settledRunId === sibling && row.recipientRunId === workflow.runId,
          );
          if (served === undefined || served.deliveredAt === undefined) {
            const runs = yield* plane.allRuns().pipe(Effect.orDie);
            const view = runs
              .map(
                (run) =>
                  `${run.runId.slice(0, 8)}:${run.status}:${run.diagnostic ?? "-"}:c${run.feedCursor}`,
              )
              .join(" ");
            return yield* Effect.fail(
              `waiting for the delivery; settles=${JSON.stringify(rows)} runs=${view} log=${codes.join(",")}`,
            );
          }
          return served;
        }),
      );
      assert.strictEqual(delivered.deliveryReason, "applied");
      // The delivered fact carries the sibling's answer, not just any settle.
      assert.deepStrictEqual(JSON.parse(delivered.outcome), {
        status: "answered",
        answer: "42",
      });

      // 7. A closed run's store, plan row and lock go once its window closes, and
      //    the rollup stays readable.
      const pruned = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const retention = yield* Retention;
          const at = Date.now() - 60_000;
          const storePath = join(second!.runtime.runStoreDir, "run-old.sqlite");
          yield* plane.upsertRun({
            runId: "run-old",
            sessionId,
            lane: "default",
            definition: "scout",
            mode: "single",
            execution: "wait",
            status: "answered",
            answer: "the answer",
            feedCursor: 2,
            appliedControl: 0,
            createdAt: at,
            updatedAt: at,
            terminalAt: at,
          });
          yield* plane.upsertStore({
            runId: "run-old",
            storePath,
            lockPath: `${storePath}.lock`,
            generation: "old-generation",
          });
          yield* plane.upsertPlan("run-old", "{}", at);
          yield* Effect.promise(() => writeText(storePath, "old-store"));
          yield* Effect.promise(() =>
            writeText(
              `${storePath}.lock`,
              JSON.stringify({ pid: 999_999, generation: "old-generation", runId: "run-old" }),
            ),
          );
          const report = yield* retention.prune;
          const kept = yield* plane.run("run-old").pipe(Effect.orDie);
          return {
            pruned: report.pruned.includes("run-old"),
            planGone: Option.isNone(yield* plane.readPlan("run-old")),
            answer: Option.isSome(kept) ? kept.value.answer : undefined,
          };
        }),
      );
      assert.strictEqual(pruned.pruned, true, "the closed run was not pruned");
      assert.strictEqual(pruned.planGone, true, "the plan row survived the prune");
      assert.strictEqual(pruned.answer, "the answer", "the rollup went with the store");

      // 7b. The sibling is the run this scenario really spawned, settled and then had
      //     reaped: its store prunes once the window closes, which the lock would have
      //     blocked while its child still lived.
      const siblingPrune = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const retention = yield* Retention;
          yield* Effect.sleep(Duration.millis(1_200));
          const report = yield* retention.prune;
          const store = yield* plane.store(sibling).pipe(Effect.orDie);
          const kept = report.kept.find((entry) => entry.runId === sibling);
          return {
            pruned: report.pruned.includes(sibling),
            storeGone: Option.isNone(store),
            // Either this pass pruned it or the debounced watch already had; both
            // mean the store row is gone, which is the fact the fix guarantees.
            kept: kept === undefined ? "pruned" : kept.reason,
          };
        }),
      );
      assert.strictEqual(
        siblingPrune.storeGone,
        true,
        `the settled sibling's store row survived (${siblingPrune.kept}, pruned=${siblingPrune.pruned})`,
      );

      // 8. A further open spawns no child and names the legacy store once more.
      const beforeThird = countOf("store.legacy");
      await second.close();
      second = undefined;
      const third = await open();
      try {
        assert.strictEqual(countOf("store.legacy"), beforeThird + 1);
        const quiet = await runOf(
          third,
          Effect.gen(function* () {
            const children = yield* Children;
            return yield* children.list;
          }),
        );
        assert.deepStrictEqual(quiet, [], "an open spawned a child");
      } finally {
        await third.close();
      }
    } finally {
      if (second !== undefined) await second.close().catch(() => undefined);
    }
  },
  120_000,
);
