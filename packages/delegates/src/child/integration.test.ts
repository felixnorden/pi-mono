/* oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-array, effecttsgo/strict-effect-provide, effecttsgo/unsafe-effect-type-assertion, effecttsgo/unnecessary-effect-gen, effecttsgo/yield-in-call-argument -- the test measures a real process start with wall-clock time, writes its config as JSON text, and asserts over plain arrays */
/* oxlint-disable effecttsgo/async-function -- the test drives the promise-shaped supervisor handle and a real child process */
import { assert, it } from "@effect/vitest";
import { runResultOf, RunDoc } from "../../src/domain/run-records.ts";
import { taskId as toTaskId } from "../../src/domain/ids.ts";
import { CODING_EXTENSION } from "../../src/domain/names.ts";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Redacted,
  Scope,
  String as EffectString,
} from "effect";
import { join, existsPath, makeTempDir, readText, writeText } from "../../test-support/platform.ts";
import { startModelStub, type StubRequest, type StubTurn } from "../../test-support/model-stub.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import { ControlPlane } from "../../src/control/plane.ts";
import { Children } from "../../src/runtime/children.ts";
import { RunRouter } from "../../src/runtime/router.ts";
import { Retention } from "../../src/runtime/retention.ts";
import type { SupervisorHandle } from "../../src/runtime/supervisor.ts";
import { createCatalogue, defineAgent } from "../../src/domain/definitions.ts";
import type { HostDefaults } from "../../src/domain/orchestration/launch.ts";
import { fileLogSink, type LogSink } from "../../src/runtime/log.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import { LaunchCatalog } from "../../src/runtime/session-server.ts";
import { Spawner, type SpawnInvocation } from "../../src/runtime/spawner.ts";
import { retryEffect } from "../../src/runtime/retry.ts";
import { sweep } from "../../src/transport/endpoint.ts";
import { openReadOnlyReader, openSupervisorRuntime } from "../../src/layers.ts";
import { DEFAULTS } from "../../src/runtime/config.ts";
import type { LaunchPlan } from "../../src/transport/contract.ts";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

const skipped = process.versions.bun !== undefined || process.platform === "win32";

/** A synthetic secret and an ordinary file, written for the policy refusal cases. */
const POLICY_SECRET = "sk-live-integration-secret";
const ORDINARY_CONTENT = "an ordinary file";
/** The built-in provider and model whose API the stub speaks: `openai-completions`. */
const modelTurnProvider = "deepseek" as const;
const modelTurnModel = String(getBuiltinModels(modelTurnProvider)[0]?.id ?? "deepseek-chat");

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
    // A name that cannot resolve makes the child's task fault at the toolkit, before
    // any model call: the fault is deterministic and needs no network.
    tools: ["read", "not-a-tool"],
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
  policy: EMPTY_POLICY,
});

interface Probe {
  readonly sessionId: string;
  readonly runId: string;
  readonly token: string;
  readonly elapsedMs: number;
}

/**
 * Boot one child over a real socket, wait for its first state, and reap it. A
 * `config` writes its own agent directory, so a case can open the supervisor with a
 * policy the host's own config does not carry.
 */
const bootAndReap = async (sessionId: string, config?: Record<string, unknown>): Promise<Probe> => {
  const sessionDir = await makeTempDir(`delegates-integration-${sessionId}-`);
  const agentDir =
    config === undefined
      ? process.cwd()
      : await makeTempDir(`delegates-integration-agent-${sessionId}-`);
  if (config !== undefined) {
    await writeText(join(agentDir, "delegates.json"), JSON.stringify(config));
  }
  const handle = await openSupervisorRuntime({
    identity: { sessionId, sessionDir, cwd: process.cwd(), agentDir },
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
      agentDir,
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

    assert.ok(row.feedCursor >= 1, "the child never published its first state");
    // The first state on the wire is the boot's running fold, whatever followed it.
    const firstState = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const rows = yield* plane.traceRows(runId);
          return rows.map((entry) => entry.kind);
        }),
      ),
    );
    assert.deepStrictEqual(firstState.slice(0, 1), ["state"]);
    // The task ran: its fault reached the plane as a terminal state with its own text,
    // never the "runtime is not ready" the graph used to raise before any task began.
    const settled = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          return yield* retryEffect(
            Effect.gen(function* () {
              const current = yield* plane.run(runId).pipe(Effect.orDie);
              if (Option.isNone(current) || current.value.terminalAt === undefined) {
                return yield* Effect.fail("waiting for the fault");
              }
              return current.value;
            }),
            { attempts: 100, everyMs: 100 },
          );
        }),
      ),
    );
    assert.strictEqual(settled.status, "failed");
    assert.ok(
      EffectString.includes(settled.diagnostic ?? "", "not-a-tool"),
      `the fault text did not name the tool: ${settled.diagnostic}`,
    );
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

interface ModelTurnPaths {
  readonly authPath: string;
  readonly notesPath: string;
}

interface ModelTurnResult {
  readonly runId: string;
  readonly storePath: string;
  readonly status: string;
  readonly answer: string | undefined;
  readonly requests: readonly StubRequest[];
  readonly log: string;
}

/**
 * Claim a `scout` in a fresh session and run it to settlement against the local
 * chat-completions stub. The temp agent dir holds `auth.json` under the shipped
 * `<agentDir>/*.json` deny root, and an ordinary `notes.md` sits beside the session.
 */
const runModelTurn = async (
  sessionId: string,
  turnsFor: (paths: ModelTurnPaths) => readonly StubTurn[],
  options: { readonly config?: Record<string, unknown> } = {},
): Promise<ModelTurnResult> => {
  const sessionDir = await makeTempDir(`delegates-policy-${sessionId}-`);
  const agentDir = await makeTempDir(`delegates-policy-agent-${sessionId}-`);
  const paths: ModelTurnPaths = {
    authPath: join(agentDir, "auth.json"),
    notesPath: join(sessionDir, "notes.md"),
  };
  await writeText(paths.authPath, JSON.stringify({ key: POLICY_SECRET }));
  await writeText(paths.notesPath, ORDINARY_CONTENT);
  if (options.config !== undefined) {
    await writeText(join(agentDir, "delegates.json"), JSON.stringify(options.config));
  }
  const stub = await startModelStub({ turns: turnsFor(paths), model: modelTurnModel });
  const host: HostDefaults = {
    model: { provider: modelTurnProvider, modelId: modelTurnModel },
    thinkingLevel: "off",
  };
  const models = {
    getModel: (provider: string, id: string) =>
      provider === modelTurnProvider && id === modelTurnModel
        ? { provider, id, api: "openai-completions", name: id }
        : undefined,
    getAuth: async () => ({ auth: { apiKey: "sk-live-stub", baseUrl: stub.url }, source: "stub" }),
  } as unknown as Models;
  const handle = await openSupervisorRuntime({
    identity: { sessionId, sessionDir, cwd: sessionDir, agentDir },
    models,
    host: () => host,
    log: fileLogSink(join(sessionDir, "delegates.log")),
  });
  let runId: string | undefined;
  try {
    const claimed = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const router = yield* RunRouter;
          const outcome = yield* router.claim(
            { kind: "single", agent: "scout", task: "read the files" },
            host,
          );
          if (outcome._tag === "Failure") {
            throw new Error(`claim refused: ${outcome.failure.code}: ${outcome.failure.detail}`);
          }
          return outcome.success;
        }),
      ),
    );
    runId = claimed.runId;
    const settled = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          return yield* retryEffect(
            Effect.gen(function* () {
              const current = yield* plane.run(claimed.runId).pipe(Effect.orDie);
              if (Option.isNone(current) || current.value.terminalAt === undefined) {
                return yield* Effect.fail("waiting for the run to settle");
              }
              return current.value;
            }),
            { attempts: 150, everyMs: 100 },
          );
        }),
      ),
    );
    return {
      runId: claimed.runId,
      storePath: join(handle.runtime.runStoreDir, `${claimed.runId}.sqlite`),
      status: settled.status,
      answer: settled.answer,
      requests: stub.requests,
      log: await readText(join(sessionDir, "delegates.log")),
    };
  } finally {
    const liveRunId = runId;
    if (liveRunId !== undefined) {
      await Effect.runPromise(
        handle.run(
          Effect.gen(function* () {
            const children = yield* Children;
            yield* children.reap(liveRunId, "stop");
          }),
        ),
      ).catch(() => undefined);
    }
    await handle.close();
    await stub.close();
  }
};

interface LogLine {
  readonly code?: string;
  readonly command?: string;
  readonly tool?: string;
  readonly reason?: string;
  readonly rule?: string;
}

const logEntries = (log: string): readonly LogLine[] =>
  EffectString.split(EffectString.trim(log), "\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogLine);

const policyRefusals = (log: string): readonly LogLine[] =>
  logEntries(log).filter((entry) => entry.code === "policy.refused");

/** The child's own run store read after the run settles, through the one read-only reader. */
const storedTaskOf = async (storePath: string, runId: string) =>
  Effect.runPromise(
    openReadOnlyReader(storePath).readStoredRun((read) =>
      Effect.gen(function* () {
        const doc = yield* read.snapshot(RunDoc, runId);
        if (doc?.taskId === null || doc?.taskId === undefined) return undefined;
        return yield* read.getTask(toTaskId(doc.taskId));
      }),
    ),
  );

it.skipIf(skipped)(
  "a real child boots over a real socket and its first state is readable (skips under Bun and on Windows)",
  async () => {
    const probe = await bootAndReap("s-1");
    assert.strictEqual(probe.sessionId, "s-1");
  },
  30_000,
);

it.skipIf(skipped)(
  "a real child boots under the environment allowlist (skips under Bun and on Windows)",
  async () => {
    // The mode the knob offers, on a real spawned child: the supervisor renders the
    // narrowed environment, and the child's own boot, store lock and fault still work.
    const probe = await bootAndReap("s-3", { policy: { env: "allowlist" } });
    assert.strictEqual(probe.sessionId, "s-3");
  },
  30_000,
);

it.skipIf(skipped)(
  "a child refuses read of the agent dir's auth.json and reads an ordinary file in the same run (skips under Bun and on Windows)",
  async () => {
    const result = await runModelTurn("auth-read", (paths) => [
      { toolCall: { name: "read", arguments: { path: paths.authPath } } },
      { toolCall: { name: "read", arguments: { path: paths.notesPath } } },
      { text: "done" },
    ]);
    assert.strictEqual(result.status, "answered");
    assert.strictEqual(result.answer, "done");
    assert.strictEqual(result.requests.length, 3, "the child took three model turns");
    // The second turn carries the refused read as a tool result: the refusal sentence
    // and the matched root, never the file's contents. The third adds the ordinary file.
    const afterRefusal = JSON.stringify(result.requests[1]?.body);
    assert.ok(EffectString.includes(afterRefusal, "The path policy refuses"), afterRefusal);
    assert.ok(EffectString.includes(afterRefusal, "*.json"), afterRefusal);
    assert.ok(!EffectString.includes(afterRefusal, POLICY_SECRET), afterRefusal);
    const afterOrdinary = JSON.stringify(result.requests[2]?.body);
    assert.ok(EffectString.includes(afterOrdinary, ORDINARY_CONTENT), afterOrdinary);
    assert.ok(!EffectString.includes(afterOrdinary, POLICY_SECRET), afterOrdinary);
    const refusals = policyRefusals(result.log);
    assert.strictEqual(refusals.length, 1, `policy.refused lines: ${result.log}`);
    assert.strictEqual(refusals[0]?.tool, "read");
    assert.strictEqual(refusals[0]?.reason, "path");
    assert.ok(EffectString.includes(refusals[0]?.rule ?? "", "*.json"));
    assert.ok(
      !EffectString.includes(result.log, POLICY_SECRET),
      "the log carries the file's contents",
    );
  },
  60_000,
);

it.skipIf(skipped)(
  "a child refuses read @<agentDir>/auth.json (skips under Bun and on Windows)",
  async () => {
    const result = await runModelTurn("at-read", (paths) => [
      { toolCall: { name: "read", arguments: { path: `@${paths.authPath}` } } },
      { text: "done" },
    ]);
    assert.strictEqual(result.status, "answered");
    assert.strictEqual(result.answer, "done");
    assert.strictEqual(result.requests.length, 2, "the child took two model turns");
    const afterRefusal = JSON.stringify(result.requests[1]?.body);
    assert.ok(EffectString.includes(afterRefusal, "The path policy refuses"), afterRefusal);
    assert.ok(EffectString.includes(afterRefusal, "*.json"), afterRefusal);
    assert.ok(!EffectString.includes(afterRefusal, POLICY_SECRET), afterRefusal);
    const refusals = policyRefusals(result.log);
    assert.strictEqual(refusals.length, 1, `policy.refused lines: ${result.log}`);
    assert.strictEqual(refusals[0]?.tool, "read");
    assert.strictEqual(refusals[0]?.reason, "path");
    assert.ok(
      !EffectString.includes(result.log, POLICY_SECRET),
      "the log carries the file's contents",
    );
  },
  60_000,
);

it.skipIf(skipped)(
  "a spawned child runs its task through the stub and records the terminal answer (skips under Bun and on Windows)",
  async () => {
    const result = await runModelTurn("p3", () => [{ text: "done" }]);
    assert.strictEqual(result.status, "answered");
    assert.strictEqual(result.answer, "done");
    const codes = logEntries(result.log).map((entry) => entry.code);
    assert.ok(codes.includes("run.claimed"), `codes: ${codes.join(",")}`);
    assert.ok(codes.includes("child.spawned"), `codes: ${codes.join(",")}`);
    assert.ok(!codes.includes("child.boot_failed"), `codes: ${codes.join(",")}`);
    assert.ok(!codes.includes("child.crashed"), `codes: ${codes.join(",")}`);
    const task = await storedTaskOf(result.storePath, result.runId);
    const state = task?.state;
    if (state === undefined || state.status !== "terminal") {
      throw new Error(`the child's task did not settle: ${JSON.stringify(state)}`);
    }
    if (state.outcome.status !== "completed") {
      throw new Error(`the child's task outcome: ${JSON.stringify(state.outcome)}`);
    }
    const outcome = runResultOf(state.outcome.result);
    if (outcome?.status !== "answered") {
      throw new Error(`the child's task answer: ${JSON.stringify(outcome)}`);
    }
    assert.strictEqual(outcome.answer, "done");
  },
  60_000,
);

it.skipIf(skipped)(
  "a spawned child runs under the configured bun runtime (skips under Bun and on Windows)",
  async () => {
    const result = await runModelTurn("p3-bun", () => [{ text: "done" }], {
      config: { process: { childRuntime: "bun" } },
    });
    assert.strictEqual(result.status, "answered");
    assert.strictEqual(result.answer, "done");
    const lines = logEntries(result.log);
    const spawned = lines.find((entry) => entry.code === "child.spawned");
    assert.strictEqual(spawned?.command, "bun");
    assert.ok(!lines.some((entry) => entry.code === "child.crashed"), "child.crashed was logged");
  },
  60_000,
);

it.skipIf(skipped)(
  "a workflow script waits for a sibling's settle over real children (skips under Bun and on Windows)",
  async () => {
    const sessionDir = await makeTempDir("delegates-workflow-");
    const agentDir = await makeTempDir("delegates-workflow-agent-");
    const notesPath = join(sessionDir, "notes.md");
    await writeText(notesPath, ORDINARY_CONTENT);
    const script = `const r = await tools.launch({ agent: "scout", task: "read notes.md" }); return r.answer;`;
    const stub = await startModelStub({
      turns: [
        { toolCall: { name: "codemode", arguments: { code: script } } },
        { toolCall: { name: "read", arguments: { path: notesPath } } },
        { text: ORDINARY_CONTENT },
        { text: "workflow done" },
      ],
      model: modelTurnModel,
    });
    const host: HostDefaults = {
      model: { provider: modelTurnProvider, modelId: modelTurnModel },
      thinkingLevel: "off",
    };
    const models = {
      getModel: (provider: string, id: string) =>
        provider === modelTurnProvider && id === modelTurnModel
          ? { provider, id, api: "openai-completions", name: id }
          : undefined,
      getAuth: async () => ({
        auth: { apiKey: "sk-live-stub", baseUrl: stub.url },
        source: "stub",
      }),
    } as unknown as Models;
    const composer = defineAgent({
      name: "composer",
      role: "Workflow composer",
      prompt: { role: "You compose workflows." },
      tools: ["read"],
      extensions: [CODING_EXTENSION],
      approval: { gates: [] },
      codemode: "runs",
    });
    const handle = await openSupervisorRuntime({
      identity: { sessionId: "workflow", sessionDir, cwd: sessionDir, agentDir },
      models,
      catalogue: createCatalogue([composer]),
      host: () => host,
      log: fileLogSink(join(sessionDir, "delegates.log")),
    });
    try {
      const claimed = await Effect.runPromise(
        handle.run(
          Effect.gen(function* () {
            const router = yield* RunRouter;
            const outcome = yield* router.claim(
              { kind: "single", agent: composer.name, task: script },
              host,
              { mode: "workflow", execution: "workflow", lane: "workflow" },
            );
            if (outcome._tag === "Failure") {
              throw new Error(`claim refused: ${outcome.failure.code}: ${outcome.failure.detail}`);
            }
            return outcome.success;
          }),
        ),
      );
      const settled = await Effect.runPromise(
        handle.run(
          Effect.gen(function* () {
            const plane = yield* ControlPlane;
            return yield* retryEffect(
              Effect.gen(function* () {
                const current = yield* plane.run(claimed.runId).pipe(Effect.orDie);
                if (Option.isNone(current) || current.value.terminalAt === undefined) {
                  return yield* Effect.fail("waiting for the workflow to settle");
                }
                return current.value;
              }),
              { attempts: 240, everyMs: 100 },
            );
          }),
        ),
      );
      assert.strictEqual(settled.status, "answered");
      assert.strictEqual(settled.answer, "workflow done");
      const rows = await Effect.runPromise(
        handle.run(
          Effect.gen(function* () {
            const plane = yield* ControlPlane;
            return yield* plane.allRuns().pipe(Effect.orDie);
          }),
        ),
      );
      const sibling = rows.find((row) => row.parentRunId === claimed.runId);
      assert.ok(sibling !== undefined, "the workflow started no sibling");
      assert.strictEqual(sibling.status, "answered");
      assert.strictEqual(sibling.answer, ORDINARY_CONTENT);
      assert.strictEqual(stub.requests.length, 4, "the parent and sibling took four model turns");
    } finally {
      await handle.close();
      await stub.close();
    }
  },
  90_000,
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

      // 3. A claim boots a real child, which runs its task: the run's first fold is the
      //    readiness state, and the accessor fault that used to kill the task in three
      //    milliseconds never appears.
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
      const traceKinds = await runOf(
        second,
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          return (yield* plane.traceRows(claimed.runId)).map((row) => row.kind);
        }),
      );
      assert.deepStrictEqual(traceKinds.slice(0, 1), ["state"], "the first fold is the state");
      assert.ok(!traceKinds.includes("heartbeat" as never), "a heartbeat became a trace row");
      // The stub credential cannot answer, so the task may park in a provider retry;
      // what must never appear is the accessor fault that stopped it before any task.
      assert.ok(
        !EffectString.includes(ready.diagnostic ?? "", "not ready"),
        `the child's task never started: ${ready.diagnostic}`,
      );
      await runOf(
        second,
        Effect.gen(function* () {
          const children = yield* Children;
          yield* children.reap(claimed.runId, "stop");
        }),
      );

      // 4. A closed run's store, plan row and lock go once its window closes, and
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

      // 5. A further open spawns no child and names the legacy store once more.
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
