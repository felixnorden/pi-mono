/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
  Config,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  PlatformError,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { fakeObservations } from "../test-support/fake-observations.ts";
import { inspectorClock } from "../test-support/inspector-clock.ts";
import { stubHostSource } from "../test-support/stub-model-source.ts";
import { makeStubPi } from "../test-support/stub-pi.ts";
import { supervisorHandleFor } from "../test-support/supervisor-handle.ts";
import { createCatalogue, defineAgent } from "./domain/definitions.ts";
import { CODING_EXTENSION } from "./domain/names.ts";
import type { HostDefaults } from "./domain/orchestration/launch.ts";
import type { RunView } from "./domain/view.ts";
import { ControlPlane } from "./control/plane.ts";
import type { RunRow } from "./control/schema.ts";
import { registerDelegateTools } from "./extension/tools.ts";
import { Inspector, liveAddress, type InspectorReadFailed } from "./presentation/inspector.ts";
import { nullLogSink } from "./runtime/log.ts";
import { HostModelAdapter } from "./runtime/models.ts";
import { RunRouter } from "./runtime/router.ts";
import { type SessionRuntime } from "./runtime/session.ts";
import { openTestSession, type TestSession } from "../test-support/seams.ts";

/**
 * Four behaviour goldens, recorded once from the tree before the composition
 * rework and diffed by every later slice. A plain run is verify-only: the files
 * change only under an explicit `GOLDENS=record`.
 */
const suite = it.layer(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer));

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const catalogue = (): ReturnType<typeof createCatalogue> => createCatalogue([deployer]);

/** The recorded shape: two-space JSON, the format the checked-in files carry. */
const GOLDEN_JSON = Schema.fromJsonString(Schema.Unknown, { space: 2 });

const golden = <E>(
  name: string,
  produce: Effect.Effect<unknown, E, FileSystem.FileSystem | Path.Path>,
): Effect.Effect<
  void,
  E | PlatformError.PlatformError | Schema.SchemaError | Config.ConfigError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Module-relative: a bare relative path would resolve against the vitest cwd.
    const file = path.join(import.meta.dirname, "..", "test-support", "goldens", `${name}.json`);
    const value = yield* produce;
    const actual = `${yield* Schema.encodeEffect(GOLDEN_JSON)(value)}\n`;
    const mode = yield* Config.String("GOLDENS").pipe(Config.withDefault(""));
    if (mode === "record") {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, actual);
      return;
    }
    const recorded = yield* fs.readFileString(file);
    assert.strictEqual(recorded, actual);
  });

interface ToolResult {
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly details?: unknown;
}

interface RegisteredTool {
  readonly execute: (
    id: string,
    params: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface Opened {
  readonly runtime: TestSession;
  readonly tool: (name: string) => RegisteredTool;
  readonly context: unknown;
  readonly handle: ReturnType<typeof supervisorHandleFor>;
}

/** The recorded run: a gated single run the launch and control goldens both read. */
const goldenRunId = "run:s-1:16b2c0e2ac88263b#1";

const goldenView: RunView = {
  runId: goldenRunId,
  definition: "deployer",
  mode: "single",
  lane: "default",
  conversationId: 11,
  taskId: 8,
  status: "waiting",
  answer: null,
  durationMs: null,
  children: [
    {
      child: 0,
      runId: goldenRunId,
      conversationId: 11,
      taskId: 8,
      agent: "deployer",
      status: "waiting",
      answer: null,
      durationMs: null,
      maxTurns: 120,
      failure: null,
    },
  ],
  missing: [],
  gates: ["deploy"],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: 120,
  failure: null,
};

const goldenRow: RunRow = {
  runId: goldenRunId,
  lane: "default",
  definition: "deployer",
  mode: "single",
  execution: "wait",
  status: "parked",
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: 0,
};

const goldenRouter: RunRouter["Service"] = {
  claim: () =>
    Effect.succeed(
      Result.succeed({
        runId: goldenRunId,
        storePath: "/tmp/golden.sqlite",
        lockPath: "/tmp/golden.sqlite.lock",
        generation: "golden",
      }),
    ),
  read: () => Effect.succeedSome(goldenView),
  rehydrate: () => Effect.succeedNone,
  act: (_runId, verb) => Effect.succeed(Result.succeed({ controlId: 1, kind: verb.kind })),
};

/** One opened session with the launch and control tools registered against it. */
const withSession = <A, E, R>(
  use: (opened: Opened) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PlatformError.PlatformError, R | FileSystem.FileSystem | Scope.Scope> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Scoped: the directory is removed when the test's scope closes.
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "delegates-golden-" });
      const runtime = yield* Effect.promise(() =>
        openTestSession({
          identity: {
            sessionId: "s-1",
            sessionDir: directory,
            cwd: directory,
            agentDir: directory,
          },
          models: new HostModelAdapter(
            stubHostSource({
              text: "deployed",
              toolCall: { name: "bash", arguments: { command: "echo deploy" } },
            }),
          ),
          storage: new MemoryStorage(),
          catalogue: catalogue(),
        }),
      );
      const stub = makeStubPi({ settings: { packages: [] } });
      const handle = supervisorHandleFor({ router: goldenRouter });
      yield* handle
        .run(Effect.flatMap(ControlPlane, (plane) => plane.upsertRun(goldenRow)))
        .pipe(Effect.orDie);
      registerDelegateTools(stub.api, {
        supervisor: () => handle,
        catalogue: catalogue(),
        host,
        launchWaitMs: () => 25,
        log: () => nullLogSink,
      });
      const definitions = stub.registrations.toolDefinitions;
      return {
        runtime,
        context: stub.context,
        tool: (name: string) => definitions.get(name) as unknown as RegisteredTool,
        handle,
      };
    }),
    use,
    (opened) =>
      Effect.promise(async () => {
        await opened.runtime.close();
        await opened.handle.close();
      }),
  );

/** One parked single run, so every later payload carries no terminal duration. */
const parkedLaunch = (opened: Opened): Effect.Effect<ToolResult> =>
  Effect.promise(() =>
    opened
      .tool("delegate_launch")
      .execute(
        "",
        { request: { kind: "single", agent: "deployer", task: "deploy it" } },
        undefined,
        undefined,
        opened.context,
      ),
  );

const runIdOf = (result: ToolResult): string =>
  (result.details as { readonly run: RunView }).run.runId;

/** One instance from the real layer, built in a scope this test owns and closes. */
const withInspector = <A>(
  runtime: SessionRuntime,
  observe: ReturnType<typeof fakeObservations>,
  use: (inspector: Inspector["Service"]) => Effect.Effect<A>,
): Effect.Effect<A, InspectorReadFailed> =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const scope = yield* Scope.make("sequential");
      const built = yield* Effect.provideService(
        Layer.build(
          Inspector.layer({
            runtime,
            observe,
            view: async () => ({
              runs: [
                {
                  runId: "run:golden",
                  definition: "deployer",
                  mode: "single",
                  lane: "default",
                  conversationId: 10,
                  taskId: 8,
                  status: "running",
                  answer: null,
                  durationMs: null,
                  children: [],
                  missing: [],
                  gates: [],
                  requests: [],
                  diagnostic: null,
                  execution: "wait",
                  maxTurns: null,
                  failure: null,
                },
              ],
              lanes: [],
              gates: [],
              reviews: [],
              requests: [],
            }),
            now: () => 4_000,
            timers: inspectorClock(),
          }),
        ),
        Scope.Scope,
        scope,
      ).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))));
      return { inspector: Context.get(built, Inspector), scope };
    }),
    (built) => use(built.inspector),
    (built) => Scope.close(built.scope, Exit.void),
  );

suite((it) => {
  it.effect("the launch golden matches when a gated run parks", () =>
    withSession((opened) =>
      golden(
        "delegate-launch",
        Effect.map(parkedLaunch(opened), (result) => result),
      ),
    ),
  );

  it.effect("the control golden matches when a parked run is steered", () =>
    withSession((opened) =>
      golden(
        "delegate-control",
        Effect.gen(function* () {
          const launched = yield* parkedLaunch(opened);
          return yield* Effect.promise(() =>
            opened
              .tool("delegate_control")
              .execute(
                "",
                { action: "steer", run: runIdOf(launched), message: "keep going" },
                undefined,
                undefined,
                opened.context,
              ),
          );
        }),
      ),
    ),
  );

  it.effect("the invalid-control golden matches when the action misses its field", () =>
    withSession((opened) =>
      golden(
        "invalid-control",
        Effect.orDie(
          Effect.promise(() =>
            opened
              .tool("delegate_control")
              .execute("", { action: "answer" }, undefined, undefined, opened.context),
          ),
        ),
      ),
    ),
  );

  it.effect("the inspector golden matches when one publication is projected", () =>
    withSession((opened) =>
      golden(
        "inspector-publication",
        Effect.gen(function* () {
          const observe = fakeObservations();
          return yield* withInspector(opened.runtime, observe, (inspector) =>
            Effect.gen(function* () {
              const subscribed = Deferred.makeUnsafe<void>();
              const changes = yield* Stream.map(inspector.changes, (snapshot) => {
                Deferred.doneUnsafe(subscribed, Exit.void);
                return snapshot;
              }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
              yield* Deferred.await(subscribed);
              yield* Effect.sync(() => {
                observe.pushActivity(liveAddress(10), {
                  tool: "bash",
                  slot: "running",
                  turns: 1,
                  at: 1_000,
                });
              });
              const collected = yield* Fiber.join(changes);
              return [...collected].at(-1);
            }),
          );
        }),
      ),
    ),
  );
});
