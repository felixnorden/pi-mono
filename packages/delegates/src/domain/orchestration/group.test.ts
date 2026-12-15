/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option, Result } from "effect";
import { ControlPlane, ControlPlaneTestLayer } from "../../control/plane.ts";
import type { RunLifecycle, RunRow } from "../../control/schema.ts";
import { AdmissionRefused, AdmissionServiceTestLayer } from "../../runtime/admission-service.ts";
import { ClockServiceLayer } from "../../runtime/clock.ts";
import { type ClaimOptions, RunRouterTestLayer } from "../../runtime/router.ts";
import { textFor, type HostDefaults, type LaunchRequest } from "./launch.ts";
import { GroupCoordinator, type GroupOpenInput, GroupCoordinatorLayer } from "./group.ts";
import { decodeGroupAccessPolicy } from "./group-policy.ts";
import type { ResolvedPolicy } from "../../transport/contract.ts";
import { viewOfRow } from "../view.ts";
import { MergePlatformLayer } from "../../../test-support/layer-kit.ts";

const NOW = 1_000;

const groupAccessPolicy: ResolvedPolicy = {
  env: "allowlist",
  paths: { deny: ["/tmp/group-policy/**"], allow: [] },
};

const host: HostDefaults = {
  model: { provider: "demo", modelId: "demo-model" },
  thinkingLevel: "off",
};

/** The two-agent fanout every case opens; a case adds its own lane cap. */
const twoMembers: GroupOpenInput = {
  mode: "fanout",
  lane: "audit",
  policy: "allSettled",
  members: [
    { agent: "scout", task: "read alpha.txt" },
    { agent: "scout", task: "read beta.txt" },
  ],
};

const threeMembers: GroupOpenInput = {
  mode: "fanout",
  lane: "audit",
  policy: "failFast",
  members: [
    { agent: "scout", task: "read alpha.txt" },
    { agent: "scout", task: "read beta.txt" },
    { agent: "scout", task: "read note.txt" },
  ],
};

const claims: { request: LaunchRequest; options: ClaimOptions | undefined }[] = [];
const acts: { runId: string; verb: string }[] = [];
let nextRun = 0;
/** How many members the test's admission double says are live; the claim double adds one. */
let live = 0;

/** The caps a case sets before it acts; the layer reads the same object. */
const caps = { laneCap: 2, sessionCeiling: 9, pollMs: 1_000 };

const reset = () => {
  claims.length = 0;
  acts.length = 0;
  nextRun = 0;
  live = 0;
  caps.laneCap = 2;
  caps.sessionCeiling = 9;
};

const runOf = (runId: string, status: RunLifecycle, groupRunId: string): RunRow => ({
  runId,
  status,
  lane: "audit",
  definition: "scout",
  mode: "single",
  parentRunId: groupRunId,
  feedCursor: 1,
  appliedControl: 0,
  createdAt: NOW,
  updatedAt: NOW,
  ...(status === "answered" ? { answer: "hello", terminalAt: NOW } : {}),
});

const BaseLayer = Layer.mergeAll(
  ControlPlaneTestLayer(),
  ClockServiceLayer(() => NOW),
);

const RouterLayer = Layer.unwrap(
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    return RunRouterTestLayer({
      claim: Effect.fnUntraced(function* (request, _host, options) {
        const runId = `run-${nextRun + 1}`;
        nextRun += 1;
        live += 1;
        claims.push({ request, options });
        yield* plane.upsertRun({
          runId,
          lane: options?.lane ?? "default",
          definition: request.kind === "single" ? request.agent : request.kind,
          mode: "single",
          status: "claimed",
          feedCursor: 0,
          appliedControl: 0,
          createdAt: NOW,
          updatedAt: NOW,
          ...(options?.parentRunId === undefined ? {} : { parentRunId: options.parentRunId }),
        });
        return Result.succeed({
          runId,
          storePath: `/tmp/${runId}.sqlite`,
          lockPath: `/tmp/${runId}.sqlite.lock`,
          generation: runId,
        });
      }, Effect.orDie),
      read: () => Effect.succeedNone,
      rehydrate: () => Effect.succeedNone,
      act: (runId, verb) =>
        Effect.sync(() => {
          acts.push({ runId, verb: verb.kind });
          return Result.succeed({ controlId: acts.length, kind: verb.kind });
        }),
    });
  }),
).pipe(Layer.provideMerge(BaseLayer));

const admission = AdmissionServiceTestLayer(
  (lane) =>
    live < caps.laneCap
      ? Result.succeed({ laneLive: live, sessionLive: live })
      : Result.fail(
          AdmissionRefused.make({
            message: `Lane "${lane}" is at its capacity: ${live} of ${caps.laneCap} live, ${live} of ${caps.sessionCeiling} in the session.`,
            retryAt: NOW + caps.pollMs,
          }),
        ),
  caps,
).pipe(Layer.provideMerge(BaseLayer));

const app = GroupCoordinatorLayer({ host: () => host, policy: groupAccessPolicy }).pipe(
  Layer.provideMerge(Layer.mergeAll(BaseLayer, RouterLayer, admission)),
);

const PerTestLayer = it.layer(MergePlatformLayer(app), { buildPerTest: true });

PerTestLayer("open", (it) => {
  it.effect("the members are recorded and the first admits when the lane has room", () =>
    Effect.gen(function* () {
      reset();
      caps.laneCap = 1;
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;

      const group = yield* coordinator.open(twoMembers);

      const groups = yield* plane.allGroups();
      const members = yield* plane.membersOf(group.groupId);
      assert.strictEqual(groups.length, 1);
      assert.strictEqual(groups[0]?.runId, group.runId);
      assert.strictEqual(members.length, 2);
      assert.deepStrictEqual(
        members.map((member) => [member.position, member.status, member.childRunId]),
        [
          [1, "claimed", "run-1"],
          [2, "queued", undefined],
        ],
      );
      assert.match(members[1]?.diagnostic ?? "", /"audit"/);
      assert.strictEqual(claims.length, 1);
      assert.strictEqual(claims[0]?.options?.parentRunId, group.runId);
      assert.strictEqual(claims[0]?.options?.lane, "audit");
    }),
  );

  it.effect("a group records its access policy with its run", () =>
    Effect.gen(function* () {
      reset();
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;

      const group = yield* coordinator.open(twoMembers);

      const stored = yield* plane.readPlan(group.runId);
      assert.ok(Option.isSome(stored), "the group run records its access policy");
      assert.deepStrictEqual(decodeGroupAccessPolicy(stored.value), Option.some(groupAccessPolicy));
    }),
  );
});

PerTestLayer("react", (it) => {
  it.effect("the queued member is claimed when a settle fact frees a slot", () =>
    Effect.gen(function* () {
      reset();
      caps.laneCap = 1;
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;
      const group = yield* coordinator.open(twoMembers);

      // The first member's terminal row is the settle fact; the lane frees with it.
      yield* plane.upsertRun(runOf("run-1", "answered", group.runId));
      live = 0;
      yield* coordinator.react({ runId: "run-1" });

      const members = yield* plane.membersOf(group.groupId);
      assert.deepStrictEqual(
        members.map((member) => [member.status, member.childRunId]),
        [
          ["answered", "run-1"],
          ["claimed", "run-2"],
        ],
      );
      // The second claim happened on the settle: the coordinator has no timer and no store.
      assert.strictEqual(claims.length, 2);
      assert.strictEqual(claims[1]?.options?.parentRunId, group.runId);
      assert.deepStrictEqual(acts, []);
    }),
  );

  it.effect("the reachable members are aborted when one member fails and failFast is set", () =>
    Effect.gen(function* () {
      reset();
      caps.laneCap = 3;
      caps.sessionCeiling = 3;
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;
      const group = yield* coordinator.open(threeMembers);
      assert.strictEqual(claims.length, 3);

      yield* plane.upsertRun(runOf("run-2", "failed", group.runId));
      yield* coordinator.react({ runId: "run-2" });

      assert.deepStrictEqual(acts, [
        { runId: "run-1", verb: "stop" },
        { runId: "run-3", verb: "stop" },
      ]);
      const members = yield* plane.membersOf(group.groupId);
      assert.strictEqual(members[1]?.status, "failed");
      const current = yield* plane.groupOf(group.groupId);
      assert.ok(Option.isSome(current));
      assert.strictEqual(current.value.status, "failed");
      assert.strictEqual(current.value.diagnostic, "child 2 failed");
      const run = yield* plane.run(group.runId);
      assert.ok(Option.isSome(run));
      assert.strictEqual(run.value.status, "failed");
    }),
  );

  it.effect("one failed member fails the group under allSettled too", () =>
    Effect.gen(function* () {
      reset();
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;
      const group = yield* coordinator.open(twoMembers);
      assert.strictEqual(claims.length, 2);

      // The second member fails while the first still runs; the group stays open.
      yield* plane.upsertRun({
        ...runOf("run-2", "failed", group.runId),
        diagnostic: "the model refused",
      });
      yield* coordinator.react({ runId: "run-2" });
      const midway = yield* plane.groupOf(group.groupId);
      assert.ok(Option.isSome(midway));
      assert.strictEqual(midway.value.status, "open");

      yield* plane.upsertRun(runOf("run-1", "answered", group.runId));
      yield* coordinator.react({ runId: "run-1" });

      const current = yield* plane.groupOf(group.groupId);
      assert.ok(Option.isSome(current));
      assert.strictEqual(current.value.status, "failed");
      assert.strictEqual(current.value.diagnostic, "child 2 failed");
      const run = yield* plane.run(group.runId);
      assert.ok(Option.isSome(run));
      assert.strictEqual(run.value.status, "failed");
    }),
  );

  it.effect(
    "the group's terminal row is written from member rollups when every member settles",
    () =>
      Effect.gen(function* () {
        reset();
        const coordinator = yield* GroupCoordinator;
        const plane = yield* ControlPlane;
        const group = yield* coordinator.open(twoMembers);

        yield* plane.upsertRun(runOf("run-1", "answered", group.runId));
        yield* coordinator.react({ runId: "run-1" });
        const midway = yield* plane.groupOf(group.groupId);
        assert.ok(Option.isSome(midway));
        assert.strictEqual(midway.value.status, "open");

        yield* plane.upsertRun(runOf("run-2", "answered", group.runId));
        yield* coordinator.react({ runId: "run-2" });

        const current = yield* plane.groupOf(group.groupId);
        assert.ok(Option.isSome(current));
        assert.strictEqual(current.value.status, "answered");
        assert.strictEqual(current.value.answer, "2 children answered");
        const run = yield* plane.run(group.runId);
        assert.ok(Option.isSome(run));
        assert.strictEqual(run.value.status, "answered");
        assert.strictEqual(run.value.answer, "2 children answered");
        // The answer text is the one the surface renders today.
        assert.strictEqual(
          textFor(viewOfRow(run.value)),
          `Run ${group.runId}: 2 children answered`,
        );
      }),
  );
});

PerTestLayer("resume", (it) => {
  it.effect("the group re-admits from rows after a restart when its members are still live", () =>
    Effect.gen(function* () {
      reset();
      caps.laneCap = 1;
      const coordinator = yield* GroupCoordinator;
      const plane = yield* ControlPlane;
      const group = yield* coordinator.open(twoMembers);

      // The first member settled while the coordinator was gone; a fresh
      // coordinator holds no memory, so `resume` re-reads the plane.
      yield* plane.upsertRun(runOf("run-1", "answered", group.runId));
      live = 0;
      const resumed = yield* coordinator.resume(group.groupId);

      assert.ok(Option.isSome(resumed));
      const members = yield* plane.membersOf(group.groupId);
      assert.deepStrictEqual(
        members.map((member) => [member.status, member.childRunId, member.answer]),
        [
          ["answered", "run-1", "hello"],
          ["claimed", "run-2", undefined],
        ],
      );
      // One member owed a claim, one claim made, and no member claimed twice.
      assert.strictEqual(claims.length, 2);
      assert.strictEqual(claims[1]?.options?.parentRunId, group.runId);

      yield* coordinator.resume(group.groupId);
      assert.strictEqual(claims.length, 2);
    }),
  );
});
