/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { join, makeTempDir } from "../test-support/platform.ts";
import { Array as Arr, Context, Effect, Layer, Ref, Schema, Option } from "effect";
import { stubHostSource } from "../test-support/stub-model-source.ts";
import {
  ClockService,
  systemTimers,
  TimersService,
  ClockServiceLayer,
  TimersServiceLayer,
} from "./runtime/clock.ts";
import { HostModelAdapter } from "./runtime/models.ts";
import { LogSinkService, nullLogSink, type LogSink, LogSinkServiceLayer } from "./runtime/log.ts";
import { McpHostService } from "./runtime/mcp.ts";
import type { SessionIdentity } from "./runtime/session.ts";
import { EMPTY_SKILL_SCAN, SkillsCatalogue } from "./domain/skills.ts";
import { ModelSourceService, ModelSourceServiceLayer } from "./domain/model-source.ts";
import { StorageError, StorageService, StorageServiceLayer } from "./runtime/storage.ts";
import {
  IdleWatchLayer,
  SessionSeamsLayer,
  openSessionRuntime,
  openSupervisorRuntime,
  supervisorControlPlanePath,
} from "./layers.ts";
import type { HandleAccessor, SessionHandle } from "./runtime/handle.ts";
import { SessionRuntimeTag } from "./runtime/session.ts";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { failingStorage } from "../test-support/failing-storage.ts";
import { storePathFor } from "./runtime/session.ts";
import { CountingRuntimeLayer } from "../test-support/counting-runtime.ts";
import {
  runTools,
  WorkflowService,
  WorkflowServiceLayer,
} from "./domain/orchestration/workflow.ts";
import { TestClock } from "effect/testing";
import { ControlPlane, ControlPlaneTestLayer, ControlPlaneLayer } from "./control/plane.ts";
import { Children, ChildrenTestLayer } from "./runtime/children.ts";
import { RunRouter } from "./runtime/router.ts";
import { readDelegatesConfig } from "./runtime/config.ts";

const counted = CountingRuntimeLayer;

/** One parked run as a closed supervisor left it: the row, its store and its gate. */
const parkedRows = (sessionId: string, runId: string) =>
  Effect.flatMap(ControlPlane, (plane) =>
    plane
      .transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.upsertRun({
            runId,
            sessionId,
            lane: "default",
            definition: "vault-scout",
            mode: "single",
            execution: "wait",
            status: "parked",
            generation: `${runId}-1`,
            feedCursor: 3,
            appliedControl: 0,
            createdAt: 0,
            updatedAt: 30,
            lastSeenAt: 30,
            diagnostic: "waiting on gate vault-access",
          });
          yield* tx.upsertStore({
            runId,
            storePath: join("/tmp", `${runId}.sqlite`),
            lockPath: join("/tmp", `${runId}.sqlite.lock`),
            generation: `${runId}-1`,
          });
          yield* tx.upsertGate({
            runId,
            gate: "vault-access",
            status: "pending",
            requestedAt: 20,
            deadline: 0,
            childRunIds: [],
          });
        }),
      )
      .pipe(Effect.orDie),
  );

const identityFor = async (): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-layers-");
  return { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

it.effect("the clock layer reads the host's now function when it is built with one", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(ClockServiceLayer(() => 42));
    const clock = Context.get(context, ClockService).now;
    assert.strictEqual(clock(), 42);
  }),
);

it.effect("the model source reads the host thunk at each call, not once at build", () =>
  Effect.gen(function* () {
    const first = { model: { provider: "a", modelId: "a" }, thinkingLevel: "low" } as const;
    const second = { model: { provider: "b", modelId: "b" }, thinkingLevel: "high" } as const;
    let host: typeof first | typeof second = first;
    const context = yield* Layer.build(ModelSourceServiceLayer(models(), () => host));
    const source = Context.get(context, ModelSourceService);

    host = second;
    assert.deepStrictEqual(source.host(), second);
  }),
);

it.effect("the model source refuses to invent a host model when none is given", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(ModelSourceServiceLayer(models(), undefined));
    assert.throws(
      () => Context.get(context, ModelSourceService).host(),
      /No host model for this session/,
    );
  }),
);

it.effect("one build constructs each seam once when three tags resolve from it", () =>
  Effect.gen(function* () {
    const storage: { builds: number } = { builds: 0 };
    const log: { builds: number } = { builds: 0 };
    const timers: { builds: number } = { builds: 0 };
    const layer = Layer.mergeAll(
      counted(
        StorageServiceLayer(() => Promise.resolve(new MemoryStorage())),
        storage,
      ),
      counted(LogSinkServiceLayer(nullLogSink), log),
      counted(TimersServiceLayer(systemTimers), timers),
    );

    const context = yield* Layer.build(layer);
    Context.get(context, StorageService);
    Context.get(context, LogSinkService);
    Context.get(context, TimersService);

    assert.deepStrictEqual(
      { storage: storage.builds, log: log.builds, timers: timers.builds },
      { storage: 1, log: 1, timers: 1 },
    );
  }),
);

it.effect("the storage layer fails the build with a StorageError when its open rejects", () =>
  Effect.gen(function* () {
    const failing = Layer.build(StorageServiceLayer(() => Promise.reject(new Error("no store"))));
    const error = yield* Effect.flip(failing);
    assert.ok(Schema.is(StorageError)(error), String(error));

    const context = yield* Layer.build(
      SessionSeamsLayer({
        identity: yield* Effect.promise(identityFor),
        models: new HostModelAdapter(stubHostSource()),
        skills: EMPTY_SKILL_SCAN,
      }),
    );
    assert.deepStrictEqual(Context.get(context, SkillsCatalogue).all(), []);
    assert.deepStrictEqual(Context.get(context, McpHostService).connections, []);
  }),
);

const models = () => new HostModelAdapter(stubHostSource());

/** A temp identity whose session id differs, so a swap moves the store. */
const nextIdentity = (sessionId: string): Effect.Effect<SessionIdentity> =>
  Effect.map(Effect.promise(identityFor), (identity) => ({ ...identity, sessionId }));

it.effect("the supervisor resolves the configured policy once", () =>
  Effect.gen(function* () {
    const identity = yield* nextIdentity("s-policy-once");
    const base = readDelegatesConfig(identity.agentDir);
    let denyReads = 0;
    const config = {
      ...base,
      policy: {
        ...base.policy,
        paths: {
          get deny() {
            denyReads += 1;
            return base.policy.paths.deny;
          },
          allow: base.policy.paths.allow,
        },
      },
    };

    const supervisor = yield* Effect.promise(() =>
      openSupervisorRuntime({ identity, config, skills: EMPTY_SKILL_SCAN }),
    );
    try {
      assert.strictEqual(denyReads, 1);
    } finally {
      yield* Effect.promise(() => supervisor.close());
    }
  }),
);

it.effect(
  "two awaiters of the same close share one settled result when close is called twice",
  () =>
    Effect.gen(function* () {
      const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
      const identity = yield* nextIdentity("a");
      const storage = new MemoryStorage();
      let storeCloses = 0;
      const counted = new Proxy(storage, {
        get(target, property, receiver) {
          if (property === "close") {
            return async (context: never) => {
              storeCloses += 1;
              await target.close(context);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const handle = yield* Effect.promise(() =>
        openSessionRuntime(
          { identity, models: models(), skills: EMPTY_SKILL_SCAN },
          current,
          SessionSeamsLayer(
            { identity, models: models(), skills: EMPTY_SKILL_SCAN },
            { storage: counted },
          ),
        ),
      );

      // Both awaiters resolve and the scope's finalizers run once.
      yield* Effect.promise(() => Promise.all([handle.close(), handle.close()]));
      assert.strictEqual(storeCloses, 1);
    }),
);

it.effect(
  "a tool call after a swap resolves the new runtime when the previous handle is closed",
  () =>
    Effect.gen(function* () {
      const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
      const first = yield* nextIdentity("a");
      const second = yield* nextIdentity("b");
      yield* Effect.promise(() =>
        openSessionRuntime(
          { identity: first, models: models(), skills: EMPTY_SKILL_SCAN },
          current,
          SessionSeamsLayer({ identity: first, models: models(), skills: EMPTY_SKILL_SCAN }),
        ),
      );
      const previous = Ref.getUnsafe(current);
      assert.ok(previous !== undefined);

      yield* Effect.promise(() =>
        openSessionRuntime(
          { identity: second, models: models(), skills: EMPTY_SKILL_SCAN },
          current,
          SessionSeamsLayer({ identity: second, models: models(), skills: EMPTY_SKILL_SCAN }),
        ),
      );
      yield* Effect.promise(() => previous.close?.() ?? Promise.resolve());

      const live = Ref.getUnsafe(current);
      if (live?.run === undefined) throw new Error("the session did not open");
      const sessionId = yield* live.run(
        Effect.map(SessionRuntimeTag, (runtime) => runtime.sessionId),
      );
      assert.strictEqual(sessionId, "b");
    }),
);

it.effect("a session opens from the graph when no overrides are passed", () =>
  Effect.gen(function* () {
    const identity = yield* nextIdentity("s-1");
    const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
    const handle = yield* Effect.promise(() =>
      openSessionRuntime({ identity, models: models(), skills: EMPTY_SKILL_SCAN }, current),
    );

    assert.strictEqual(handle.runtime.storePath, storePathFor(identity));
    assert.strictEqual(handle.runtime.sessionId, "s-1");
    assert.strictEqual(handle.runtime.state.kind, "ready");
    // The close lives on the handle only: the runtime no longer owns one.
    assert.strictEqual("close" in handle.runtime, false);
    yield* Effect.promise(() => handle.close());
  }),
);

it.effect("a test that needs a failing storage seam provides it through the layer", () =>
  Effect.gen(function* () {
    const identity = yield* nextIdentity("s-1");
    const { storage, failAnyNext } = failingStorage(new MemoryStorage());
    failAnyNext();
    const failed = yield* Effect.promise(async () => {
      try {
        await openSessionRuntime(
          { identity, models: models(), skills: EMPTY_SKILL_SCAN },
          undefined,
          SessionSeamsLayer({ identity, models: models(), skills: EMPTY_SKILL_SCAN }, { storage }),
        );
        return false;
      } catch {
        return true;
      }
    });
    assert.strictEqual(failed, true);
  }),
);

it.effect("a failed open releases what the build acquired before failing", () =>
  Effect.gen(function* () {
    const identity = yield* nextIdentity("s-1");
    const events: string[] = [];
    const { storage, failAnyNext } = failingStorage(new MemoryStorage());
    failAnyNext();
    const acquired = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => events.push("acquired")),
        () => Effect.sync(() => events.push("released")),
      ),
    );
    const failed = yield* Effect.promise(async () => {
      try {
        await openSessionRuntime(
          { identity, models: models(), skills: EMPTY_SKILL_SCAN },
          undefined,
          Layer.mergeAll(
            SessionSeamsLayer(
              { identity, models: models(), skills: EMPTY_SKILL_SCAN },
              { storage },
            ),
            acquired,
          ),
        );
        return false;
      } catch {
        return true;
      }
    });

    // No `dispose` runs on this path: the release is the only thing that proves it.
    assert.strictEqual(failed, true);
    assert.deepStrictEqual(events, ["acquired", "released"]);
  }),
);

/** One handle over the seams a fixture needs, its workflow layer counted. */
const openCounted = (
  identity: SessionIdentity,
  current: Ref.Ref<HandleAccessor | undefined>,
  counter: { builds: number },
): Effect.Effect<SessionHandle> =>
  Effect.promise(() =>
    openSessionRuntime(
      { identity, models: models(), skills: EMPTY_SKILL_SCAN },
      current,
      SessionSeamsLayer({ identity, models: models(), skills: EMPTY_SKILL_SCAN }),
      { workflow: CountingRuntimeLayer(WorkflowServiceLayer, counter) },
    ),
  );

/** One script tool call: a refusal still runs the whole call path inside the handle. */
const callStatus = (current: Ref.Ref<HandleAccessor | undefined>): Promise<unknown> => {
  const found = current.pipe(
    runTools,
    Arr.findFirst((candidate) => candidate.name === "status"),
  );
  const tool = Option.getOrUndefined(found);
  assert.ok(tool !== undefined);
  return tool.execute({ run: "run:missing" }, undefined as never, undefined as never);
};

it.effect("the workflow layer builds once per handle when two tool calls run on one session", () =>
  Effect.gen(function* () {
    const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
    const counter: { builds: number } = { builds: 0 };
    const identity = yield* nextIdentity("s-1");
    const handle = yield* openCounted(identity, current, counter);
    try {
      // One service instance serves every call; the graph built it at open.
      const service = yield* handle.run(WorkflowService);
      yield* Effect.promise(() => Promise.all([callStatus(current), callStatus(current)]));
      const afterCalls = yield* handle.run(WorkflowService);
      assert.strictEqual(afterCalls, service);
      assert.strictEqual(counter.builds, 1);
    } finally {
      yield* Effect.promise(() => handle.close());
    }
  }),
);

it.effect("one more layer is built when a tool call runs after a session swap", () =>
  Effect.gen(function* () {
    const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
    const first: { builds: number } = { builds: 0 };
    const second: { builds: number } = { builds: 0 };
    const firstIdentity = yield* nextIdentity("s-1");
    const secondIdentity = yield* nextIdentity("s-2");
    const before = yield* openCounted(firstIdentity, current, first);
    const after = yield* openCounted(secondIdentity, current, second);
    try {
      // The seam reads the Ref, so the call lands in the replacement's graph.
      yield* Effect.promise(() => callStatus(current));
      assert.deepStrictEqual(
        { second: second.builds, first: first.builds },
        { second: 1, first: 1 },
      );
    } finally {
      yield* Effect.promise(() => after.close());
      yield* Effect.promise(() => before.close());
    }
  }),
);

it.effect("the idle watch asks the reap guard about every running row once per beat", () => {
  const evaluated: string[] = [];
  const children = ChildrenTestLayer(undefined, (runId) => {
    evaluated.push(runId);
    return "kept";
  });
  return Effect.gen(function* () {
    const plane = yield* ControlPlane;
    for (const runId of ["run-a", "run-b"]) {
      yield* plane.upsertRun({
        runId,
        status: "running",
        feedCursor: 1,
        appliedControl: 0,
        createdAt: 0,
        updatedAt: 0,
      });
    }
    yield* plane.upsertRun({
      runId: "run-done",
      status: "answered",
      feedCursor: 2,
      appliedControl: 0,
      createdAt: 0,
      updatedAt: 0,
    });
    yield* Layer.build(IdleWatchLayer(1_000));
    yield* TestClock.adjust(1_000);

    // One pass over the running rows; the terminal row is never a candidate.
    assert.deepStrictEqual([...new Set(evaluated)], ["run-a", "run-b"]);
  }).pipe(Effect.provide([children, ControlPlaneTestLayer()]), Effect.scoped);
});

it.effect("an open group claims what its rows owe when the supervisor opens", () =>
  Effect.gen(function* () {
    const identity = yield* nextIdentity("s-group");
    const groupId = "group-1";
    // The plane a restart finds: an open group with one queued member and no child.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          ControlPlaneLayer(supervisorControlPlanePath({ identity })),
        );
        const plane = Context.get(context, ControlPlane);
        yield* plane.upsertGroup({
          groupId,
          runId: "run-group",
          mode: "fanout",
          lane: "audit",
          policy: "allSettled",
          status: "open",
          openedAt: 0,
        });
        yield* plane.upsertGroupMember({
          groupId,
          position: 1,
          agent: "absent-agent",
          task: "read alpha",
          status: "queued",
        });
      }),
    );
    const lines: { code: string; fields?: unknown }[] = [];
    const sink: LogSink = {
      write: (_level, code, fields) => {
        lines.push({ code, fields });
      },
    };

    const supervisor = yield* Effect.promise(() =>
      openSupervisorRuntime({ identity, log: sink, skills: EMPTY_SKILL_SCAN }),
    );
    try {
      const members = yield* supervisor.run(
        Effect.flatMap(ControlPlane, (plane) => plane.membersOf(groupId).pipe(Effect.orDie)),
      );

      // The queued member is claimed, or refused with the reason the claim gave.
      assert.strictEqual(members.length, 1);
      assert.strictEqual(members[0]?.status, "failed");
      assert.match(members[0]?.diagnostic ?? "", /absent-agent/);
      assert.strictEqual(Arr.filter(lines, (line) => line.code === "group.resumed").length, 1);
    } finally {
      yield* Effect.promise(() => supervisor.close());
    }
  }),
);

it.effect(
  "the run is answered from the plane and no child is spawned when a second supervisor opens",
  () =>
    Effect.gen(function* () {
      const identity = yield* nextIdentity("s-restart");
      const runId = "run-gate";
      const first = yield* Effect.promise(() =>
        openSupervisorRuntime({ identity, skills: EMPTY_SKILL_SCAN }),
      );
      yield* first.run(parkedRows(identity.sessionId, runId));
      yield* Effect.promise(() => first.close());

      // The same plane, a new supervisor: the rows are the record and the child is gone.
      const second = yield* Effect.promise(() =>
        openSupervisorRuntime({ identity, skills: EMPTY_SKILL_SCAN }),
      );
      try {
        const view = yield* second.run(Effect.flatMap(RunRouter, (router) => router.read(runId)));
        const spawned = yield* second.run(Effect.flatMap(Children, (children) => children.list));
        const rows = yield* second.run(
          Effect.flatMap(ControlPlane, (plane) => plane.allRuns().pipe(Effect.orDie)),
        );

        assert.ok(Option.isSome(view));
        assert.strictEqual(view.value.status, "waiting");
        assert.strictEqual(view.value.diagnostic, "waiting on gate vault-access");
        assert.deepStrictEqual(spawned, [], "a non-terminal row is a claim, not a live process");
        assert.deepStrictEqual(
          Arr.map(rows, (row) => [row.runId, row.status]),
          [[runId, "parked"]],
        );
      } finally {
        yield* Effect.promise(() => second.close());
      }
    }),
);
