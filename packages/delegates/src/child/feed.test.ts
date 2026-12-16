/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Effect, Redacted, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ChildLink, ChildLinkTestLayer } from "../runtime/link.ts";
import type { LogSink } from "../runtime/log.ts";
import type { BootstrapFrame, PublishedRecord } from "../transport/contract.ts";
import { fakeSessionEndpoint } from "../../test-support/fake-session-endpoint.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import { MergePlatformLayer } from "../../test-support/layer-kit.ts";
import { FeedFull, makeFeed, type ChildFeed } from "./feed.ts";

const frame: BootstrapFrame = {
  plan: {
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
  },
  provider: { provider: "demo", model: "demo-model", apiKey: Redacted.make("secret") },
  policy: EMPTY_POLICY,
  skills: [],
  resumeFrom: 0,
  lastAppliedControl: 0,
};

const log: LogSink & { readonly lines: { code: string }[] } = {
  lines: [],
  write: (_level, code) => {
    log.lines.push({ code });
  },
};

const linkLayer = ChildLinkTestLayer(fakeSessionEndpoint({ frame, messages: [] }));
const PerTestLayer = it.layer(MergePlatformLayer(linkLayer), { buildPerTest: true });

const record = (sequence: number): PublishedRecord => ({
  kind: "state",
  runId: "run-1",
  sequence,
  at: sequence * 10,
  status: "running",
});

const feedFor = (feedDepth: number): Effect.Effect<ChildFeed, never, ChildLink> =>
  Effect.gen(function* () {
    const link = yield* ChildLink;
    return yield* makeFeed({
      link,
      runId: "run-1",
      token: "token-1",
      now: () => 0,
      feedDepth,
      log,
    });
  });

PerTestLayer("publish", (it) => {
  it.effect("a terminal state carries the fact it ended on and stops the heartbeat", () =>
    Effect.gen(function* () {
      const feed = yield* feedFor(8);

      yield* feed.publishTerminal("failed", { diagnostic: "the delegation runtime is not ready" });
      yield* TestClock.adjust("1 seconds");
      const served = yield* feed.stream(0).pipe(Stream.take(1), Stream.runCollect);

      // The row's own text reaches the plane; nothing follows it, because the run is over.
      assert.strictEqual(served.length, 1);
      assert.strictEqual(served[0]?.kind, "state");
      const state = served[0]?.kind === "state" ? served[0] : undefined;
      assert.strictEqual(state?.status, "failed");
      assert.strictEqual(state?.diagnostic, "the delegation runtime is not ready");
      assert.strictEqual(served[0]?.sequence, 1);
    }),
  );

  it.effect("one ordered record is published when a commit lands", () =>
    Effect.gen(function* () {
      const feed = yield* feedFor(8);

      yield* feed.publish(record(7));

      const served = yield* feed.stream(0).pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(served.length, 1);
      assert.strictEqual(served[0]?.sequence, 7);
      assert.strictEqual(served[0]?.kind, "state");
    }),
  );

  it.effect("the stream resumes after a requested sequence when the supervisor reconnects", () =>
    Effect.gen(function* () {
      const feed = yield* feedFor(8);
      yield* feed.publish(record(1));
      yield* feed.publish(record(2));
      yield* feed.publish(record(3));
      yield* feed.publish(record(4));

      const served = yield* feed.stream(2).pipe(Stream.take(2), Stream.runCollect);

      assert.deepStrictEqual(
        served.map((row) => row.sequence),
        [3, 4],
      );
    }),
  );

  it.effect("a heartbeat is published on the clock interval while the run is live", () =>
    Effect.gen(function* () {
      const feed = yield* feedFor(8);
      yield* Effect.forkScoped(feed.heartbeat(5_000));
      // Let the heartbeat reach its sleep before the clock advances.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* TestClock.adjust(5_000);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const served = yield* feed.stream(0).pipe(Stream.take(1), Stream.runCollect);
      assert.deepStrictEqual(
        served.map((row) => row.kind),
        ["heartbeat"],
      );
    }),
  );

  it.effect("a publisher refuses rather than reorders when the buffer reaches its depth", () =>
    Effect.gen(function* () {
      log.lines.length = 0;
      const feed = yield* feedFor(2);
      yield* feed.publish(record(1));
      yield* feed.publish(record(2));

      const refused = yield* feed.publish(record(3)).pipe(Effect.result);

      assert.ok(refused._tag === "Failure");
      assert.ok(Schema.is(FeedFull)(refused.failure));
      assert.deepStrictEqual(
        log.lines.map((line) => line.code),
        ["feed.full"],
      );
      const served = yield* feed.stream(0).pipe(Stream.take(2), Stream.runCollect);
      assert.deepStrictEqual(
        served.map((row) => row.sequence),
        [1, 2],
      );
    }),
  );
});
