/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/yield-in-call-argument -- a fixture builds its frame and asserts the yielded value in one line */
/* oxlint-disable effecttsgo/async-function, effecttsgo/strict-effect-provide -- the test drives the graph through Effect.runPromise and provides its layers at this entry, as the child's own entry does */
import { assert, it } from "@effect/vitest";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { Context, Effect, Layer, Redacted } from "effect";
import type { BootstrapFrame } from "../transport/contract.ts";
import type { SpawnInvocation } from "../runtime/spawner.ts";
import { childGraphBuilder } from "../layers.ts";
import { ChildLink } from "../runtime/link.ts";
import { ClockService } from "../runtime/clock.ts";
import { SessionRuntimeTag } from "../runtime/session.ts";
import { ChildGraphBuilder } from "./main.ts";
import { LogSinkService, nullLogSink } from "../runtime/log.ts";
import { fakeSessionEndpoint } from "../../test-support/fake-session-endpoint.ts";
import { makeTempDir } from "../../test-support/platform.ts";

const provider = getBuiltinProviders()[0] ?? "anthropic";
const model = String(getBuiltinModels(provider as "anthropic")[0]?.id ?? "claude-sonnet-4-5");

/** One child invocation whose store and agent directory are this test's own temp dirs. */
const invocationFor = async (): Promise<SpawnInvocation> => {
  const root = await makeTempDir("delegates-child-graph-");
  return {
    entry: "/tmp/launcher.mjs",
    socketPath: "/tmp/delegates-graph-test.sock",
    token: "gen-1",
    runId: "run-1",
    sessionId: "s-1",
    cwd: root,
    agentDir: root,
    storePath: `${root}/run-1.sqlite`,
    lockPath: `${root}/run-1.sqlite.lock`,
  };
};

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
  },
  provider: { provider, model, apiKey: Redacted.make("test-key") },
  resumeFrom: 0,
  lastAppliedControl: 0,
};

it("a built child graph fills the session accessor its run task reads", async () => {
  // The live defect this covers: the child built its graph with the accessor ref left
  // undefined, so the run task's commit service threw "not ready" three milliseconds
  // in and no real delegation could run.
  const invocation = await invocationFor();
  const link = ChildLink.layerTest(fakeSessionEndpoint({ frame, messages: [] }));
  const layers = childGraphBuilder(invocation).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        link,
        ClockService.layer(() => 1_000),
        LogSinkService.layer(nullLogSink),
      ),
    ),
  );

  const program = Effect.gen(function* () {
    const builder = yield* ChildGraphBuilder;
    const graph = yield* builder.build(frame, invocation);
    // The graph's accessor names its own runtime, and the runner really runs.
    const runner = graph.session.run;
    if (runner === undefined) return yield* Effect.die(new Error("no runner"));
    const ran = yield* runner(Effect.succeed("read"));
    return {
      ran,
      runtime: graph.session.runtime === graph.runtime,
      access: Context.get(graph.context, SessionRuntimeTag) === graph.runtime,
    };
  }).pipe(Effect.scoped, Effect.provide(layers));

  const observed = await Effect.runPromise(program);

  assert.strictEqual(observed.ran, "read");
  assert.strictEqual(observed.runtime, true);
  assert.strictEqual(observed.access, true);
});
