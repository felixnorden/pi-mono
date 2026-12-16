/* oxlint-disable effecttsgo/async-function, effecttsgo/prefer-effect-array, effecttsgo/strict-effect-provide -- a fixture drives the link's promise-shaped layer per case, so a fresh scope per test is the point */
import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { BootstrapFrame, ControlMessage } from "../transport/contract.ts";
import { ChildLink, ChildLinkTestLayer } from "./link.ts";
import type { SpawnInvocation } from "./spawner.ts";
import { fakeSessionEndpoint } from "../../test-support/fake-session-endpoint.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";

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
  provider: {
    provider: "demo",
    model: "demo-model",
    apiKey: Redacted.make("secret-value"),
  },
  policy: EMPTY_POLICY,
  skills: [],
  resumeFrom: 2,
  lastAppliedControl: 3,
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

const message = (id: number): ControlMessage => ({
  kind: "pause",
  id,
  runId: "run-1",
  requestId: `c-${id}`,
});

it("the link opens with its spawn identity once and returns the frame", async () => {
  const endpoint = fakeSessionEndpoint({ frame });
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const link = yield* ChildLink;
      return yield* link.bootstrap(invocation);
    }).pipe(Effect.provide(ChildLinkTestLayer(endpoint))),
  );

  assert.ok(exit._tag === "Success", String(exit));
  assert.strictEqual(endpoint.calls.filter((call) => call.method === "connect").length, 1);
  const opened = endpoint.calls.find((call) => call.method === "bootstrap");
  assert.ok(opened !== undefined);
  const identity = opened.payload as { readonly runId: string; readonly token: string };
  assert.strictEqual(identity.runId, "run-1");
  assert.strictEqual(identity.token, "token-1");
  assert.deepStrictEqual(exit.value, frame);
});

it("a batch is published upward with its sequence and kind unchanged", async () => {
  const endpoint = fakeSessionEndpoint({ frame });
  const batch = {
    runId: "run-1",
    token: "token-1",
    records: [
      { kind: "state" as const, runId: "run-1", sequence: 1, at: 10, status: "running" as const },
    ],
  };
  const ack = await Effect.runPromise(
    Effect.gen(function* () {
      const link = yield* ChildLink;
      return yield* link.publish(batch);
    }).pipe(Effect.provide(ChildLinkTestLayer(endpoint))),
  );

  assert.strictEqual(ack.applied, 1);
  assert.deepStrictEqual(endpoint.calls.find((call) => call.method === "publish")?.payload, batch);
});

it("a call is refused as a typed value when the connection is gone", async () => {
  const endpoint = fakeSessionEndpoint({ frame });
  endpoint.close();
  const failure = await Effect.runPromise(
    Effect.gen(function* () {
      const link = yield* ChildLink;
      return yield* link
        .publish({ runId: "run-1", token: "token-1", records: [] })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(ChildLinkTestLayer(endpoint))),
  );

  assert.strictEqual(failure._tag, "LinkClosed");
  assert.strictEqual(
    endpoint.calls.filter((call) => call.method === "publish").length,
    1,
    "the link retried a call the caller can see",
  );
});

it("the control stream resumes after the applied cursor", async () => {
  const endpoint = fakeSessionEndpoint({
    frame,
    messages: [message(1), message(2), message(3), message(4), message(5)],
  });
  const ids = await Effect.runPromise(
    Effect.gen(function* () {
      const link = yield* ChildLink;
      yield* link.bootstrap(invocation);
      const served = yield* link.subscribe(3).pipe(Stream.runCollect);
      return served.map((entry) => entry.id);
    }).pipe(Effect.provide(ChildLinkTestLayer(endpoint))),
  );

  assert.deepStrictEqual(ids, [4, 5]);
  assert.deepStrictEqual(endpoint.subscriptions, [3]);
});

it.effect("a call is interrupted when its deadline passes and the link is closed", () =>
  Effect.gen(function* () {
    const endpoint = fakeSessionEndpoint({ frame });
    const hanging = { ...endpoint, bootstrap: () => Effect.never };
    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        const link = yield* ChildLink;
        return yield* link.bootstrap(invocation);
      }).pipe(
        Effect.provide(ChildLinkTestLayer(hanging, { handshakeTimeoutMs: 1_000 })),
        Effect.flip,
      ),
    );

    yield* TestClock.adjust(1_000);
    const failure = yield* Fiber.join(fiber);

    assert.strictEqual(failure._tag, "LinkClosed");
    assert.strictEqual(hanging.closed(), true);
  }),
);
