/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { ControlPlane } from "../../control/plane.ts";
import { AdmissionRefused, AdmissionService } from "../../runtime/admission-service.ts";
import { ClockService } from "../../runtime/clock.ts";
import { RunRouter, type ClaimOptions } from "../../runtime/router.ts";
import type { HostDefaults, LaunchRequest } from "./launch.ts";
import { GroupCoordinator, type GroupOpenInput } from "./group.ts";
import { layerKit } from "../../../test-support/layer-kit.ts";

const NOW = 1_000;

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

const claims: { request: LaunchRequest; options: ClaimOptions | undefined }[] = [];
let nextRun = 0;
/** How many members the test's admission double says are live; the claim double adds one. */
let live = 0;

/** The caps a case sets before it acts; the layer reads the same object. */
const caps = { laneCap: 2, sessionCeiling: 9, pollMs: 1_000 };

const reset = () => {
  claims.length = 0;
  nextRun = 0;
  live = 0;
  caps.laneCap = 2;
  caps.sessionCeiling = 9;
};

const base = Layer.mergeAll(
  ControlPlane.layerTest(),
  ClockService.layer(() => NOW),
);

const router = Layer.unwrap(
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    return RunRouter.layerTest({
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
      act: () => Effect.succeed(Result.succeed({ controlId: 1, kind: "stop" })),
    });
  }),
).pipe(Layer.provideMerge(base));

const admission = AdmissionService.layerTest(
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
).pipe(Layer.provideMerge(base));

const app = GroupCoordinator.layer({ host: () => host }).pipe(
  Layer.provideMerge(Layer.mergeAll(base, router, admission)),
);

const perTest = it.layer(layerKit(app), { buildPerTest: true });

perTest("open", (it) => {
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
});
