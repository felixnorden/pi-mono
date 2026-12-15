/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { AgentDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Effect, Result, Schema, String as EffectString } from "effect";
import { makeTempDir } from "../../../test-support/platform.ts";
import { rejects } from "../../../test-support/assertions.ts";
import { countingCommitRuntime } from "../../../test-support/counting-runtime.ts";
import { stubHostSource, type StubModelSource } from "../../../test-support/stub-model-source.ts";
import { waitFor } from "../../../test-support/wait.ts";
import { createCatalogue, defineAgent } from "../definitions.ts";
import { RunDoc, RunIndexDoc } from "../run-records.ts";
import { viewRun } from "../view.ts";
import { CODING_EXTENSION } from "../names.ts";
import { control } from "./control.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import type { LogFields, LogLevel, LogSink } from "../../runtime/log.ts";
import { requestId } from "../../runtime/bridge.ts";
import { type SessionRuntime } from "../../runtime/session.ts";

import {
  decodeLaunchRequest,
  HostModelMissing,
  launch,
  requestForIdentity,
  type HostDefaults,
  type LaunchRequest,
} from "./launch.ts";
import { openTestSession, runIn, type TestSession } from "../../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const catalogue = createCatalogue([deployer]);

const scoutDefinition = defineAgent({
  name: "scout",
  role: "Read-only explorer",
  prompt: { role: "You explore the repository." },
  tools: ["read"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
});

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

const open = async (
  log?: LogSink,
  options: {
    readonly hang?: boolean;
    readonly text?: string;
    readonly source?: StubModelSource;
    readonly toolCall?: { readonly name: string; readonly arguments: Record<string, unknown> };
  } = {},
): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-launch-");
  const { source, ...stub } = options;
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(source ?? stubHostSource(stub)),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const deps = (runtime: SessionRuntime, waitMs = 5_000) => ({
  runtime,
  catalogue,
  host,
  waitMs,
});

it("a launch fails before task creation when the host model is empty", async () => {
  const { sink, entries } = recordingSink();
  const runtime = await open(sink);
  try {
    await rejects(
      runIn(
        runtime,
        launch(
          { kind: "single", agent: "scout", task: "look" },
          {
            runtime,
            catalogue,
            host: { model: { provider: "", modelId: "" }, thinkingLevel: "low" },
            waitMs: 5_000,
          },
        ),
      ),
      (error: unknown) =>
        Schema.is(HostModelMissing)(error) &&
        EffectString.includes(error.message, "scout") &&
        EffectString.includes(error.message, "model.provider") &&
        EffectString.includes(error.message, "model.modelId"),
    );

    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds ?? [], []);
    assert.deepStrictEqual(
      EffectArray.map(entries, (entry) => entry.code),
      ["launch.host_model_missing"],
    );
    assert.strictEqual(entries[0]?.level, "error");
    assert.strictEqual(entries[0]?.fields.agent, "scout");
  } finally {
    await runtime.close();
  }
});

it("a timeout and a gate are logged with the run id, and settled is not", async () => {
  const timed = recordingSink();
  const slow = await open(timed.sink, { hang: true });
  try {
    const result = await runIn(
      slow,
      launch({ kind: "single", agent: "scout", task: "slow" }, deps(slow, 50)),
    );
    const waits = EffectArray.filter(timed.entries, (entry) =>
      EffectString.startsWith(entry.code, "wait."),
    );
    assert.deepStrictEqual(
      EffectArray.map(waits, (entry) => [entry.code, entry.fields.runId]),
      [["wait.timeout", result.view.runId]],
    );
  } finally {
    await slow.close();
  }

  const gated = recordingSink();
  const gatedRuntime = await open(gated.sink, {
    text: "deployed",
    toolCall: { name: "bash", arguments: { command: "echo deploy" } },
  });
  try {
    const parked = await runIn(
      gatedRuntime,
      launch({ kind: "single", agent: "deployer", task: "deploy it" }, deps(gatedRuntime, 10_000)),
    );
    assert.strictEqual(parked.view.status, "waiting");
    const waits = EffectArray.filter(gated.entries, (entry) =>
      EffectString.startsWith(entry.code, "wait."),
    );
    assert.deepStrictEqual(
      EffectArray.map(waits, (entry) => [entry.code, entry.fields.runId]),
      [["wait.gate", parked.view.runId]],
    );
    await runIn(
      gatedRuntime,
      control(
        { action: "approve", run: parked.view.runId, gate: "deploy" },
        { runtime: gatedRuntime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
  } finally {
    await gatedRuntime.close();
  }

  const answered = recordingSink();
  const done = await open(answered.sink, { text: "done" });
  try {
    await runIn(done, launch({ kind: "single", agent: "scout", task: "look" }, deps(done)));
    assert.deepStrictEqual(
      EffectArray.filter(answered.entries, (entry) => EffectString.startsWith(entry.code, "wait.")),
      [],
    );
  } finally {
    await done.close();
  }
}, 20_000);

it("a timed-out wait launch marks its run for one settle notice", async () => {
  const slow = await open(undefined, { hang: true });
  try {
    const timed = await runIn(
      slow,
      launch({ kind: "single", agent: "scout", task: "slow" }, deps(slow, 50)),
    );
    assert.notStrictEqual(timed.view.status, "answered");
    const doc = await slow.snapshot(RunDoc, timed.view.runId);
    assert.strictEqual(doc?.noticePending, true);
  } finally {
    await slow.close();
  }

  const detachedRuntime = await open(undefined, { hang: true });
  try {
    const detached = await runIn(
      detachedRuntime,
      launch(
        { kind: "single", agent: "scout", task: "slow", execution: "detached" },
        deps(detachedRuntime),
      ),
    );
    const doc = await detachedRuntime.snapshot(RunDoc, detached.view.runId);
    assert.strictEqual(doc?.noticePending, true);
  } finally {
    await detachedRuntime.close();
  }

  const done = await open(undefined, { text: "done" });
  try {
    const answered = await runIn(
      done,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(done)),
    );
    assert.strictEqual(answered.view.status, "answered");
    const doc = await done.snapshot(RunDoc, answered.view.runId);
    assert.strictEqual(doc?.noticePending, false);
  } finally {
    await done.close();
  }
}, 30_000);

it("a cancelled launch logs aborted and ends stopped", async () => {
  const { sink, entries } = recordingSink();
  const runtime = await open(sink, { hang: true });
  try {
    const controller = new AbortController();
    const pending = runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "slow" },
        { ...deps(runtime), signal: controller.signal },
      ),
    );
    // oxlint-disable-next-line effecttsgo/global-timers -- the abort fires after real time in an `async` test
    setTimeout(() => controller.abort(), 25);
    const result = await pending;

    assert.strictEqual(result.view.status, "stopped");
    const waits = EffectArray.filter(entries, (entry) =>
      EffectString.startsWith(entry.code, "wait."),
    );
    assert.deepStrictEqual(
      EffectArray.map(waits, (entry) => [entry.code, entry.fields.runId]),
      [["wait.aborted", result.view.runId]],
    );
  } finally {
    await runtime.close();
  }
});

it("a detached single launch returns before the child answers", async () => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = stubHostSource({ text: "late answer", hold: () => held, holdAt: [1] });
  const runtime = await open(undefined, { source });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", execution: "detached" },
        deps(runtime),
      ),
    );
    assert.strictEqual(result.view.answer, null);
    assert.ok(
      result.view.status === "queued" || result.view.status === "running",
      result.view.status,
    );
    assert.match(result.text, /^Run .* is (queued|running)\.$/);
    await waitFor(() => source.active === 1, "the child generation started while held");
    assert.ok(
      result.view.status === "queued" || result.view.status === "running",
      result.view.status,
    );
    release();
    await waitFor(
      async () => (await runIn(runtime, viewRun(result.view.runId, runtime))).status === "answered",
      "the detached run settles",
    );
  } finally {
    await runtime.close();
  }
});

it("a detached launch arms no deadline and writes no wait line", async () => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = stubHostSource({ text: "done", hold: () => held, holdAt: [1] });
  const { sink, entries } = recordingSink();
  const runtime = await open(sink, { source });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", execution: "detached" },
        deps(runtime),
      ),
    );
    await waitFor(() => source.active === 1, "the child generation started while held");
    release();
    await waitFor(
      async () => (await runtime.snapshot(RunDoc, result.view.runId))?.resolution === "answered",
      "the detached run settles",
    );
    assert.deepStrictEqual(
      EffectArray.map(
        EffectArray.filter(entries, (entry) => EffectString.startsWith(entry.code, "wait.")),
        (entry) => entry.code,
      ),
      [],
    );
  } finally {
    await runtime.close();
  }
});

it("an absent execution and execution wait share one request identity", async () => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = stubHostSource({ text: "ok", hold: () => held, holdAt: [1] });
  const runtime = await open(undefined, { source });
  try {
    const first = runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(runtime)),
    );
    await waitFor(
      async () => ((await runtime.snapshot(RunIndexDoc))?.runIds.length ?? 0) === 1,
      "the first run is claimed",
    );
    const second = runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look", execution: "wait" }, deps(runtime)),
    );
    release();
    const [absent, waited] = await Promise.all([first, second]);
    assert.strictEqual(absent.view.runId, waited.view.runId);
    assert.deepStrictEqual((await runtime.snapshot(RunIndexDoc))?.runIds, [absent.view.runId]);

    const third = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(runtime)),
    );
    assert.notStrictEqual(third.view.runId, absent.view.runId);
    assert.ok(EffectString.endsWith(third.view.runId, "#2"), third.view.runId);
  } finally {
    await runtime.close();
  }
});

it("two concurrent launches of one request commit one run", async () => {
  const session = await open(undefined, { text: "ok" });
  const commits = countingCommitRuntime(session);
  const runtime = commits.runtime;
  try {
    const request: LaunchRequest = { kind: "single", agent: "scout", task: "look" };
    const identity = requestId(runtime.sessionId, requestForIdentity(request));
    const [first, second] = await runIn(
      runtime,
      Effect.all([launch(request, deps(runtime)), launch(request, deps(runtime))], {
        concurrency: 2,
      }),
    );
    // One claim created the run; the other reused it, so the window did not widen.
    assert.strictEqual(commits.count(identity), 1);
    assert.strictEqual(first.view.runId, second.view.runId);
    assert.deepStrictEqual((await session.snapshot(RunIndexDoc))?.runIds, [first.view.runId]);
  } finally {
    await session.close();
  }
});

it("a detached and a wait launch of one request are two runs", async () => {
  const runtime = await open(undefined, { text: "ok" });
  try {
    const detached = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", execution: "detached" },
        deps(runtime),
      ),
    );
    const waited = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(runtime)),
    );
    assert.notStrictEqual(detached.view.runId, waited.view.runId);
    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(
      [...(index?.runIds ?? [])].sort(),
      [detached.view.runId, waited.view.runId].sort(),
    );
    assert.strictEqual(
      (await runtime.snapshot(RunDoc, detached.view.runId))?.execution,
      "detached",
    );
    assert.strictEqual((await runtime.snapshot(RunDoc, waited.view.runId))?.execution, "wait");
  } finally {
    await runtime.close();
  }
});

it("a request without execution still waits for the answer", async () => {
  const runtime = await open(undefined, { text: "hello" });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered");
    assert.strictEqual(result.text, "hello");
  } finally {
    await runtime.close();
  }
});

it("a detached launch refuses an unknown definition before claiming", async () => {
  const runtime = await open(undefined, { text: "ok" });
  try {
    await rejects(
      runIn(
        runtime,
        launch({ kind: "single", agent: "nope", task: "x", execution: "detached" }, deps(runtime)),
      ),
      (error: unknown) => error instanceof Error && EffectString.includes(error.message, "nope"),
    );
    assert.deepStrictEqual((await runtime.snapshot(RunIndexDoc))?.runIds ?? [], []);
  } finally {
    await runtime.close();
  }
});

const childAgentOf = async (runtime: TestSession, childId: number) =>
  runtime.harness.snapshot(AgentDoc, childId as never, BACKGROUND_CONTEXT);

it("a request budget reaches the conversation and the document", async () => {
  const runtime = await open(undefined, { text: "ok" });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look", maxTurns: 60 }, deps(runtime)),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.maxTurns, 60);
    assert.ok(doc?.childConversationId !== null && doc?.childConversationId !== undefined);
    const agent = await childAgentOf(runtime, doc.childConversationId);
    assert.strictEqual(agent?.maxTurns, 60);
  } finally {
    await runtime.close();
  }
});

it("a definition budget applies and a request budget overrides it", async () => {
  const runtime = await open(undefined, { text: "ok" });
  const budgeted = createCatalogue([defineAgent({ ...scoutDefinition, maxTurns: 100 })]);
  try {
    const fromDefinition = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look" },
        { runtime, catalogue: budgeted, host, waitMs: 5_000 },
      ),
    );
    assert.strictEqual((await runtime.snapshot(RunDoc, fromDefinition.view.runId))?.maxTurns, 100);

    const fromRequest = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 60 },
        { runtime, catalogue: budgeted, host, waitMs: 5_000 },
      ),
    );
    assert.strictEqual((await runtime.snapshot(RunDoc, fromRequest.view.runId))?.maxTurns, 60);

    const fromDefault = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "another" }, deps(runtime)),
    );
    assert.strictEqual((await runtime.snapshot(RunDoc, fromDefault.view.runId))?.maxTurns, 120);
  } finally {
    await runtime.close();
  }
});

it("a turn-limit launch names the budget and points at resume", async () => {
  const runtime = await open(undefined, {
    text: "done",
    toolCall: { name: "read", arguments: { path: "x" } },
  });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look", maxTurns: 1 }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "failed");
    assert.strictEqual(
      result.text,
      `Run ${result.view.runId} failed: turn_limit · turns 1. Resume it with ` +
        `delegate_control and a larger maxTurns, or split the task.`,
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("an inline definition cannot carry a policy key", () => {
  // The decode refuses an excess key by name; the default would strip it and the
  // definition would silently lose a field its owner never granted it (D39).
  const decoded = decodeLaunchRequest({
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
  });

  assert.ok(Result.isFailure(decoded));
  assert.match(decoded.failure.message, /policy/);
});
