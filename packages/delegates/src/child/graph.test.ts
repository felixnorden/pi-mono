/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/yield-in-call-argument -- a fixture builds its frame and asserts the yielded value in one line */
/* oxlint-disable effecttsgo/async-function, effecttsgo/strict-effect-provide -- the test drives the graph through Effect.runPromise and provides its layers at this entry, as the child's own entry does */
import { assert, it } from "@effect/vitest";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { Context, Effect, Layer, Record as Rec, Redacted, String as Str } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { BootstrapFrame } from "../transport/contract.ts";
import type { SpawnInvocation } from "../runtime/spawner.ts";
import { ChildGraphBuilderFromInvocationLayer } from "../layers.ts";
import { ChildLinkTestLayer } from "../runtime/link.ts";
import { ClockServiceLayer } from "../runtime/clock.ts";
import { SessionRuntimeTag } from "../runtime/session.ts";
import { ChildGraphBuilder } from "./main.ts";
import { nullLogSink, type LogSink, LogSinkServiceLayer } from "../runtime/log.ts";
import { fakeSessionEndpoint } from "../../test-support/fake-session-endpoint.ts";
import { EMPTY_POLICY } from "../../test-support/policy-fixture.ts";
import { callingApi, guardedToolOf, resultText } from "../../test-support/child-tools.ts";
import { makeTempDir, realPath, writeText } from "../../test-support/platform.ts";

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
    policy: EMPTY_POLICY,
  },
  provider: { provider, model, apiKey: Redacted.make("test-key") },
  policy: EMPTY_POLICY,
  skills: [],
  resumeFrom: 0,
  lastAppliedControl: 0,
};

it("a built child graph fills the session accessor its run task reads", async () => {
  // The live defect this covers: the child built its graph with the accessor ref left
  // undefined, so the run task's commit service threw "not ready" three milliseconds
  // in and no real delegation could run.
  const invocation = await invocationFor();
  const link = ChildLinkTestLayer(fakeSessionEndpoint({ frame, messages: [] }));
  const layers = ChildGraphBuilderFromInvocationLayer(invocation).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        link,
        ClockServiceLayer(() => 1_000),
        LogSinkServiceLayer(nullLogSink),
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

/** A frame whose plan is the scout's and whose resolved policy denies one root. */
const frameWithPolicy = (policy: BootstrapFrame["policy"]): BootstrapFrame => ({
  ...frame,
  policy,
  plan: { ...frame.plan, policy },
});

it("a child refuses read of the agent dir's auth.json and reads an ordinary file", async () => {
  const invocation = await invocationFor();
  const agentDir = await realPath(invocation.agentDir);
  await writeText(`${agentDir}/auth.json`, '{"key":"sk-live-child-secret"}');
  await writeText(`${agentDir}/notes.md`, "an ordinary file");
  const lines: { readonly code: string; readonly fields?: Record<string, unknown> }[] = [];
  const log: LogSink = {
    write: (_level, code, fields) => {
      lines.push(fields === undefined ? { code } : { code, fields });
    },
  };
  // The frame's policy is the only source: it arrives resolved and canonical (D18, D31).
  const denied = frameWithPolicy({
    env: "inherit",
    paths: { deny: [`${agentDir}/*.json`], allow: [] },
  });
  const layers = ChildGraphBuilderFromInvocationLayer(invocation).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ChildLinkTestLayer(fakeSessionEndpoint({ frame: denied, messages: [] })),
        ClockServiceLayer(() => 1_000),
        LogSinkServiceLayer(log),
      ),
    ),
  );

  const program = Effect.gen(function* () {
    const builder = yield* ChildGraphBuilder;
    const graph = yield* builder.build(denied, invocation);
    const tool = guardedToolOf(graph.runtime, "read");
    const refused = yield* Effect.promise(() =>
      tool.execute({ path: `${agentDir}/auth.json` }, callingApi(agentDir), BACKGROUND_CONTEXT),
    );
    const allowed = yield* Effect.promise(() =>
      tool.execute({ path: `${agentDir}/notes.md` }, callingApi(agentDir), BACKGROUND_CONTEXT),
    );
    return { refused, allowed };
  }).pipe(Effect.scoped, Effect.provide(layers));

  const observed = await Effect.runPromise(program);
  assert.ok(!("kind" in observed.refused), "a refusal is a result, never a park");
  assert.strictEqual("isError" in observed.refused ? observed.refused.isError : undefined, true);
  assert.ok(Str.includes(resultText(observed.refused), "path policy"));
  assert.ok(!Str.includes(resultText(observed.refused), "sk-live-child-secret"));
  assert.ok("output" in observed.allowed);
  assert.ok(Str.includes(resultText(observed.allowed), "an ordinary file"));

  const refusedLines = lines.filter((line) => line.code === "policy.refused");
  assert.strictEqual(refusedLines.length, 1);
  assert.strictEqual(refusedLines[0]?.fields?.tool, "read");
  assert.strictEqual(refusedLines[0]?.fields?.reason, "path");
  for (const line of lines) {
    for (const value of Rec.values(line.fields ?? {})) {
      assert.ok(!Str.includes(String(value), "sk-live-child-secret"));
    }
  }
});

it("a child refuses read @<agentDir>/auth.json", async () => {
  const invocation = await invocationFor();
  const agentDir = await realPath(invocation.agentDir);
  await writeText(`${agentDir}/auth.json`, '{"key":"sk-live-child-secret"}');
  const denied = frameWithPolicy({
    env: "inherit",
    paths: { deny: [`${agentDir}/*.json`], allow: [] },
  });
  const layers = ChildGraphBuilderFromInvocationLayer(invocation).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ChildLinkTestLayer(fakeSessionEndpoint({ frame: denied, messages: [] })),
        ClockServiceLayer(() => 1_000),
        LogSinkServiceLayer(nullLogSink),
      ),
    ),
  );

  const program = Effect.gen(function* () {
    const builder = yield* ChildGraphBuilder;
    const graph = yield* builder.build(denied, invocation);
    const tool = guardedToolOf(graph.runtime, "read");
    // The `@` is what the read tool strips before it opens the path (D30, D41).
    return yield* Effect.promise(() =>
      tool.execute({ path: `@${agentDir}/auth.json` }, callingApi(agentDir), BACKGROUND_CONTEXT),
    );
  }).pipe(Effect.scoped, Effect.provide(layers));

  const refused = await Effect.runPromise(program);
  assert.ok(!("kind" in refused), "a refusal is a result, never a park");
  assert.strictEqual("isError" in refused ? refused.isError : undefined, true);
  assert.ok(Str.includes(resultText(refused), "path policy"));
  assert.ok(!Str.includes(resultText(refused), "sk-live-child-secret"));
});
