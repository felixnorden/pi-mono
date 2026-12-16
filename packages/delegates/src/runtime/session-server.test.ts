/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
/* oxlint-disable effecttsgo/global-json-in-effect -- a fixture seeds the persisted plan as the row stores it, a JSON string */
import { assert, it } from "@effect/vitest";
import { Array as Arr, Effect, Layer, Option, Queue, Redacted, Result, Stream } from "effect";
import { ControlPlane, ControlPlaneTestLayer } from "../control/plane.ts";
import { ProjectionLayer } from "../control/projection.ts";
import type { LaunchPlan, SiblingLaunch } from "../transport/contract.ts";
import type { RunRow } from "../control/schema.ts";
import { CHILD_EXITED } from "./children.ts";
import { ClockServiceLayer } from "./clock.ts";
import { type LogSink, LogSinkServiceLayer } from "./log.ts";
import { ControlOutbox, ControlOutboxLayer } from "./outbox.ts";
import {
  LaunchCatalog,
  SessionServer,
  type LaunchEntry,
  LaunchCatalogLayer,
  SessionServerLayer,
} from "./session-server.ts";
import { childrenRecorder, ChildrenTestLayer } from "./children.ts";
import { BrokerTestLayer } from "./broker.ts";
import { SettleBusTestLayer } from "./settle-bus.ts";
import { RetentionSignalTestLayer } from "./retention.ts";
import { type ClaimOptions, RunRouterTestLayer } from "./router.ts";
import { GroupCoordinatorTestLayer } from "../domain/orchestration/group.ts";
import { SkillsCatalogueLayer } from "../domain/skills.ts";
import { MergePlatformLayer } from "../../test-support/layer-kit.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

/** The settle bus double: it records what the fold announced and how often it passed. */
const settles: { announcements: { runId: string; sequence: number }[]; passes: number } = {
  announcements: [],
  passes: 0,
};

const settleBus = SettleBusTestLayer({
  announce: (announcement) =>
    Effect.sync(() => {
      settles.announcements.push({ runId: announcement.runId, sequence: announcement.sequence });
      return true;
    }),
  wait: () => Effect.succeed({ status: "timeout" as const }),
  pass: Effect.sync(() => {
    settles.passes += 1;
    return 0;
  }),
  pending: Effect.succeed([]),
});

/** The terminal facts the server noted for the retention pass. */
const terminals: string[] = [];

/** The terminal reaction's signal: it records the note and never waits. */
const retentionSignal = RetentionSignalTestLayer({
  note: Effect.sync(() => {
    terminals.push("noted");
  }),
  burst: () => Effect.void,
});

/** The RouterLayer double: it records each claim and answers one claimed run. */
const claims: { request: unknown; options: ClaimOptions | undefined }[] = [];

/** The reap calls the server made: a terminal fold ends the child that produced it. */
const childRecords = childrenRecorder();

/** Pre-boot exit facts the children double hands the server, as the real table does. */
const bootFailures = Effect.runSync(Queue.unbounded<RunRow>());

const planeLayer = ControlPlaneTestLayer();

const RouterLayer = Layer.unwrap(
  ControlPlane.pipe(
    Effect.map((plane) =>
      RunRouterTestLayer({
        claim: (request, _host, options) =>
          Effect.sync(() => {
            claims.push({ request, options });
            return Result.succeed({
              runId: "run-9",
              storePath: "/tmp/runs/run-9.sqlite",
              lockPath: "/tmp/runs/run-9.sqlite.lock",
              generation: "generation-9",
            });
          }),
        read: () => Effect.succeedNone,
        // The real RouterLayer reads the claim's persisted plan; this double mirrors that one read.
        rehydrate: (runId) =>
          plane.readPlan(runId).pipe(Effect.orDie, Effect.map(Option.map(() => entry))),
        act: () => Effect.die("the server never acts"),
      }),
    ),
  ),
).pipe(Layer.provideMerge(planeLayer));

/** The coordinator double: the fold's reaction is recorded, not run. */
const reactions: { runId: string }[] = [];

const groupCoordinator = GroupCoordinatorTestLayer({
  open: () => Effect.die("the server never opens a group"),
  react: (input) =>
    Effect.sync(() => {
      reactions.push({ runId: input.runId });
      return Option.none();
    }),
  resume: () => Effect.succeedNone,
});

/** The supervisor clock the expiry sweep reads. */
let now = 1_000;

const BaseLayer = Layer.mergeAll(
  planeLayer,
  LaunchCatalogLayer,
  LogSinkServiceLayer(log),
  ClockServiceLayer(() => now),
  ChildrenTestLayer(childRecords, undefined, Stream.fromQueue(bootFailures)),
  BrokerTestLayer(),
  settleBus,
  retentionSignal,
  RouterLayer,
  groupCoordinator,
  SkillsCatalogueLayer({
    skills: [
      {
        name: "alpha",
        description: "The alpha skill",
        filePath: "/skills/alpha/SKILL.md",
        baseDir: "/skills/alpha",
        disableModelInvocation: false,
      },
      {
        name: "beta",
        description: "The beta skill",
        filePath: "/skills/beta/SKILL.md",
        baseDir: "/skills/beta",
        disableModelInvocation: true,
      },
    ],
    diagnostics: [],
  }),
);
const outbox = ControlOutboxLayer({ feedDepth: 8, ackTimeoutMs: 1_000 }).pipe(
  Layer.provideMerge(BaseLayer),
);
const app = SessionServerLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(ProjectionLayer.pipe(Layer.provideMerge(BaseLayer)), outbox)),
);
const PerTestLayer = it.layer(MergePlatformLayer(app), { buildPerTest: true });

const plan: LaunchPlan = {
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
    runId: "run-1",
    runTaskId: 1,
    childRunId: "run-1",
    approval: { gates: [] },
    skills: [],
  },
  maxTurns: 40,
  prompt: "inspect",
  policy: EMPTY_POLICY,
};

const entry: LaunchEntry = {
  plan,
  provider: {
    provider: "demo",
    model: "demo-model",
    apiKey: Redacted.make("sk-live-SECRET"),
  },
};

const claim = (plane: ControlPlane["Service"], token = "token-1") =>
  plane.upsertRun({
    runId: "run-1",
    status: "claimed",
    generation: token,
    feedCursor: 0,
    appliedControl: 0,
    createdAt: 0,
    updatedAt: 0,
  });

PerTestLayer("publish", (it) => {
  it.effect("a terminal state record reaps the child that produced it", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);
      childRecords.reapReasons.length = 0;

      yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [{ kind: "state", runId: "run-1", sequence: 1, at: 10, status: "running" }],
      });
      assert.deepStrictEqual(childRecords.reapReasons, [], "a running fold reaps nothing");

      yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [
          {
            kind: "state",
            runId: "run-1",
            sequence: 2,
            at: 20,
            status: "answered",
            outcome: { status: "answered", answer: "42" },
          },
        ],
      });
      assert.deepStrictEqual(childRecords.reapReasons, [{ runId: "run-1", reason: "settle" }]);
    }),
  );

  it.effect("the first state is folded in one transaction, and that fold is readiness", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);

      const outcome = yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [{ kind: "state", runId: "run-1", sequence: 1, at: 10, status: "running" }],
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.strictEqual(outcome.success.applied, 1);
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.feedCursor, 1);
      assert.strictEqual(yield* plane.traceCount("run-1"), 1);
    }),
  );

  it.effect("a member's publish reacts to the group its parent names", () =>
    Effect.gen(function* () {
      reactions.length = 0;
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* plane.upsertGroup({
        groupId: "group-1",
        runId: "run-group",
        mode: "fanout",
        lane: "audit",
        policy: "allSettled",
        status: "open",
        openedAt: 0,
      });
      yield* claim(plane);
      yield* plane.upsertRun({
        runId: "run-1",
        parentRunId: "run-group",
        status: "claimed",
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });

      const outcome = yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [
          {
            kind: "state",
            runId: "run-1",
            sequence: 1,
            at: 10,
            status: "answered",
            outcome: { status: "answered", answer: "alpha" },
          },
        ],
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.deepStrictEqual(reactions, [{ runId: "run-1" }]);
    }),
  );

  it.effect(
    "every terminal state record notes the retention pass, and the debounce is the watcher's",
    () =>
      Effect.gen(function* () {
        terminals.length = 0;
        const plane = yield* ControlPlane;
        const server = yield* SessionServer;
        yield* claim(plane);
        const terminal = {
          kind: "state" as const,
          runId: "run-1",
          sequence: 1,
          at: 10,
          status: "answered" as const,
          outcome: { status: "answered" as const, answer: "alpha" },
        };

        yield* server.publish({ runId: "run-1", token: "token-1", records: [terminal] });
        yield* server.publish({ runId: "run-1", token: "token-1", records: [terminal] });

        // A note per terminal fact, so a burst is many notes and still one pass:
        // `RetentionWatchLayer` coalesces them, and `retention.test.ts` proves it.
        assert.strictEqual(terminals.length, 2);
      }),
  );

  it.effect("a terminal publish sweeps every pending park row past its deadline", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "pending",
        requestedAt: 0,
        deadline: 500,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "req-1",
        status: "pending",
        questions: "{}",
        requestedAt: 0,
        deadline: 500,
      });

      yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [
          {
            kind: "state",
            runId: "run-1",
            sequence: 1,
            at: 10,
            status: "answered",
            outcome: { status: "answered", answer: "alpha" },
          },
        ],
      });

      const gate = yield* plane.gateOf("run-1", "vault-access");
      assert.ok(Option.isSome(gate));
      assert.strictEqual(gate.value.status, "expired");
      assert.strictEqual(gate.value.expiredAt, now);
      const request = yield* plane.requestOf("run-1", "req-1");
      assert.ok(Option.isSome(request));
      assert.strictEqual(request.value.status, "expired");
      const swept = Arr.filter(log.lines, (line) => line.code === "expiry.swept");
      assert.deepStrictEqual(
        swept.map((line) => line.fields),
        [{ count: 2 }],
      );
    }),
  );

  it.effect("a pre-boot fanout member reacts to its group and settles", () =>
    Effect.gen(function* () {
      reactions.length = 0;
      settles.announcements.length = 0;
      settles.passes = 0;
      terminals.length = 0;
      const plane = yield* ControlPlane;
      yield* plane.upsertGroup({
        groupId: "group-1",
        runId: "run-group",
        mode: "fanout",
        lane: "audit",
        policy: "allSettled",
        status: "open",
        openedAt: 0,
      });
      yield* plane.upsertGroupMember({
        groupId: "group-1",
        position: 1,
        childRunId: "run-1",
        agent: "scout",
        task: "inspect",
        status: "claimed",
      });
      const failed: RunRow = {
        runId: "run-1",
        parentRunId: "run-group",
        status: "failed",
        diagnostic: CHILD_EXITED,
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 20,
        terminalAt: 20,
      };
      yield* plane.upsertRun(failed);

      yield* Queue.offer(bootFailures, failed);
      yield* Effect.repeat(Effect.yieldNow, { times: 5 });

      assert.deepStrictEqual(reactions, [{ runId: "run-1" }]);
      assert.deepStrictEqual(settles.announcements, [{ runId: "run-1", sequence: 0 }]);
      assert.strictEqual(settles.passes, 1);
      assert.strictEqual(terminals.length, 1);
      const pending = yield* plane.undeliveredSettles();
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0]?.recipientRunId, "run-group");
      assert.strictEqual(pending[0]?.finishedSequence, 0);
    }),
  );

  it.effect("a pre-boot workflow sibling writes the settle row its waiting parent needs", () =>
    Effect.gen(function* () {
      reactions.length = 0;
      settles.announcements.length = 0;
      settles.passes = 0;
      terminals.length = 0;
      const plane = yield* ControlPlane;
      const failed: RunRow = {
        runId: "run-1",
        parentRunId: "run-workflow",
        status: "failed",
        diagnostic: CHILD_EXITED,
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 20,
        terminalAt: 20,
      };
      yield* plane.upsertRun(failed);

      yield* Queue.offer(bootFailures, failed);
      yield* Effect.repeat(Effect.yieldNow, { times: 5 });

      assert.deepStrictEqual(reactions, []);
      assert.deepStrictEqual(settles.announcements, [{ runId: "run-1", sequence: 0 }]);
      assert.strictEqual(settles.passes, 1);
      assert.strictEqual(terminals.length, 1);
      const pending = yield* plane.undeliveredSettles();
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0]?.settledRunId, "run-1");
      assert.strictEqual(pending[0]?.recipientRunId, "run-workflow");
      assert.match(pending[0]?.outcome ?? "", /child_exited/);
    }),
  );

  it.effect("a run outside a group publishes without a reaction", () =>
    Effect.gen(function* () {
      reactions.length = 0;
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);

      yield* server.publish({
        runId: "run-1",
        token: "token-1",
        records: [{ kind: "state", runId: "run-1", sequence: 1, at: 10, status: "running" }],
      });

      assert.deepStrictEqual(reactions, []);
    }),
  );

  it.effect("a publish with a foreign generation token is refused as a value", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);

      const outcome = yield* server.publish({
        runId: "run-1",
        token: "token-2",
        records: [{ kind: "state", runId: "run-1", sequence: 1, at: 10, status: "running" }],
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "unauthorized");
      assert.strictEqual(yield* plane.traceCount("run-1"), 0);
      const row = yield* plane.run("run-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "claimed");
      assert.strictEqual(row.value.feedCursor, 0);
    }),
  );
});

PerTestLayer("bootstrap", (it) => {
  it.effect("the answer carries the frame and both cursors", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;
      const server = yield* SessionServer;
      yield* claim(plane);
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        generation: "token-1",
        feedCursor: 2,
        appliedControl: 3,
        createdAt: 0,
        updatedAt: 0,
      });
      yield* catalog.put("run-1", entry);

      const outcome = yield* server.bootstrap({
        version: 1,
        runId: "run-1",
        sessionId: "s-1",
        token: "token-1",
        cwd: "/tmp/project",
        storePath: "/tmp/runs/run-1.sqlite",
        lockPath: "/tmp/runs/run-1.sqlite.lock",
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.strictEqual(outcome.success.resumeFrom, 2);
      assert.strictEqual(outcome.success.lastAppliedControl, 3);
      assert.deepStrictEqual(outcome.success.plan, plan);
      assert.strictEqual(outcome.success.provider.model, "demo-model");
      assert.strictEqual(Redacted.value(outcome.success.provider.apiKey), "sk-live-SECRET");
    }),
  );

  it.effect("the frame carries only the declared skills' metadata", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;
      const server = yield* SessionServer;
      yield* claim(plane);
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });
      const selective: LaunchPlan = {
        ...plan,
        definition: { ...plan.definition, skills: ["alpha"] },
        toolkit: { ...plan.toolkit, skills: ["alpha"] },
      };
      yield* catalog.put("run-1", { ...entry, plan: selective });

      const outcome = yield* server.bootstrap({
        version: 1,
        runId: "run-1",
        sessionId: "s-1",
        token: "token-1",
        cwd: "/tmp/project",
        storePath: "/tmp/runs/run-1.sqlite",
        lockPath: "/tmp/runs/run-1.sqlite.lock",
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.deepStrictEqual(
        outcome.success.skills.map((skill) => skill.name),
        ["alpha"],
      );
    }),
  );

  it.effect("a plan the claim persisted rehydrates the frame when the catalogue is empty", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);
      // The supervisor restarted: the memory catalogue is empty, the row's plan is not.
      yield* plane.upsertPlan("run-1", JSON.stringify(plan), 0);

      const outcome = yield* server.bootstrap({
        version: 1,
        runId: "run-1",
        sessionId: "s-1",
        token: "token-1",
        cwd: "/tmp/project",
        storePath: "/tmp/runs/run-1.sqlite",
        lockPath: "/tmp/runs/run-1.sqlite.lock",
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.deepStrictEqual(outcome.success.plan, plan);
      assert.strictEqual(outcome.success.provider.model, "demo-model");
      // The frame carries the plan's own policy, and the line says which one (D18, D43).
      assert.deepStrictEqual(outcome.success.policy, plan.policy);
      // The fallback is named once.
      assert.deepStrictEqual(
        log.lines.map((line) => line.code),
        ["run.rehydrated"],
      );
      const fields = log.lines[0]?.fields as Record<string, unknown> | undefined;
      assert.strictEqual(fields?.policyEnv, plan.policy.env);
      assert.strictEqual(fields?.policyDenied, plan.policy.paths.deny.length);
    }),
  );

  it.effect("the answer is no_plan when neither the catalogue nor the plane holds one", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);

      const outcome = yield* server.bootstrap({
        version: 1,
        runId: "run-1",
        sessionId: "s-1",
        token: "token-1",
        cwd: "/tmp/project",
        storePath: "/tmp/runs/run-1.sqlite",
        lockPath: "/tmp/runs/run-1.sqlite.lock",
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "no_plan");
      // The child exits on this answer and the row keeps its status, so the line is
      // the one place an operator can see why the run went nowhere.
      assert.deepStrictEqual(log.lines, [
        { code: "run.bootstrap_refused", fields: { runId: "run-1", code: "no_plan" } },
      ]);
    }),
  );
});

PerTestLayer("control", (it) => {
  it.effect("the stream serves from the requested control id", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const box = yield* ControlOutbox;
      const server = yield* SessionServer;
      yield* claim(plane);
      yield* box.enqueue({ kind: "pause", runId: "run-1", requestId: "c-1" });
      yield* box.enqueue({ kind: "pause", runId: "run-1", requestId: "c-2" });
      yield* box.enqueue({ kind: "pause", runId: "run-1", requestId: "c-3" });

      const served = yield* server
        .control({ runId: "run-1", token: "token-1", from: 1 })
        .pipe(Stream.take(2), Stream.runCollect);

      assert.deepStrictEqual(
        served.map((message) => message.requestId),
        ["c-2", "c-3"],
      );
    }),
  );
});

PerTestLayer("launchRun", (it) => {
  it.effect("a workflow caller mints one sibling in its own lane and under its own run", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      claims.length = 0;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        mode: "workflow",
        lane: "workflow",
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });
      const request = { kind: "single" as const, agent: "scout", task: "inspect" };
      const host = { model: { provider: "demo", modelId: "m" }, thinkingLevel: "low" as const };

      const outcome = yield* server.launchRun({
        runId: "run-1",
        token: "token-1",
        request,
        host,
      });

      assert.ok(Result.isSuccess(outcome), String(outcome));
      assert.strictEqual(outcome.success, "run-9");
      assert.deepStrictEqual(claims, [
        { request, options: { parentRunId: "run-1", lane: "workflow" } },
      ]);
    }),
  );

  it.effect("a launch is refused for a caller that is not a workflow run", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      yield* claim(plane);

      const outcome = yield* server.launchRun({
        runId: "run-1",
        token: "token-1",
        request: { kind: "single", agent: "scout", task: "inspect" },
        host: { model: { provider: "demo", modelId: "m" }, thinkingLevel: "low" },
      });

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "not_workflow");
    }),
  );

  it.effect("a sibling launch refuses an inline definition carrying policy", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const server = yield* SessionServer;
      claims.length = 0;
      yield* plane.upsertRun({
        runId: "run-1",
        status: "running",
        mode: "workflow",
        lane: "workflow",
        generation: "token-1",
        feedCursor: 0,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });
      const sibling = {
        runId: "run-1",
        token: "token-1",
        request: {
          kind: "single",
          agent: "nomad",
          task: "inspect",
          definition: {
            name: "nomad",
            role: "auditor",
            prompt: { role: "audit" },
            tools: ["read"],
            policy: { paths: { deny: [], allow: ["/tmp/allowed/**"] } },
          },
        },
        host: { model: { provider: "demo", modelId: "m" }, thinkingLevel: "low" },
      } as unknown as SiblingLaunch;

      const outcome = yield* server.launchRun(sibling);

      assert.ok(Result.isFailure(outcome));
      assert.strictEqual(outcome.failure.code, "invalid_request");
      assert.match(outcome.failure.detail, /policy/);
      assert.deepStrictEqual(claims, []);
    }),
  );
});
