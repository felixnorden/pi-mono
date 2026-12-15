/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/yield-in-call-argument -- a fixture keeps plain arrays and asserts yielded values inline */
import { assert, it } from "@effect/vitest";
import { createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { GATE_GUARD_EXTENSION } from "../domain/names.ts";
import {
  Array as Arr,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { ControlPlane, ControlPlaneTestLayer } from "../control/plane.ts";
import { createCatalogue, defineAgent } from "../domain/definitions.ts";
import { SkillsCatalogue } from "../domain/skills.ts";
import {
  AdmissionRefused,
  type AdmissionRoom,
  AdmissionServiceTestLayer,
} from "./admission-service.ts";
import { childrenRecorder, ChildrenTestLayer } from "./children.ts";
import { ClockServiceLayer } from "./clock.ts";
import { type LogFields, type LogSink, LogSinkServiceLayer } from "./log.ts";
import { type ControlDraft, ControlOutboxTestLayer } from "./outbox.ts";
import { ReadOnlyReaderLayer } from "./reader.ts";
import { RunRouter, RunRouterLayer } from "./router.ts";
import { LaunchCatalog, LaunchCatalogLayer } from "./session-server.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import { MAX_SCRIPT_BYTES, type LaunchRequest } from "../domain/orchestration/launch.ts";
import type { ProviderConfiguration, ResolvedPolicy } from "../transport/contract.ts";
import { DEFAULTS, type ConfigDiagnostic } from "./config.ts";
import { MergePlatformLayer, PlatformServicesLayer } from "../../test-support/layer-kit.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import { join, makeTempDir } from "../../test-support/platform.ts";
import { createRunStore } from "../../test-support/run-store.ts";

const logged: { readonly code: string; readonly fields: LogFields }[] = [];
const log: LogSink = {
  write: (_level, code, fields) => {
    logged.push({ code, fields: fields ?? {} });
  },
};
const host: HostDefaults = {
  model: { provider: "demo", modelId: "demo-model" },
  thinkingLevel: "off",
};
const identity = {
  sessionId: "session-1",
  sessionDir: "/tmp/pi-delegates-router",
  cwd: "/tmp",
  agentDir: "/tmp",
};
const provider: ProviderConfiguration = {
  provider: "demo",
  model: "demo-model",
  apiKey: Redacted.make("sk-test"),
};

const catalogue = createCatalogue([
  defineAgent({
    name: "skilled",
    role: "reader",
    prompt: { role: "read" },
    tools: ["read"],
    extensions: [],
    approval: { gates: [] },
    skills: ["absent-skill"],
  }),
  defineAgent({
    name: "mcp-caller",
    role: "reader",
    prompt: { role: "read" },
    tools: ["mcp__absent__*"],
    extensions: [],
    approval: { gates: [] },
  }),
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

const children = childrenRecorder();
const outbox = { drafts: [] as ControlDraft[] };
let admissionAnswer: (lane: string) => Result.Result<AdmissionRoom, AdmissionRefused> = () =>
  Result.succeed({ laneLive: 0, sessionLive: 0 });

const router = RunRouterLayer({
  identity,
  host: () => host,
  catalogue,
  skills: SkillsCatalogue.make(),
  registry: (() => {
    const created = createRegistry();
    created.install(CodingTools);
    // The binder binds the guard with a coding tool, so the name must resolve (D1).
    created.install(defineExtension({ name: GATE_GUARD_EXTENSION, tools: [] }));
    return created;
  })(),
  presence: { unconnected: [] },
  childEntry: "/tmp/launcher.mjs",
  socketPath: "/tmp/supervisor.sock",
  defaultMaxTurns: 40,
  policy: EMPTY_POLICY,
  policyDiagnostics: [],
  providerFor: () => Effect.succeed(provider),
});

const BaseLayer = Layer.mergeAll(
  ControlPlaneTestLayer(),
  ReadOnlyReaderLayer,
  ChildrenTestLayer(children),
  ControlOutboxTestLayer({
    enqueue: (draft) => {
      outbox.drafts.push(draft);
      return Effect.succeed(Result.succeed(outbox.drafts.length));
    },
    stream: () => Stream.empty,
    markApplied: () => Effect.succeed("applied"),
    await: (id) => Effect.succeed(Result.succeed({ id, requestId: "request-1" })),
    pending: Effect.succeed([]),
  }),
  AdmissionServiceTestLayer((lane) => admissionAnswer(lane)),
  LaunchCatalogLayer,
  ClockServiceLayer(() => 1_000),
  LogSinkServiceLayer(log),
);

const PerTestLayer = it.layer(
  MergePlatformLayer(
    router.pipe(Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer))),
  ),
  { buildPerTest: true },
);

const reset = () => {
  logged.length = 0;
  children.ensured.length = 0;
  children.reaped.length = 0;
  children.reconciled.length = 0;
  children.spawned.length = 0;
  children.policyEnvs.length = 0;
  outbox.drafts.length = 0;
  admissionAnswer = () => Result.succeed({ laneLive: 0, sessionLive: 0 });
};

const claim = (service: RunRouter["Service"], agent = "scout", task = "inspect the files") =>
  service.claim({ kind: "single", agent, task }, host);

/** A paused run with a readable store beside it, as a restarted supervisor finds it. */
const pausedRun = Effect.fnUntraced(function* (runId: string) {
  const plane = yield* ControlPlane;
  // An accepted decision resumes from the recorded store, so it has to be readable.
  const storePath = join(
    yield* Effect.promise(() => makeTempDir("delegates-router-")),
    `${runId}.sqlite`,
  );
  yield* Effect.promise(() => createRunStore(storePath));
  yield* plane.upsertRun({
    runId,
    sessionId: identity.sessionId,
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "parked",
    feedCursor: 3,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 1,
    generation: "gen-1",
  });
  yield* plane.upsertStore({
    runId,
    storePath,
    lockPath: `${storePath}.lock`,
    generation: "gen-1",
  });
  return { storePath, lockPath: `${storePath}.lock` };
});

/** The plane as a restarted supervisor finds it: rows written, no child alive. */
const seededRows = [
  { runId: "run-a", status: "running" as const },
  { runId: "run-b", status: "parked" as const },
  { runId: "run-c", status: "parked" as const },
];

/** One open over a plane that already holds non-terminal rows: the rows precede the build. */
const OpenedOverRowsLayer = Layer.unwrap(
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    for (const row of seededRows) {
      yield* plane.upsertRun({
        runId: row.runId,
        sessionId: identity.sessionId,
        lane: "default",
        definition: "scout",
        mode: "single",
        execution: "wait",
        status: row.status,
        feedCursor: 2,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 1,
        generation: "gen-1",
      });
    }
    return router;
  }),
);

const OpenPerTestLayer = it.layer(
  MergePlatformLayer(
    OpenedOverRowsLayer.pipe(Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer))),
  ),
  { buildPerTest: true },
);

PerTestLayer("claim", (it) => {
  it.effect("one claim row and one run-to-store record are written when every check passes", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service);

      assert.ok(Result.isSuccess(claimed));
      const rows = yield* plane.allRuns();
      const store = yield* plane.store(claimed.success.runId);
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]?.status, "claimed");
      assert.strictEqual(rows[0]?.definition, "scout");
      assert.ok(Option.isSome(store));
      assert.strictEqual(store.value.storePath, claimed.success.storePath);
      assert.deepStrictEqual(children.ensured, [claimed.success.runId]);
    }),
  );

  // The row records the claim options, so a workflow run's own row is what its
  // `launchRun` caller is measured against. The mode is exercised as `single` here
  // because a `workflow` claim also needs the codemode toolkit, which this fixture
  // does not install; `src/extension/tools.test.ts` proves the tool forwards
  // `mode: "workflow"` and the two guards below prove the workflow preconditions.
  it.effect("a claim's mode, execution and lane are the row's", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* service.claim(
        { kind: "single", agent: "scout", task: "return 6 * 7" },
        host,
        { mode: "single", execution: "detached", lane: "review" },
      );

      assert.ok(Result.isSuccess(claimed));
      const row = yield* plane.run(claimed.success.runId);
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.mode, "single");
      assert.strictEqual(row.value.execution, "detached");
      assert.strictEqual(row.value.lane, "review");
    }),
  );

  it.effect("a workflow claim is refused when the definition does not enable code mode", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* service.claim(
        { kind: "single", agent: "skilled", task: "return 6 * 7" },
        host,
        { mode: "workflow", execution: "workflow", lane: "workflow" },
      );

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "codemode");
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("a workflow claim is refused when the script is past the size limit", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* service.claim(
        {
          kind: "single",
          agent: "script-runner",
          task: Str.repeat("a", MAX_SCRIPT_BYTES + 1),
        },
        host,
        { mode: "workflow", execution: "workflow", lane: "workflow" },
      );

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "script_size");
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("the claim persists the plan and never the provider configuration", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service);

      assert.ok(Result.isSuccess(claimed));
      const stored = yield* plane.readPlan(claimed.success.runId);
      assert.ok(Option.isSome(stored));
      // Only the LaunchPlan crosses into the row; the credential stays in memory.
      assert.ok(!Str.includes(stored.value, "apiKey"), stored.value);
      assert.ok(Str.includes(stored.value, "inspect the files"), stored.value);
    }),
  );

  it.effect("no claim is written when the definition name is unknown", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service, "absent-agent");

      assert.ok(Result.isFailure(claimed));
      assert.match(claimed.failure.detail, /absent-agent/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("no claim is written when a skill name is not in the catalogue", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service, "skilled");

      assert.ok(Result.isFailure(claimed));
      assert.match(claimed.failure.detail, /absent-skill/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
    }),
  );

  it.effect("no claim is written when an MCP namespace is not declared", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service, "mcp-caller");

      assert.ok(Result.isFailure(claimed));
      assert.match(claimed.failure.detail, /No MCP server matches mcp__absent__\*\./);
      assert.match(claimed.failure.detail, /mcp__absent__\*/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
    }),
  );

  it.effect(
    "no claim is written when the lane is at its cap, and the refusal names a re-check time",
    () =>
      Effect.gen(function* () {
        reset();
        admissionAnswer = () =>
          Result.fail(
            AdmissionRefused.make({ message: 'Lane "default" is full.', retryAt: 2_000 }),
          );
        const service = yield* RunRouter;
        const plane = yield* ControlPlane;

        const claimed = yield* claim(service);

        assert.ok(Result.isFailure(claimed));
        assert.strictEqual(claimed.failure.code, "admission");
        assert.strictEqual(claimed.failure.retryAt, 2_000);
        assert.deepStrictEqual(yield* plane.allRuns(), []);
      }),
  );
});

PerTestLayer("rehydrate", (it) => {
  it.effect("the persisted plan rebuilds the entry when the catalogue is empty", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const catalog = yield* LaunchCatalog;

      const claimed = yield* claim(service);
      assert.ok(Result.isSuccess(claimed));
      const runId = claimed.success.runId;
      // A restarted supervisor holds no catalogue entry for the run.
      yield* catalog.remove(runId);

      const rebuilt = yield* service.rehydrate(runId);

      assert.ok(Option.isSome(rebuilt));
      assert.strictEqual(rebuilt.value.plan.definition.name, "scout");
      assert.strictEqual(rebuilt.value.plan.maxTurns, 40);
      assert.strictEqual(rebuilt.value.plan.prompt, "inspect the files");
      assert.strictEqual(rebuilt.value.provider.model, "demo-model");
      assert.strictEqual(Redacted.value(rebuilt.value.provider.apiKey), "sk-test");
      // The rebuilt entry fills the catalogue, so the next bootstrap has no fallback.
      assert.ok(Option.isSome(yield* catalog.get(runId)));
    }),
  );

  it.effect("a run with no persisted plan rehydrates to nothing", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;

      const rebuilt = yield* service.rehydrate("run-absent");

      assert.ok(Option.isNone(rebuilt));
    }),
  );
});

PerTestLayer("read", (it) => {
  it.effect("no child is contacted when a run is read and it is parked", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* plane.upsertRun({
        runId: "run-paused",
        sessionId: identity.sessionId,
        lane: "default",
        definition: "scout",
        mode: "single",
        execution: "wait",
        status: "parked",
        feedCursor: 3,
        appliedControl: 1,
        createdAt: 0,
        updatedAt: 10,
        lastSeenAt: 10,
        answer: "hello",
        diagnostic: "waiting on vault-access",
      });

      const view = yield* service.read("run-paused");

      assert.ok(Option.isSome(view));
      assert.strictEqual(view.value.status, "waiting");
      assert.strictEqual(view.value.runId, "run-paused");
      // The outcome is a row column; the read never contacts a child.
      assert.strictEqual(view.value.answer, "hello");
      assert.strictEqual(view.value.diagnostic, "waiting on vault-access");
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect(
    "a read of a claimed run triggers reconciliation when it is past the handshake deadline",
    () =>
      Effect.gen(function* () {
        reset();
        const service = yield* RunRouter;
        const plane = yield* ControlPlane;
        yield* plane.upsertRun({
          runId: "run-stale",
          sessionId: identity.sessionId,
          lane: "default",
          definition: "scout",
          mode: "single",
          execution: "wait",
          status: "claimed",
          feedCursor: 0,
          appliedControl: 0,
          createdAt: 0,
          updatedAt: 0,
          generation: "gen-1",
        });

        const view = yield* service.read("run-stale");

        // The claim is reconciled once, and the answer still comes from the plane.
        assert.deepStrictEqual(children.reconciled, ["run-stale"]);
        assert.ok(Option.isSome(view));
        assert.strictEqual(view.value.runId, "run-stale");
        assert.strictEqual(view.value.status, "queued");
      }),
  );
});

PerTestLayer("read group", (it) => {
  it.effect("a group's read carries its member rows as children", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* plane.upsertGroup({
        groupId: "group-1",
        runId: "run-group",
        mode: "fanout",
        lane: "audit",
        policy: "allSettled",
        status: "answered",
        answer: "2 children answered",
        openedAt: 0,
      });
      yield* plane.upsertRun({
        runId: "run-group",
        sessionId: identity.sessionId,
        lane: "audit",
        definition: "fanout",
        mode: "fanout",
        status: "answered",
        feedCursor: 2,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 2,
        terminalAt: 2,
        answer: "2 children answered",
      });
      yield* plane.upsertGroupMember({
        groupId: "group-1",
        position: 1,
        childRunId: "run-c0",
        agent: "scout",
        task: "read alpha",
        status: "answered",
        answer: "alpha",
      });

      const view = yield* service.read("run-group");

      assert.ok(Option.isSome(view));
      assert.deepStrictEqual(
        view.value.children.map((child) => [child.child, child.runId, child.answer]),
        [[0, "run-c0", "alpha"]],
      );
    }),
  );
});

PerTestLayer("act", (it) => {
  it.effect("a control message is enqueued and offered when an action must reach a process", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;

      const claimed = yield* claim(service);
      assert.ok(Result.isSuccess(claimed));

      const outcome = yield* service.act(claimed.success.runId, { kind: "stop" });

      assert.ok(Result.isSuccess(outcome));
      assert.strictEqual(outcome.success.kind, "stop");
      assert.strictEqual(outbox.drafts.length, 1);
      assert.strictEqual(outbox.drafts[0]?.runId, claimed.success.runId);
      assert.strictEqual(outbox.drafts[0]?.kind, "stop");
    }),
  );

  it.effect("the child is re-spawned from the recorded store path when a resume is asked for", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const recorded = yield* pausedRun("run-resume");

      const outcome = yield* service.act("run-resume", { kind: "resume" });

      assert.ok(Result.isSuccess(outcome));
      // One spawn, from the recorded path, and the run id is the row's own.
      assert.strictEqual(children.spawned.length, 1);
      assert.strictEqual(children.spawned[0]?.runId, "run-resume");
      assert.strictEqual(children.spawned[0]?.storePath, recorded.storePath);
      // A resume holds no message: the spawn is the action.
      assert.deepStrictEqual(outbox.drafts, []);
    }),
  );

  it.effect("a resume of a terminal run is refused and spawns nothing", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      yield* pausedRun("run-done");
      const plane = yield* ControlPlane;
      yield* plane.upsertRun({
        runId: "run-done",
        sessionId: identity.sessionId,
        lane: "default",
        definition: "scout",
        mode: "single",
        status: "answered",
        feedCursor: 4,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 1,
        answer: "hello",
      });

      const outcome = yield* service.act("run-done", { kind: "resume" });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "terminal");
      assert.deepStrictEqual(children.spawned, []);
    }),
  );
});

PerTestLayer("act decisions", (it) => {
  it.effect("a gate that is already decided is refused and writes no control row", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-gate");
      yield* plane.upsertGate({
        runId: "run-gate",
        gate: "vault-access",
        status: "approved",
        requestedAt: 0,
        deadline: 5_000,
        decidedAt: 900,
      });

      const outcome = yield* service.act("run-gate", {
        kind: "gate",
        gate: "vault-access",
        decision: "approve",
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "decided");
      assert.strictEqual(outbox.drafts.length, 0);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("a gate past its deadline is refused as expired and the plane marks it", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-gate");
      yield* plane.upsertGate({
        runId: "run-gate",
        gate: "vault-access",
        status: "pending",
        requestedAt: 0,
        deadline: 999,
      });

      const outcome = yield* service.act("run-gate", {
        kind: "gate",
        gate: "vault-access",
        decision: "approve",
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "expired");
      const row = yield* plane.gateOf("run-gate", "vault-access");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "expired");
      assert.strictEqual(row.value.expiredAt, 1_000);
      assert.strictEqual(outbox.drafts.length, 0);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("a request that is already answered is refused", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-ask");
      yield* plane.upsertRequest({
        runId: "run-ask",
        requestId: "req-1",
        status: "answered",
        questions: "{}",
        requestedAt: 0,
        deadline: 5_000,
        decidedAt: 900,
        answer: "staging",
      });

      const outcome = yield* service.act("run-ask", {
        kind: "answer",
        askId: "req-1",
        answer: "production",
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "decided");
      assert.strictEqual(outbox.drafts.length, 0);
    }),
  );

  it.effect("a decline queues one decline and cancels the request row", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-ask");
      yield* plane.upsertRequest({
        runId: "run-ask",
        requestId: "req-1",
        status: "pending",
        questions: "{}",
        requestedAt: 0,
        deadline: 5_000,
      });

      const outcome = yield* service.act("run-ask", { kind: "decline", askId: "req-1" });

      assert.ok(Result.isSuccess(outcome));
      assert.strictEqual(outbox.drafts.length, 1);
      assert.strictEqual(outbox.drafts[0]?.kind, "decline");
      const row = yield* plane.requestOf("run-ask", "req-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "cancelled");
    }),
  );

  it.effect("an accepted decision spawns the child and the row records it", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-gate");
      yield* plane.upsertGate({
        runId: "run-gate",
        gate: "vault-access",
        status: "pending",
        requestedAt: 0,
        deadline: 5_000,
      });

      const first = yield* service.act("run-gate", {
        kind: "gate",
        gate: "vault-access",
        decision: "approve",
      });
      const second = yield* service.act("run-gate", {
        kind: "gate",
        gate: "vault-access",
        decision: "approve",
      });

      assert.ok(Result.isSuccess(first));
      assert.ok(Result.isFailure(second));
      assert.strictEqual(second.failure.code, "decided");
      assert.deepStrictEqual(children.ensured, ["run-gate"]);
      assert.strictEqual(outbox.drafts.length, 1);
      const row = yield* plane.gateOf("run-gate", "vault-access");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "approved");
      assert.strictEqual(row.value.decidedAt, 1_000);
    }),
  );
});

OpenPerTestLayer("open", (it) => {
  it.effect("no child is spawned at open when the plane holds non-terminal rows", () =>
    Effect.gen(function* () {
      reset();
      const plane = yield* ControlPlane;

      const rows = yield* plane.allRuns();

      // A non-terminal row is a claim, not a live process: the table stays empty.
      assert.deepStrictEqual(
        rows.map((row) => [row.runId, row.status]),
        [
          ["run-a", "running"],
          ["run-b", "parked"],
          ["run-c", "parked"],
        ],
      );
      assert.deepStrictEqual(children.ensured, []);
      assert.deepStrictEqual(children.spawned, []);
      assert.deepStrictEqual(children.reconciled, []);
    }),
  );
});

/** A definition that adds a deny root, and one that tries to allow a root of its own. */
const extender = defineAgent({
  name: "extender",
  role: "reader",
  prompt: { role: "read" },
  tools: ["read"],
  extensions: [],
  approval: { gates: [] },
  policy: { paths: { deny: ["/tmp/policy-extra"], allow: [] } },
});

const widener = defineAgent({
  name: "widener",
  role: "reader",
  prompt: { role: "read" },
  tools: ["read"],
  extensions: [],
  approval: { gates: [] },
  policy: { paths: { deny: [], allow: ["/tmp/policy-allowed/**"] } },
});

const brokenPolicy = defineAgent({
  name: "broken-policy",
  role: "reader",
  prompt: { role: "read" },
  tools: ["read"],
  extensions: [],
  approval: { gates: [] },
  policy: { paths: { deny: [], allow: ["[unclosed"] } },
});

/** A definition with a good deny and a bad allow, so an index has a chance to slip. */
const halfBroken = defineAgent({
  name: "half-broken",
  role: "reader",
  prompt: { role: "read" },
  tools: ["read"],
  extensions: [],
  approval: { gates: [] },
  policy: { paths: { deny: ["/tmp/extra-deny"], allow: ["[unclosed"] } },
});

/** A policy the parent run was claimed under, distinct from the router's own. */
const parentPolicy: ResolvedPolicy = {
  env: "inherit",
  paths: { deny: ["/tmp/parent-denied/**"], allow: ["/tmp/parent-allowed/**"] },
};

const planJson = (runId: string, policy: ResolvedPolicy | undefined): string => {
  const plan = {
    request: { kind: "single", agent: "scout", task: "parent task" },
    definition: {
      name: "scout",
      role: "explorer",
      prompt: { role: "explore" },
      tools: ["read"],
      extensions: [],
      approval: { gates: [] },
      model: { provider: "demo", modelId: "demo-model" },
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
    prompt: "parent task",
    ...(policy === undefined ? {} : { policy }),
  };
  return Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(plan));
};

/** One parent run with a recorded plan, as a resumed supervisor finds it. */
const parentRun = Effect.fnUntraced(function* (policy: ResolvedPolicy | undefined) {
  const plane = yield* ControlPlane;
  const runId = "run-parent";
  yield* plane.upsertRun({
    runId,
    sessionId: identity.sessionId,
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "parked",
    generation: "gen-parent",
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 1,
  });
  yield* plane.upsertPlan(runId, planJson(runId, policy), 0);
  return runId;
});

/** A router built over its own catalogue and policy, for one row of the policy table. */
const routerWith = (
  definitions: readonly ReturnType<typeof defineAgent>[],
  options: {
    readonly policy: ResolvedPolicy;
    readonly policyDiagnostics?: readonly ConfigDiagnostic[];
  },
) =>
  RunRouterLayer({
    identity,
    host: () => host,
    catalogue: createCatalogue(definitions),
    skills: SkillsCatalogue.make(),
    registry: (() => {
      const created = createRegistry();
      created.install(CodingTools);
      created.install(defineExtension({ name: GATE_GUARD_EXTENSION, tools: [] }));
      return created;
    })(),
    presence: { unconnected: [] },
    childEntry: "/tmp/launcher.mjs",
    socketPath: "/tmp/supervisor.sock",
    defaultMaxTurns: 40,
    policy: options.policy,
    policyDiagnostics: options.policyDiagnostics ?? [],
    providerFor: () => Effect.succeed(provider),
  });

/** One router SuiteLayer over its own catalogue and policy, sharing the file's doubles. */
const SuiteOfLayer = (
  definitions: readonly ReturnType<typeof defineAgent>[],
  options: {
    readonly policy: ResolvedPolicy;
    readonly policyDiagnostics?: readonly ConfigDiagnostic[];
  },
) =>
  it.layer(
    MergePlatformLayer(
      routerWith(definitions, options).pipe(
        Layer.provideMerge(Layer.mergeAll(BaseLayer, PlatformServicesLayer)),
      ),
    ),
    { buildPerTest: true },
  );

const policySuite = SuiteOfLayer([extender, widener, brokenPolicy, halfBroken], {
  policy: { env: "allowlist", paths: { deny: [], allow: [] } },
});

policySuite("the policy a claim inherits", (it) => {
  it.effect("a registered definition's wider allow set is refused", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      const parentRunId = yield* parentRun(parentPolicy);

      const claimed = yield* service.claim(
        { kind: "single", agent: "widener", task: "widen it" },
        host,
        { parentRunId },
      );

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
      // The refusal names the definition's own entry, the one the parent does not hold.
      assert.match(claimed.failure.detail, /policy-allowed/);
      assert.match(claimed.failure.detail, /cannot widen/);
      // Nothing was claimed for the child: the parent's row is the only one.
      const rows = yield* plane.allRuns();
      assert.deepStrictEqual(
        rows.map((row) => row.runId),
        [parentRunId],
      );
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("a nested launch unions the parent's deny with the definition's", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const catalog = yield* LaunchCatalog;
      const parentRunId = yield* parentRun(parentPolicy);

      const claimed = yield* service.claim(
        { kind: "single", agent: "extender", task: "deny more" },
        host,
        { parentRunId },
      );

      assert.ok(Result.isSuccess(claimed));
      const entry = yield* catalog.get(claimed.success.runId);
      assert.ok(Option.isSome(entry));
      const policy = entry.value.plan.policy;
      // The parent's pair first, then what the definition adds; the allow stays the
      // parent's. Both entries are canonical here, so each is named by its tail.
      assert.strictEqual(policy.paths.deny.length, parentPolicy.paths.deny.length + 1);
      assert.ok(
        Str.endsWith(policy.paths.deny[0] ?? "", "/parent-denied/**"),
        policy.paths.deny[0],
      );
      assert.ok(Str.endsWith(policy.paths.deny[1] ?? "", "/policy-extra"), policy.paths.deny[1]);
      assert.deepStrictEqual(policy.paths.allow, parentPolicy.paths.allow);
      assert.strictEqual(policy.env, parentPolicy.env);
    }),
  );

  it.effect("a registered definition's allow entry that does not parse fails the launch", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service, "broken-policy");

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
      assert.match(claimed.failure.detail, /policy\.paths\.allow\[0\]/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );

  it.effect("the bad entry's index is its place in its own list", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      // One good deny and one bad allow: the allow is index 0, not index 1 of the
      // deny-then-allow union.
      const claimed = yield* claim(service, "half-broken");

      assert.ok(Result.isFailure(claimed));
      assert.match(claimed.failure.detail, /policy\.paths\.allow\[0\]/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
      // The entry never parsed, so the line says so and names no run (D20).
      const refused = Arr.filter(logged, (line) => line.code === "policy.refused");
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0]?.fields.reason, "invalid");
      assert.ok(!("runId" in (refused[0]?.fields ?? {})), "no run id exists yet");
    }),
  );

  it.effect("a claim spawns under the resolved policy env mode", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;

      const claimed = yield* claim(service);

      assert.ok(Result.isSuccess(claimed));
      assert.deepStrictEqual(children.policyEnvs, ["allowlist"]);
    }),
  );

  it.effect("a group parent without a plan row inherits the router's policy", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;
      yield* plane.upsertRun({
        runId: "run-group",
        sessionId: identity.sessionId,
        lane: "default",
        definition: "fanout",
        mode: "fanout",
        execution: "wait",
        status: "running",
        generation: "gen-group",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 1,
      });

      const claimed = yield* service.claim(
        { kind: "single", agent: "extender", task: "deny more" },
        host,
        { parentRunId: "run-group" },
      );

      assert.ok(Result.isSuccess(claimed));
      const entry = yield* catalog.get(claimed.success.runId);
      assert.ok(Option.isSome(entry));
      const policy = entry.value.plan.policy;
      assert.strictEqual(policy.env, "allowlist");
      assert.strictEqual(policy.paths.deny.length, 1);
      assert.ok(Str.endsWith(policy.paths.deny[0] ?? "", "/policy-extra"));
      assert.deepStrictEqual(children.policyEnvs, ["allowlist"]);
    }),
  );

  it.effect("a group's recorded policy wins over the router's edited policy", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;
      yield* plane.upsertRun({
        runId: "run-group-recorded",
        sessionId: identity.sessionId,
        lane: "audit",
        definition: "fanout",
        mode: "fanout",
        execution: "wait",
        status: "running",
        generation: "gen-group",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 1,
      });
      yield* plane.upsertGroup({
        groupId: "group-recorded",
        runId: "run-group-recorded",
        mode: "fanout",
        lane: "audit",
        policy: "allSettled",
        status: "open",
        openedAt: 0,
      });
      const recordedPolicy: ResolvedPolicy = { ...parentPolicy, env: "allowlist" };
      const recordJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        kind: "group_access_policy",
        policy: recordedPolicy,
      });
      yield* plane.upsertPlan("run-group-recorded", recordJson, 0);

      const claimed = yield* service.claim(
        { kind: "single", agent: "scout", task: "read the files" },
        host,
        { parentRunId: "run-group-recorded" },
      );

      assert.ok(Result.isSuccess(claimed));
      const entry = yield* catalog.get(claimed.success.runId);
      assert.ok(Option.isSome(entry));
      assert.deepStrictEqual(entry.value.plan.policy, recordedPolicy);
      assert.deepStrictEqual(children.policyEnvs, ["allowlist"]);
    }),
  );

  it.effect("a nested definition root that does not parse logs no run id", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const parentRunId = yield* parentRun(parentPolicy);

      const claimed = yield* service.claim(
        { kind: "single", agent: "broken-policy", task: "look" },
        host,
        { parentRunId },
      );

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
      const refused = Arr.filter(logged, (line) => line.code === "policy.refused");
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0]?.fields.reason, "invalid");
      assert.ok(!("runId" in (refused[0]?.fields ?? {})), "an invalid root names no run");
    }),
  );

  it.effect("a claim refuses an inline definition carrying policy before planning", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      const raw = {
        kind: "single",
        agent: "nomad",
        task: "look",
        definition: {
          name: "nomad",
          role: "auditor",
          prompt: { role: "audit" },
          tools: ["read"],
          policy: { paths: { deny: [], allow: ["/tmp/allowed/**"] } },
        },
      } as unknown as LaunchRequest;

      const claimed = yield* service.claim(raw, host);

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "invalid_request");
      assert.match(claimed.failure.detail, /policy/);
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
    }),
  );
});

const diagnosticSuite = SuiteOfLayer([], {
  policy: EMPTY_POLICY,
  policyDiagnostics: [
    {
      code: "config.invalid_value",
      detail: '/agent/delegates.json: policy.paths.deny[0] a root cannot hold "..".',
      scope: "policy",
    },
  ],
});

diagnosticSuite("a policy diagnostic", (it) => {
  it.effect("refuses every claim and names its index", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* claim(service);

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
      assert.match(claimed.failure.detail, /policy\.paths\.deny\[0\]/);
      // The supervisor still serves: no claim row, no child, no run.claimed line.
      assert.deepStrictEqual(yield* plane.allRuns(), []);
      assert.deepStrictEqual(children.ensured, []);
      const refused = Arr.filter(logged, (line) => line.code === "policy.refused");
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0]?.fields.tool, "launch");
      assert.strictEqual(refused[0]?.fields.reason, "invalid");
      assert.ok(
        Str.includes(String(refused[0]?.fields.rule ?? ""), "policy.paths.deny[0]"),
        String(refused[0]?.fields.rule),
      );
      assert.ok(!("runId" in (refused[0]?.fields ?? {})), "no run id exists yet");
      assert.ok(!logged.some((line) => line.code === "run.claimed"));
    }),
  );

  // The guard sits in the claim, which is the one step every entry point crosses:
  // `delegate_launch` (above), a workflow's sibling, and a script's `launchRun`,
  // which claims with the parent run id (D33, D40).
  it.effect("refuses a workflow claim", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;

      const claimed = yield* service.claim({ kind: "single", agent: "scout", task: "x" }, host, {
        mode: "workflow",
        execution: "workflow",
        lane: "workflow",
      });

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
    }),
  );

  it.effect("refuses a nested claim before the parent is read", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;

      const claimed = yield* service.claim({ kind: "single", agent: "scout", task: "x" }, host, {
        parentRunId: "run-parent-missing",
      });

      assert.ok(Result.isFailure(claimed));
      assert.strictEqual(claimed.failure.code, "policy");
      assert.deepStrictEqual(yield* plane.allRuns(), []);
    }),
  );
});

PerTestLayer("the recorded policy", (it) => {
  it.effect("the resolved policy is recorded with the run and survives a reopen", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;

      const claimed = yield* claim(service);
      assert.ok(Result.isSuccess(claimed));
      const runId = claimed.success.runId;

      const stored = yield* plane.readPlan(runId);
      assert.ok(Option.isSome(stored));
      assert.ok(Str.includes(stored.value, "policy"), "the row records the policy");
      // A reopened supervisor holds no catalogue entry: the row is the record (D24).
      yield* catalog.remove(runId);
      const rebuilt = yield* service.rehydrate(runId);
      assert.ok(Option.isSome(rebuilt));
      assert.deepStrictEqual(rebuilt.value.plan.policy, EMPTY_POLICY);
    }),
  );

  it.effect("a plan row written without a policy rehydrates under the resolved shipped list", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const parentRunId = yield* parentRun(undefined);

      const rebuilt = yield* service.rehydrate(parentRunId);

      assert.ok(Option.isSome(rebuilt));
      const policy = rebuilt.value.plan.policy;
      assert.strictEqual(policy.env, "inherit");
      assert.strictEqual(policy.paths.deny.length, DEFAULTS.policy.paths.deny.length);
      // Every root is absolute and free of a token: nothing unexpanded survives (D32).
      for (const root of [...policy.paths.deny, ...policy.paths.allow]) {
        assert.ok(Str.startsWith(root, "/") || /^[A-Za-z]:\//.test(root), root);
        assert.ok(!Str.includes(root, "~"), root);
        assert.ok(!Str.includes(root, "<agentDir>"), root);
      }
    }),
  );

  it.effect("a resume keeps the recorded policy after a config edit", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      // The router's own policy is EMPTY_POLICY, as a newly edited config would be.
      // The run parked under another pair keeps the pair it started with (D25).
      const parentRunId = yield* parentRun(parentPolicy);

      const rebuilt = yield* service.rehydrate(parentRunId);

      assert.ok(Option.isSome(rebuilt));
      assert.deepStrictEqual(rebuilt.value.plan.policy, parentPolicy);
    }),
  );

  it.effect("a resume spawns under the recorded policy env mode", () =>
    Effect.gen(function* () {
      reset();
      const service = yield* RunRouter;
      const plane = yield* ControlPlane;
      yield* pausedRun("run-env");
      const policy: ResolvedPolicy = {
        env: "allowlist",
        paths: { deny: [], allow: [] },
      };
      yield* plane.upsertPlan("run-env", planJson("run-env", policy), 0);

      const outcome = yield* service.act("run-env", { kind: "resume" });

      assert.ok(Result.isSuccess(outcome));
      assert.deepStrictEqual(children.policyEnvs, ["allowlist"]);
    }),
  );
});
