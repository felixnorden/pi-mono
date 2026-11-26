import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, it } from "@effect/vitest";
import { rejects, throws } from "../../../test-support/assertions.ts";
import { Effect } from "effect";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../definitions.ts";
import { launch, type HostDefaults } from "./launch.ts";
import { CODING_EXTENSION } from "../names.ts";
import {
  control,
  decodeStoredInput,
  InvalidControlRequest,
  RunNotResumable,
  RunNotRunning,
} from "./control.ts";
import { FanoutInputSchema } from "./fanout.ts";
import { RunDoc, RunInputSchema } from "../run-records.ts";
import { ReviewDoc } from "./review.ts";
import { viewRun, type RunStatus } from "../view.ts";
import type { LogFields, LogLevel, LogSink } from "../../runtime/log.ts";
import { countingRuntime } from "../../../test-support/counting-runtime.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import {
  openSessionRuntime,
  type SessionIdentity,
  type SessionRuntime,
} from "../../runtime/session.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-control-"));
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const deferred = (): { readonly promise: Promise<void>; readonly release: () => void } => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const waitForStatus = async (
  runtime: SessionRuntime,
  runId: string,
  status: RunStatus,
  timeoutMs = 10_000,
): Promise<void> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const view = await viewRun(runId, runtime);
    if (view.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const last = await viewRun(runId, runtime);
  throw new Error(`run ${runId} did not reach ${status}: ${JSON.stringify(last)}`);
};

const deps = (runtime: SessionRuntime) => ({ runtime, catalogue: createCatalogue(), host });

it("steering a running child delivers the message", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    assert.strictEqual(result.view.status, "running");
    await control(
      { action: "steer", run: result.view.runId, message: "use pnpm" },
      {
        runtime,
        wait: { policy: "settle", waitMs: 10_000 },
      },
    );
    hold.release();
    await waitForStatus(runtime, result.view.runId, "answered");

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const contents = context.messages.map((message) =>
      message.role === "user"
        ? typeof message.content === "string"
          ? message.content
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
        : "",
    );
    assert.ok(
      contents.some((text) => text.includes("use pnpm")),
      contents.join("\n"),
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("a steer without a message is refused and the session still reads", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 10_000 },
    );
    await rejects(
      control({ action: "steer", run: result.view.runId } as never, {
        runtime,
        wait: { policy: "settle", waitMs: 1_000 },
      }),
      (error: unknown) =>
        error instanceof InvalidControlRequest &&
        error.message.includes("steer") &&
        error.message.includes("message"),
    );
    const view = await viewRun(result.view.runId, runtime);
    assert.strictEqual(view.status, "answered");
    assert.strictEqual(view.answer, "done");
  } finally {
    await runtime.close();
  }
});

it("stopping ends the run as stopped and keeps its record", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    const stopped = await control(
      { action: "stop", run: result.view.runId },
      {
        runtime,
        wait: { policy: "settle", waitMs: 10_000 },
      },
    );
    assert.strictEqual(stopped.view!.status, "stopped");
    assert.ok((await runtime.snapshot(RunDoc, result.view.runId)) !== undefined);
    await rejects(
      control(
        { action: "steer", run: result.view.runId, message: "go on" },
        {
          runtime,
          wait: { policy: "settle", waitMs: 1_000 },
        },
      ),
      (error: unknown) => error instanceof Error && error.message.includes("stopped"),
    );
  } finally {
    await runtime.close();
  }
});

it("a stopped run is not restarted by reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  const result = await launch(
    { kind: "single", agent: "scout", task: "look around" },
    { ...deps(first), waitMs: 50 },
  );
  await control(
    { action: "stop", run: result.view.runId },
    { runtime: first, wait: { policy: "settle", waitMs: 10_000 } },
  );
  await first.close();

  const second = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const view = await viewRun(result.view.runId, second);
    assert.strictEqual(view.status, "stopped");
    const doc = await second.snapshot(RunDoc, result.view.runId);
    const task = await second.harness.getTask(doc!.taskId as never, BACKGROUND_CONTEXT);
    assert.strictEqual(task?.state.status, "terminal");
  } finally {
    await second.close();
  }
});

it("resume restarts a stopped fanout and signals every child", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await launch(
      {
        kind: "fanout",
        lane: "review",
        agents: [
          { agent: "scout", task: "first" },
          { agent: "scout", task: "second" },
        ],
      },
      { ...deps(runtime), waitMs: 50 },
    );
    assert.strictEqual(result.view.children.length, 2);
    await control(
      { action: "stop", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    hold.release();

    const resumed = await control(
      { action: "resume", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 20_000 } },
    );
    assert.strictEqual(resumed.view!.status, "answered");
    assert.strictEqual(resumed.view!.children.length, 2);
    assert.deepStrictEqual(
      resumed.view!.children.map((child) => child.status),
      ["answered", "answered"],
    );
  } finally {
    await runtime.close();
  }
}, 30_000);

it("resume keeps answered fanout children and restarts the rest", async () => {
  const hold = deferred();
  const source = stubHostSource({
    texts: ["one", "two", "three", "again"],
    hold: () => hold.promise,
    holdAt: [3],
  });
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
  });
  try {
    const result = await launch(
      {
        kind: "fanout",
        lane: "review",
        agents: [
          { agent: "scout", task: "first" },
          { agent: "scout", task: "second" },
          { agent: "scout", task: "third" },
        ],
      },
      { ...deps(runtime), waitMs: 100 },
    );
    for (let i = 0; i < 400; i += 1) {
      const view = await viewRun(result.view.runId, runtime);
      if (view.children.filter((child) => child.status === "answered").length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await control(
      { action: "stop", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    hold.release();

    const callsBefore = source.calls.length;
    const resumed = await control(
      { action: "resume", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 20_000 } },
    );
    assert.strictEqual(source.calls.length, callsBefore + 1);
    assert.deepStrictEqual(
      resumed.view!.children.map((child) => child.status),
      ["answered", "answered", "answered"],
    );
    assert.deepStrictEqual(
      resumed.view!.children.map((child) => child.answer),
      ["one", "two", "again"],
    );
  } finally {
    hold.release();
    await runtime.close();
  }
}, 30_000);

it("resume restarts a stopped review and rebuilds its dispositions", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(
      stubHostSource({ text: '{"disposition":"accepted"}', hold: () => hold.promise }),
    ),
  });
  try {
    const result = await launch(
      {
        kind: "review",
        reviewers: [{ agent: "reviewer" }, { agent: "reviewer" }],
        task: "review the diff",
      },
      { ...deps(runtime), waitMs: 50 },
    );
    await control(
      { action: "stop", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    hold.release();

    const resumed = await control(
      { action: "resume", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 20_000 } },
    );
    assert.strictEqual(resumed.view!.status, "answered");
    assert.strictEqual(resumed.view!.answer, "accepted");
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.deepStrictEqual(
      record?.reviewers.map((reviewer) => reviewer.disposition),
      ["accepted", "accepted"],
    );
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a stored resume input that no longer matches its shape is refused", () => {
  const bad: unknown[] = [
    undefined,
    null,
    { runId: "r" },
    { runId: "r", lane: "l", children: [] },
    { runId: "r", definition: { name: 1 } },
  ];
  for (const input of bad) {
    const refused = (error: unknown): boolean => error instanceof RunNotResumable;
    throws(() => decodeStoredInput(RunInputSchema, input, "r"), refused);
    throws(() => decodeStoredInput(FanoutInputSchema, input, "r"), refused);
  }
});

it("an interrupted run resumes by itself after reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  const result = await launch(
    { kind: "single", agent: "scout", task: "look around" },
    { ...deps(first), waitMs: 50 },
  );
  const firstDoc = await first.snapshot(RunDoc, result.view.runId);
  await first.close();

  const second = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(stubHostSource({ text: "continued" })),
  });
  try {
    await waitForStatus(second, result.view.runId, "answered");
    const view = await viewRun(result.view.runId, second);
    assert.strictEqual(view.answer, "continued");
    const doc = await second.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.childConversationId, firstDoc?.childConversationId);
  } finally {
    await second.close();
  }
});

it("resume continues a run stopped in this session", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId;
    await control(
      { action: "stop", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    hold.release();
    const resumed = await control(
      { action: "resume", run: result.view.runId },
      {
        runtime,
        wait: { policy: "settle", waitMs: 10_000 },
      },
    );
    assert.strictEqual(resumed.view!.status, "answered");
    const after = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(after?.childConversationId, childId);
  } finally {
    await runtime.close();
  }
}, 20_000);

it("resume refuses a live run without waiting", async () => {
  const hold = deferred();
  const entries: { code: string }[] = [];
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
    log: { write: (_level, code) => entries.push({ code }) },
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    assert.strictEqual(result.view.status, "running");
    entries.length = 0;
    await rejects(
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
      (error: unknown) => error instanceof RunNotResumable && error.message.includes("running"),
    );
    assert.deepStrictEqual(
      entries.filter((entry) => entry.code.startsWith("wait.")),
      [],
    );
    const view = await viewRun(result.view.runId, runtime);
    assert.strictEqual(view.status, "running");
  } finally {
    hold.release();
    await runtime.close();
  }
}, 20_000);

it("resume refuses a finished run naming its status", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 10_000 },
    );
    await rejects(
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 1_000 } },
      ),
      (error: unknown) => error instanceof Error && error.message.includes("answered"),
    );
  } finally {
    await runtime.close();
  }
});

it("steering one fanout child uses its child run id", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await launch(
      {
        kind: "fanout",
        lane: "review",
        agents: [
          { agent: "scout", task: "first" },
          { agent: "scout", task: "second" },
        ],
      },
      { ...deps(runtime), waitMs: 50 },
    );
    const childRunId = result.view.children[0]?.runId;
    assert.ok(childRunId !== undefined);
    assert.notStrictEqual(childRunId, result.view.runId);

    await control(
      { action: "steer", run: childRunId, message: "use pnpm" },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    hold.release();
    await waitForStatus(runtime, result.view.runId, "answered");

    const childDoc = await runtime.snapshot(RunDoc, childRunId);
    const conversation = await runtime.harness.conversation(
      childDoc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    assert.ok(
      context.messages.some(
        (message) =>
          message.role === "user" &&
          (typeof message.content === "string"
            ? message.content
            : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
          ).includes("use pnpm"),
      ),
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("steering a run with a missing toolkit name names the alternatives", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 10_000 },
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, doc!.childConversationId as never);
      agent.extensions = ["gone-extension"];
    }, BACKGROUND_CONTEXT);
    await rejects(
      control(
        { action: "steer", run: result.view.runId, message: "go on" },
        { runtime, wait: { policy: "settle", waitMs: 1_000 } },
      ),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("gone-extension") &&
        error.message.includes("coding-tools"),
    );
  } finally {
    await runtime.close();
  }
});

it("a refused resume records the names that no longer resolve", async () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hang: true })),
    log: sink,
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    await control(
      { action: "stop", run: result.view.runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, doc!.childConversationId as never);
      agent.tools = ["gone-tool"];
    }, BACKGROUND_CONTEXT);

    const refuse = () =>
      rejects(
        control(
          { action: "resume", run: result.view.runId },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
        (error: unknown) => error instanceof RunNotResumable && error.message.includes("gone-tool"),
      );
    await refuse();
    await refuse();

    const stored = await runtime.snapshot(RunDoc, result.view.runId);
    assert.deepStrictEqual(stored?.diagnostics, ["gone-tool"]);

    const warnings = entries.filter((entry) => entry.code === "control.missing_names");
    assert.strictEqual(warnings.length, 2);
    assert.strictEqual(warnings[0]?.level, "warn");
    assert.strictEqual(warnings[0]?.fields.runId, result.view.runId);
  } finally {
    await runtime.close();
  }
});

it("control missing check reads no child runs", async () => {
  const hold = deferred();
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await launch(
      {
        kind: "fanout",
        lane: "review",
        agents: [
          { agent: "scout", task: "first" },
          { agent: "scout", task: "second" },
        ],
      },
      { ...deps(runtime), waitMs: 50 },
    );
    const first = result.view.children[0]?.runId;
    const second = result.view.children[1]?.runId;
    assert.ok(first !== undefined && second !== undefined);

    const counted = countingRuntime(runtime);
    await control(
      { action: "steer", run: first, message: "focus" },
      { runtime: counted.runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    assert.strictEqual(counted.count("delegates.run", second), 0);

    hold.release();
    await waitForStatus(runtime, first, "answered");
    const doc = await runtime.snapshot(RunDoc, first);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    assert.ok(
      context.messages.some(
        (message) =>
          message.role === "user" &&
          (typeof message.content === "string"
            ? message.content
            : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
          ).includes("focus"),
      ),
    );
  } finally {
    hold.release();
    await runtime.close();
  }
}, 20_000);

it("a control wait timeout is logged and a settled wait is not", async () => {
  const hold = deferred();
  const entries: { code: string; fields: LogFields }[] = [];
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
    log: { write: (_level, code, fields = {}) => entries.push({ code, fields }) },
  });
  try {
    const result = await launch(
      { kind: "single", agent: "scout", task: "look around" },
      { ...deps(runtime), waitMs: 50 },
    );
    const runId = result.view.runId;
    entries.length = 0;

    await control(
      { action: "stop", run: runId },
      { runtime, wait: { policy: "settle", waitMs: 10_000 } },
    );
    assert.deepStrictEqual(
      entries.filter((entry) => entry.code.startsWith("wait.")),
      [],
    );

    const resumed = await control(
      { action: "resume", run: runId },
      { runtime, wait: { policy: "settle", waitMs: 1 } },
    );
    assert.strictEqual(resumed.view!.status, "running");
    assert.deepStrictEqual(
      entries
        .filter((entry) => entry.code.startsWith("wait."))
        .map((entry) => [entry.code, entry.fields.runId]),
      [["wait.timeout", runId]],
    );
  } finally {
    hold.release();
    await runtime.close();
  }
}, 20_000);

it("a steer refuses a run whose declared skill was deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "delegates-control-skills-"));
  await mkdir(join(root, "alpha"), { recursive: true });
  await writeFile(
    join(root, "alpha", "SKILL.md"),
    "---\nname: alpha\ndescription: The alpha skill\n---\n\nALPHA_BODY\n",
  );
  const identity = await identityFor("s-1");
  const runtime = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
    skills: { cwd: identity.cwd, agentDir: identity.agentDir, skillPaths: [root] },
  });
  try {
    const definition = defineAgent({
      name: "tester",
      role: "Test agent",
      prompt: { role: "You test." },
      tools: ["read"],
      extensions: [CODING_EXTENSION],
      approval: { gates: [] },
      skills: ["alpha"],
    });
    const result = await launch(
      { kind: "single", agent: "tester", task: "look" },
      { ...deps(runtime), catalogue: createCatalogue([definition]), waitMs: 10_000 },
    );
    await rm(join(root, "alpha", "SKILL.md"));
    await Effect.runPromise(runtime.skills.reload);

    await rejects(
      control(
        { action: "steer", run: result.view.runId, message: "again" },
        { runtime, wait: { policy: "settle", waitMs: 1_000 } },
      ),
      (error: unknown) => error instanceof RunNotRunning && error.message.includes("alpha"),
    );
  } finally {
    await runtime.close();
  }
});
