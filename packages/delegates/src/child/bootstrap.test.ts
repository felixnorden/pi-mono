/* oxlint-disable effecttsgo/async-function, effecttsgo/missed-pipeable-opportunity, effecttsgo/effect-fn-opportunity, effecttsgo/global-json, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/strict-effect-provide, effecttsgo/unnecessary-effect-gen -- these are test doubles and fixtures; the Effect-native forms add no coverage */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, Redacted, Stream } from "effect";
import { countingStorage } from "../../test-support/counting-storage.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import { fakeSessionEndpoint } from "../../test-support/fake-session-endpoint.ts";
import type { BootstrapFrame } from "../transport/contract.ts";
import { ChildLinkTestLayer } from "../runtime/link.ts";
import { type LogSink, LogSinkServiceLayer } from "../runtime/log.ts";
import type { SpawnInvocation } from "../runtime/spawner.ts";
import { LockHeld, StoreLock, StoreLockTestLayer } from "./lock.ts";
import {
  BootFailed,
  ChildGraphBuilder,
  bootstrap,
  type ChildGraph,
  ChildGraphBuilderTestLayer,
} from "./main.ts";

const log: LogSink & { readonly lines: { code: string; fields?: unknown }[] } = {
  lines: [],
  write: (_level, code, fields) => {
    log.lines.push({ code, fields });
  },
};

const invocation: SpawnInvocation = {
  entry: "/tmp/launcher.mjs",
  socketPath: "/tmp/sessions/pi-delegates-s-1-7.sock",
  token: "token-1",
  runId: "run-1",
  sessionId: "s-1",
  cwd: "/tmp/project",
  agentDir: "/tmp/agent",
  storePath: "/tmp/runs/run-1.sqlite",
  lockPath: "/tmp/runs/run-1.sqlite.lock",
};

const frame = (runId = "run-1"): BootstrapFrame => ({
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
      runId,
      runTaskId: 1,
      childRunId: runId,
      approval: { gates: [] },
      skills: [],
    },
    maxTurns: 40,
    prompt: "inspect",
    policy: EMPTY_POLICY,
  },
  provider: {
    provider: "demo",
    model: "demo-model",
    apiKey: Redacted.make("sk-live-SECRET"),
  },
  policy: EMPTY_POLICY,
  skills: [],
  resumeFrom: 2,
  lastAppliedControl: 3,
});

const graph = (frame: BootstrapFrame, onState: () => void): ChildGraph => ({
  frame,
  runtime: {} as ChildGraph["runtime"],
  session: { runtime: {} as ChildGraph["runtime"] },
  context: Context.empty() as ChildGraph["context"],
  heartbeatMs: 5_000,
  feed: {
    publishState: () => Effect.sync(onState),
    publishTerminal: () => Effect.succeed(0),
    publishControlApplied: () => Effect.void,
    publish: () => Effect.void,
    heartbeat: () => Effect.void,
    stream: () => Stream.empty,
  },
});

const recordingLock = (order: string[]) =>
  StoreLockTestLayer(
    StoreLock.of({
      acquire: (path, record) =>
        Effect.sync(() => {
          order.push("lock");
          return { path, record, release: Effect.sync(() => order.push("release")) };
        }),
      reclaimIfDead: () => Effect.succeed("absent"),
    }),
  );

const recordingBuilder = (order: string[], storage = countingStorage()) =>
  ChildGraphBuilderTestLayer(
    ChildGraphBuilder.of({
      build: (frame) =>
        Effect.sync(() => {
          order.push("open");
          void storage.open().catch(() => undefined);
          return graph(frame, () => order.push("state"));
        }),
    }),
  );

const BootstrapTestLayer = (
  endpoint: ReturnType<typeof fakeSessionEndpoint>,
  lock: Layer.Layer<StoreLock>,
  builder: Layer.Layer<ChildGraphBuilder>,
) => Layer.mergeAll(ChildLinkTestLayer(endpoint), lock, builder, LogSinkServiceLayer(log));

it("the frame is returned, the store opens once, and the lock is taken first", async () => {
  log.lines.length = 0;
  const order: string[] = [];
  const storage = countingStorage();
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* bootstrap(invocation);
      }),
    ).pipe(
      Effect.provide(
        BootstrapTestLayer(
          fakeSessionEndpoint({ frame: frame() }),
          recordingLock(order),
          recordingBuilder(order, storage),
        ),
      ),
    ),
  );

  assert.ok(exit._tag === "Success", String(exit));
  assert.strictEqual(exit.value.frame.plan.toolkit.runId, "run-1");
  assert.strictEqual(exit.value.frame.resumeFrom, 2);
  assert.strictEqual(exit.value.frame.lastAppliedControl, 3);
  assert.strictEqual(storage.opens(), 1);
  assert.deepStrictEqual(order, ["lock", "open", "state"]);
});

it("a frame for another run is refused before any open", async () => {
  const order: string[] = [];
  const storage = countingStorage();
  const failure = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* bootstrap(invocation);
      }),
    ).pipe(
      Effect.provide(
        BootstrapTestLayer(
          fakeSessionEndpoint({ frame: frame("run-2") }),
          recordingLock(order),
          recordingBuilder(order, storage),
        ),
      ),
      Effect.flip,
    ),
  );

  assert.strictEqual(failure._tag, "BootFailed");
  assert.strictEqual(storage.opens(), 0);
  assert.deepStrictEqual(order, []);
});

it("a refused identity never opens a store", async () => {
  const order: string[] = [];
  const storage = countingStorage();
  const failure = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* bootstrap(invocation);
      }),
    ).pipe(
      Effect.provide(
        BootstrapTestLayer(
          fakeSessionEndpoint({ frame: frame(), refuse: true }),
          recordingLock(order),
          recordingBuilder(order, storage),
        ),
      ),
      Effect.flip,
    ),
  );

  assert.strictEqual(failure._tag, "BootFailed");
  assert.strictEqual(storage.opens(), 0);
  assert.deepStrictEqual(order, []);
});

it("a held lock refuses the boot with one redacted line and exit code 1", async () => {
  log.lines.length = 0;
  const order: string[] = [];
  const storage = countingStorage();
  const held = StoreLockTestLayer(
    StoreLock.of({
      acquire: (path) => Effect.fail(LockHeld.make({ path, pid: 1 })),
      reclaimIfDead: () => Effect.succeed("absent"),
    }),
  );
  const failure = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* bootstrap(invocation);
      }),
    ).pipe(
      Effect.provide(
        BootstrapTestLayer(
          fakeSessionEndpoint({ frame: frame() }),
          held,
          recordingBuilder(order, storage),
        ),
      ),
      Effect.flip,
    ),
  );

  assert.strictEqual(failure._tag, "BootFailed");
  assert.strictEqual(failure.exitCode, 1);
  assert.strictEqual(storage.opens(), 0);
  assert.deepStrictEqual(
    log.lines.map((entry) => entry.code),
    ["child.boot_failed"],
  );
});

it("a graph that cannot build is logged without echoing the provider configuration", async () => {
  log.lines.length = 0;
  const order: string[] = [];
  const failing = ChildGraphBuilderTestLayer(
    ChildGraphBuilder.of({
      build: () => Effect.fail(BootFailed.make({ detail: "model layer failed", exitCode: 1 })),
    }),
  );
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* bootstrap(invocation);
      }),
    ).pipe(
      Effect.provide(
        BootstrapTestLayer(fakeSessionEndpoint({ frame: frame() }), recordingLock(order), failing),
      ),
    ),
  );

  assert.ok(exit._tag === "Failure");
  assert.strictEqual(log.lines.length, 1);
  assert.ok(!JSON.stringify(log.lines).includes("sk-live"));
  assert.ok(!JSON.stringify(log.lines).includes("SECRET"));
  assert.ok(!JSON.stringify(exit).includes("sk-live"));
});
