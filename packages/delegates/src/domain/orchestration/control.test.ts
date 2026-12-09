/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { Array as EffectArray, DateTime, Effect, Schema, String as EffectString } from "effect";
import {
  join,
  makeDir,
  makeTempDir,
  removePath,
  writeText,
} from "../../../test-support/platform.ts";
import { rejects, throws } from "../../../test-support/assertions.ts";
import { stubHostSource, type StubHostOptions } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../definitions.ts";
import { launch, type HostDefaults } from "./launch.ts";
import { CODING_EXTENSION, QUESTIONS_EXTENSION } from "../names.ts";
import {
  answerText,
  control,
  decodeControl,
  decodeStoredInput,
  InvalidControlRequest,
  RunNotResumable,
  RunNotRunning,
} from "./control.ts";
import { FanoutInputSchema } from "./fanout.ts";
import {
  answerRequest,
  InvalidRequestAnswer,
  normalizeAnswer,
  RequestAlreadyAnswered,
  RequestAlreadyDecided,
  RequestDoc,
  RequestIndexDoc,
  RequestNotFound,
  type RequestRecord,
} from "./requests.ts";
import { RunDoc, RunInputSchema } from "../run-records.ts";
import { ReviewDoc } from "./review.ts";
import { laneViews, viewRun, type RunStatus } from "../view.ts";
import { renderStatusText } from "../../extension/tools.ts";
import type { LogFields, LogLevel, LogSink } from "../../runtime/log.ts";
import { countingRuntime } from "../../../test-support/counting-runtime.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { type SessionIdentity, type SessionRuntime } from "../../runtime/session.ts";
import { openTestSession, runIn, type TestSession } from "../../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-control-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const deferred = (): { readonly promise: Promise<void>; readonly release: () => void } => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

/** The wall clock in epoch millis: these waits need a real deadline. */
const nowMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());

const waitForStatus = async (
  runtime: TestSession,
  runId: string,
  status: RunStatus,
  timeoutMs = 10_000,
): Promise<void> => {
  const started = nowMillis();
  while (nowMillis() - started < timeoutMs) {
    const view = await runIn(runtime, viewRun(runId, runtime));
    if (view.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const last = await runIn(runtime, viewRun(runId, runtime));
  throw new Error(`run ${runId} did not reach ${status}: ${jsonText(last)}`);
};

const deps = (runtime: SessionRuntime) => ({ runtime, catalogue: createCatalogue(), host });

it("steering a running child delivers the message", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    assert.strictEqual(result.view.status, "running");
    await runIn(
      runtime,
      control(
        { action: "steer", run: result.view.runId, message: "use pnpm" },
        {
          runtime,
          wait: { policy: "settle", waitMs: 10_000 },
        },
      ),
    );
    hold.release();
    await waitForStatus(runtime, result.view.runId, "answered");

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const contents = EffectArray.map(context.messages, (message) =>
      message.role === "user"
        ? typeof message.content === "string"
          ? message.content
          : EffectArray.join(
              EffectArray.map(message.content, (part) => (part.type === "text" ? part.text : "")),
              "",
            )
        : "",
    );
    assert.ok(
      EffectArray.some(contents, (text) => EffectString.includes(text, "use pnpm")),
      EffectArray.join(contents, "\n"),
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("a steer without a message is refused and the session still reads", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    await rejects(
      runIn(
        runtime,
        control({ action: "steer", run: result.view.runId } as never, {
          runtime,
          wait: { policy: "settle", waitMs: 1_000 },
        }),
      ),
      (error: unknown) =>
        Schema.is(InvalidControlRequest)(error) &&
        EffectString.includes(error.message, "steer") &&
        EffectString.includes(error.message, "message"),
    );
    const view = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.strictEqual(view.status, "answered");
    assert.strictEqual(view.answer, "done");
  } finally {
    await runtime.close();
  }
});

it("stopping ends the run as stopped and keeps its record", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const stopped = await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        {
          runtime,
          wait: { policy: "settle", waitMs: 10_000 },
        },
      ),
    );
    assert.strictEqual(stopped.view!.status, "stopped");
    assert.ok((await runtime.snapshot(RunDoc, result.view.runId)) !== undefined);
    // The stop result carried the outcome, so the settlement needs no notice.
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.settledTaskId, doc?.taskId);
    await rejects(
      runIn(
        runtime,
        control(
          { action: "steer", run: result.view.runId, message: "go on" },
          {
            runtime,
            wait: { policy: "settle", waitMs: 1_000 },
          },
        ),
      ),
      (error: unknown) => error instanceof Error && EffectString.includes(error.message, "stopped"),
    );
  } finally {
    await runtime.close();
  }
});

it("a stopped run is not restarted by reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  const result = await runIn(
    first,
    launch({ kind: "single", agent: "scout", task: "look around" }, { ...deps(first), waitMs: 50 }),
  );
  await runIn(
    first,
    control(
      { action: "stop", run: result.view.runId },
      { runtime: first, wait: { policy: "settle", waitMs: 10_000 } },
    ),
  );
  await first.close();

  const second = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const view = await runIn(second, viewRun(result.view.runId, second));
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          agents: [
            { agent: "scout", task: "first" },
            { agent: "scout", task: "second" },
          ],
        },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    assert.strictEqual(result.view.children.length, 2);
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();

    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(resumed.view!.status, "answered");
    assert.strictEqual(resumed.view!.children.length, 2);
    assert.deepStrictEqual(
      EffectArray.map(resumed.view!.children, (child) => child.status),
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(source),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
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
      ),
    );
    for (let i = 0; i < 400; i += 1) {
      const view = await runIn(runtime, viewRun(result.view.runId, runtime));
      if (EffectArray.filter(view.children, (child) => child.status === "answered").length >= 2)
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();

    const callsBefore = source.calls.length;
    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(source.calls.length, callsBefore + 1);
    assert.deepStrictEqual(
      EffectArray.map(resumed.view!.children, (child) => child.status),
      ["answered", "answered", "answered"],
    );
    assert.deepStrictEqual(
      EffectArray.map(resumed.view!.children, (child) => child.answer),
      ["one", "two", "again"],
    );
  } finally {
    hold.release();
    await runtime.close();
  }
}, 30_000);

it("resume restarts a stopped review and rebuilds its dispositions", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(
      stubHostSource({ text: '{"disposition":"accepted"}', hold: () => hold.promise }),
    ),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "review",
          reviewers: [{ agent: "reviewer" }, { agent: "reviewer" }],
          task: "review the diff",
        },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();

    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(resumed.view!.status, "answered");
    assert.strictEqual(resumed.view!.answer, "accepted");
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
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
    const refused = (error: unknown): boolean => Schema.is(RunNotResumable)(error);
    throws(() => decodeStoredInput(RunInputSchema, input, "r"), refused);
    throws(() => decodeStoredInput(FanoutInputSchema, input, "r"), refused);
  }
});

it("an interrupted run resumes by itself after reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource({ hang: true })),
  });
  const result = await runIn(
    first,
    launch({ kind: "single", agent: "scout", task: "look around" }, { ...deps(first), waitMs: 50 }),
  );
  const firstDoc = await first.snapshot(RunDoc, result.view.runId);
  await first.close();

  const second = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource({ text: "continued" })),
  });
  try {
    await waitForStatus(second, result.view.runId, "answered");
    const view = await runIn(second, viewRun(result.view.runId, second));
    assert.strictEqual(view.answer, "continued");
    const doc = await second.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.childConversationId, firstDoc?.childConversationId);
  } finally {
    await second.close();
  }
});

it("resume continues a run stopped in this session", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId;
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();
    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        {
          runtime,
          wait: { policy: "settle", waitMs: 10_000 },
        },
      ),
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
    log: { write: (_level, code) => entries.push({ code }) },
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    assert.strictEqual(result.view.status, "running");
    entries.length = 0;
    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: result.view.runId },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotResumable)(error) && EffectString.includes(error.message, "running"),
    );
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => EffectString.startsWith(entry.code, "wait.")),
      [],
    );
    const view = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.strictEqual(view.status, "running");
  } finally {
    hold.release();
    await runtime.close();
  }
}, 20_000);

it("resume refuses a finished run naming its status", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: result.view.runId },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) =>
        error instanceof Error && EffectString.includes(error.message, "answered"),
    );
  } finally {
    await runtime.close();
  }
});

it("steering one fanout child uses its child run id", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          agents: [
            { agent: "scout", task: "first" },
            { agent: "scout", task: "second" },
          ],
        },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const childRunId = result.view.children[0]?.runId;
    assert.ok(childRunId !== undefined);
    assert.notStrictEqual(childRunId, result.view.runId);

    await runIn(
      runtime,
      control(
        { action: "steer", run: childRunId, message: "use pnpm" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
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
      EffectArray.some(
        context.messages,
        (message) =>
          message.role === "user" &&
          EffectString.includes(
            typeof message.content === "string"
              ? message.content
              : EffectArray.join(
                  EffectArray.map(message.content, (part) =>
                    part.type === "text" ? part.text : "",
                  ),
                  "",
                ),
            "use pnpm",
          ),
      ),
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("steering a run with a missing toolkit name names the alternatives", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, doc!.childConversationId as never);
      agent.extensions = ["gone-extension"];
    }, BACKGROUND_CONTEXT);
    await rejects(
      runIn(
        runtime,
        control(
          { action: "steer", run: result.view.runId, message: "go on" },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) =>
        error instanceof Error &&
        EffectString.includes(error.message, "gone-extension") &&
        EffectString.includes(error.message, "coding-tools"),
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hang: true })),
    log: sink,
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    await runtime.harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, doc!.childConversationId as never);
      agent.tools = ["gone-tool"];
    }, BACKGROUND_CONTEXT);

    const refuse = () =>
      rejects(
        runIn(
          runtime,
          control(
            { action: "resume", run: result.view.runId },
            { runtime, wait: { policy: "settle", waitMs: 1_000 } },
          ),
        ),
        (error: unknown) =>
          Schema.is(RunNotResumable)(error) && EffectString.includes(error.message, "gone-tool"),
      );
    await refuse();
    await refuse();

    const stored = await runtime.snapshot(RunDoc, result.view.runId);
    assert.deepStrictEqual(stored?.diagnostics, ["gone-tool"]);

    const warnings = EffectArray.filter(entries, (entry) => entry.code === "control.missing_names");
    assert.strictEqual(warnings.length, 2);
    assert.strictEqual(warnings[0]?.level, "warn");
    assert.strictEqual(warnings[0]?.fields.runId, result.view.runId);
  } finally {
    await runtime.close();
  }
});

it("control missing check reads no child runs", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          agents: [
            { agent: "scout", task: "first" },
            { agent: "scout", task: "second" },
          ],
        },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const first = result.view.children[0]?.runId;
    const second = result.view.children[1]?.runId;
    assert.ok(first !== undefined && second !== undefined);

    const counted = countingRuntime(runtime);
    // The recording sits on the harness value this crossing builds its service from, so the
    // read count is the action's own.
    await runIn(
      runtime,
      control(
        { action: "steer", run: first, message: "focus" },
        { runtime: counted.runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ).pipe(
        Effect.provideService(
          DurableHarness,
          DurableHarness.make(counted.runtime.harness, counted.runtime.bridge),
        ),
      ),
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
      EffectArray.some(
        context.messages,
        (message) =>
          message.role === "user" &&
          EffectString.includes(
            typeof message.content === "string"
              ? message.content
              : EffectArray.join(
                  EffectArray.map(message.content, (part) =>
                    part.type === "text" ? part.text : "",
                  ),
                  "",
                ),
            "focus",
          ),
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
    log: { write: (_level, code, fields = {}) => entries.push({ code, fields }) },
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const runId = result.view.runId;
    entries.length = 0;

    await runIn(
      runtime,
      control(
        { action: "stop", run: runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => EffectString.startsWith(entry.code, "wait.")),
      [],
    );

    const resumed = await runIn(
      runtime,
      control({ action: "resume", run: runId }, { runtime, wait: { policy: "settle", waitMs: 1 } }),
    );
    assert.strictEqual(resumed.view!.status, "running");
    assert.deepStrictEqual(
      EffectArray.map(
        EffectArray.filter(entries, (entry) => EffectString.startsWith(entry.code, "wait.")),
        (entry) => [entry.code, entry.fields.runId],
      ),
      [["wait.timeout", runId]],
    );
  } finally {
    hold.release();
    await runtime.close();
  }
}, 20_000);

it("a steer refuses a run whose declared skill was deleted", async () => {
  const root = await makeTempDir("delegates-control-skills-");
  await makeDir(join(root, "alpha"));
  await writeText(
    join(root, "alpha", "SKILL.md"),
    "---\nname: alpha\ndescription: The alpha skill\n---\n\nALPHA_BODY\n",
  );
  const identity = await identityFor("s-1");
  const runtime = await openTestSession({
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
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        { ...deps(runtime), catalogue: createCatalogue([definition]), waitMs: 10_000 },
      ),
    );
    await removePath(join(root, "alpha", "SKILL.md"));
    await Effect.runPromise(runtime.skills.reload);

    await rejects(
      runIn(
        runtime,
        control(
          { action: "steer", run: result.view.runId, message: "again" },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotRunning)(error) && EffectString.includes(error.message, "alpha"),
    );
  } finally {
    await runtime.close();
  }
});

const asker = defineAgent({
  name: "asker",
  role: "Asks the user",
  prompt: { role: "Ask the user when the answer changes the next step." },
  tools: ["ask"],
  extensions: [QUESTIONS_EXTENSION],
  approval: { gates: [] },
});

const askCatalogue = createCatalogue([asker]);

const openAsker = async (
  source: StubHostOptions,
  now?: () => number,
  log?: LogSink,
): Promise<TestSession> =>
  openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource(source)),
    ...(now === undefined ? {} : { now }),
    ...(log === undefined ? {} : { log }),
    catalogue: askCatalogue,
  });

const askOnce = {
  respond: ({ messages }: { readonly messages: readonly { readonly role: string }[] }) =>
    EffectArray.some(messages, (message) => message.role === "toolResult")
      ? { text: "done" }
      : {
          toolCall: {
            name: "ask",
            arguments: {
              prompt: "Which environment?",
              options: [{ label: "staging" }, { label: "production" }],
            },
          },
        },
};

const askTwice = {
  respond: ({ messages }: { readonly messages: readonly { readonly role: string }[] }) => {
    const results = EffectArray.filter(messages, (message) => message.role === "toolResult").length;
    if (results === 0) {
      return {
        toolCall: {
          name: "ask",
          arguments: {
            prompt: "Which environment?",
            options: [{ label: "staging" }, { label: "production" }],
          },
        },
      };
    }
    if (results === 1) {
      return { toolCall: { name: "ask", arguments: { prompt: "Which region?" } } };
    }
    return { text: "done" };
  },
};

it("answer commits the answer and wakes the parked call", async () => {
  const runtime = await openAsker(askOnce);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    assert.strictEqual(launched.view.status, "waiting");
    const request = launched.view.requests[0];
    assert.ok(request !== undefined, jsonText(launched.view));

    const result = await runIn(
      runtime,
      control(
        { action: "answer", run: launched.view.runId, request, answer: "staging" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    assert.strictEqual(result.text, `answer ${launched.view.runId}: answered`);
    assert.strictEqual(result.view?.status, "answered");
    const record = await runtime.snapshot(RequestDoc, request as string);
    assert.strictEqual(record?.status, "answered");
    assert.strictEqual(record?.answer, "staging");
    assert.strictEqual(record?.answeredBy?.sessionId, runtime.sessionId);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("stop cancels the parked request and logs it once", async () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const log: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  const runtime = await openAsker(askOnce, undefined, log);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    assert.strictEqual(launched.view.status, "waiting");
    const request = launched.view.requests[0];
    assert.ok(request !== undefined, jsonText(launched.view));

    await runIn(
      runtime,
      control(
        { action: "stop", run: launched.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    const record = await runtime.snapshot(RequestDoc, request as string);
    assert.strictEqual(record?.status, "cancelled");
    assert.strictEqual(record?.reason, "stopped");
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => entry.code === "request.cancelled"),
      [
        {
          level: "info",
          code: "request.cancelled",
          fields: { runId: launched.view.runId, requestId: request },
        },
      ],
    );
  } finally {
    await runtime.close();
  }
}, 30_000);

it("the answer returns the child's next request", async () => {
  const runtime = await openAsker(askTwice);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const first = launched.view.requests[0];
    assert.ok(first !== undefined);

    const result = await runIn(
      runtime,
      control(
        { action: "answer", run: launched.view.runId, request: first, answer: "staging" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    const next = result.view?.requests[0];
    assert.ok(next !== undefined, jsonText(result.view));
    assert.notStrictEqual(next, first);
    assert.strictEqual(result.text, `answer ${launched.view.runId}: waits for request ${next}`);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("the answer addressed by a child run id returns at its next request", async () => {
  const runtime = await openAsker(askTwice);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "fanout", lane: "default", agents: [{ agent: "asker", task: "deploy it" }] },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const childRunId = launched.view.children[0]?.runId;
    const first = launched.view.requests[0];
    assert.ok(childRunId !== undefined, jsonText(launched.view));
    assert.ok(first !== undefined, jsonText(launched.view));

    const result = await runIn(
      runtime,
      control(
        { action: "answer", run: childRunId, request: first, answer: "staging" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    const next = result.view?.requests[0];
    assert.ok(next !== undefined, jsonText(result.view));
    assert.notStrictEqual(next, first);
    assert.strictEqual(result.text, `answer ${childRunId}: waits for request ${next}`);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("the answer text names the next request or falls back to the status", () => {
  assert.strictEqual(answerText("run:1", "answered", []), "answer run:1: answered");
  assert.strictEqual(
    answerText("run:1", "waiting", ["12:c1", "12:c2"]),
    "answer run:1: waits for request 12:c1, 12:c2",
  );
});

it("a second answer is refused", async () => {
  const runtime = await openAsker(askOnce);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0] as string;
    await runIn(
      runtime,
      answerRequest(
        { run: launched.view.runId, request, answer: "staging", sessionId: runtime.sessionId },
        runtime,
      ),
    );
    await rejects(
      runIn(
        runtime,
        answerRequest(
          { run: launched.view.runId, request, answer: "production", sessionId: runtime.sessionId },
          runtime,
        ),
      ),
      (error) => Schema.is(RequestAlreadyAnswered)(error),
    );
    const record = await runtime.snapshot(RequestDoc, request);
    assert.strictEqual(record?.answer, "staging");
  } finally {
    await runtime.close();
  }
}, 30_000);

it("decline cancels the request without waiting", async () => {
  const runtime = await openAsker(askOnce);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0] as string;

    const result = await runIn(
      runtime,
      control(
        { action: "decline", run: launched.view.runId, request },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    assert.strictEqual(result.view, undefined);
    assert.strictEqual(result.text, `decline ${launched.view.runId}: cancelled`);
    const record = await runtime.snapshot(RequestDoc, request);
    assert.strictEqual(record?.status, "cancelled");
    assert.strictEqual(record?.reason, "declined");

    // The child wakes with an error and finishes; the run reads denied, not answered.
    let view = await runIn(runtime, viewRun(launched.view.runId, runtime));
    for (let attempt = 0; attempt < 200 && view.status !== "denied"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      view = await runIn(runtime, viewRun(launched.view.runId, runtime));
    }
    assert.strictEqual(view.status, "denied");
    assert.strictEqual(view.answer, null);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(view.diagnostic?.includes(request), view.diagnostic ?? "");
    assert.deepStrictEqual(laneViews([view]), [
      { name: view.lane, running: 0, queued: 0, answered: 0 },
    ]);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("an unknown request is refused", async () => {
  const runtime = await openAsker(askOnce);
  try {
    await rejects(
      runIn(
        runtime,
        answerRequest(
          { run: "run:9", request: "99:x", answer: "a", sessionId: runtime.sessionId },
          runtime,
        ),
      ),
      (error) => Schema.is(RequestNotFound)(error),
    );
  } finally {
    await runtime.close();
  }
});

const seedRequest = async (
  runtime: SessionRuntime,
  input: {
    readonly key: string;
    readonly runId: string;
    readonly childRunId?: string;
    readonly status?: "pending" | "answered" | "cancelled";
    readonly deadline?: number;
    readonly reason?: string | null;
    readonly allowOther?: boolean;
  },
): Promise<void> => {
  const now = runtime.now();
  await runtime.run((context) =>
    runtime.harness.commit(async (tx) => {
      const record = await tx.doc(RequestDoc, input.key, { requestId: input.key });
      record.runId = input.runId;
      record.childRunId = input.childRunId ?? input.runId;
      record.conversationId = 12;
      record.prompt = "Which environment?";
      record.options = [
        { label: "staging", description: null, recommended: false },
        { label: "production", description: null, recommended: false },
      ];
      record.allowOther = input.allowOther ?? true;
      record.status = input.status ?? "pending";
      record.requestedAt = now;
      record.deadline = input.deadline ?? now + 60_000;
      record.reason = input.reason ?? null;
      const index = await tx.doc(RequestIndexDoc);
      index.rows.push({
        key: input.key,
        runId: input.runId,
        requestId: input.key,
        requestedAt: record.requestedAt,
        deadline: record.deadline,
        status: record.status,
      });
    }, context),
  );
};

it("a run id or a child run id is accepted", async () => {
  const runtime = await openAsker(askOnce);
  try {
    await seedRequest(runtime, {
      key: "12:child",
      runId: "run:1",
      childRunId: "run:1:child:2",
      allowOther: false,
    });
    const first = await runIn(
      runtime,
      answerRequest(
        { run: "run:1:child:2", request: "12:child", answer: "1", sessionId: runtime.sessionId },
        runtime,
      ),
    );
    assert.strictEqual(first.record.answer, "staging");

    await seedRequest(runtime, { key: "12:parent", runId: "run:1", childRunId: "run:1:child:2" });
    const second = await runIn(
      runtime,
      answerRequest(
        { run: "run:1", request: "12:parent", answer: "production", sessionId: runtime.sessionId },
        runtime,
      ),
    );
    assert.strictEqual(second.record.answer, "production");

    await rejects(
      runIn(
        runtime,
        answerRequest(
          { run: "run:9", request: "12:parent", answer: "staging", sessionId: runtime.sessionId },
          runtime,
        ),
      ),
      (error) => Schema.is(RequestNotFound)(error),
    );
  } finally {
    await runtime.close();
  }
});

it("a pending record past its deadline is refused and recorded expired", async () => {
  const runtime = await openAsker(askOnce, () => 1_000_000);
  try {
    await seedRequest(runtime, {
      key: "12:late",
      runId: "run:1",
      deadline: 999_000,
    });
    await rejects(
      runIn(
        runtime,
        answerRequest(
          { run: "run:1", request: "12:late", answer: "staging", sessionId: runtime.sessionId },
          runtime,
        ),
      ),
      (error) => Schema.is(RequestAlreadyDecided)(error),
    );
    const record = await runtime.snapshot(RequestDoc, "12:late");
    assert.strictEqual(record?.status, "expired");
    assert.strictEqual(record?.reason, "deadline");
  } finally {
    await runtime.close();
  }
});

it("a declined request refuses the answer", async () => {
  const runtime = await openAsker(askOnce);
  try {
    await seedRequest(runtime, {
      key: "12:declined",
      runId: "run:1",
      status: "cancelled",
      reason: "declined",
    });
    await rejects(
      runIn(
        runtime,
        answerRequest(
          {
            run: "run:1",
            request: "12:declined",
            answer: "staging",
            sessionId: runtime.sessionId,
          },
          runtime,
        ),
      ),
      (error) =>
        Schema.is(RequestAlreadyDecided)(error) &&
        EffectString.includes(error.message, "cancelled: declined"),
    );
  } finally {
    await runtime.close();
  }
});

it("an answer outside the options leaves the request pending", async () => {
  const strict = {
    respond: ({ messages }: { readonly messages: readonly { readonly role: string }[] }) =>
      EffectArray.some(messages, (message) => message.role === "toolResult")
        ? { text: "done" }
        : {
            toolCall: {
              name: "ask",
              arguments: {
                prompt: "Which environment?",
                options: [{ label: "staging" }, { label: "production" }],
                allowOther: false,
              },
            },
          },
  };
  const runtime = await openAsker(strict);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0];
    assert.ok(request !== undefined, jsonText(launched.view));

    await rejects(
      runIn(
        runtime,
        answerRequest(
          { run: launched.view.runId, request, answer: "qa", sessionId: runtime.sessionId },
          runtime,
        ),
      ),
      (error) =>
        Schema.is(InvalidRequestAnswer)(error) &&
        EffectString.includes(error.message, "staging, production"),
    );

    const record = await runtime.snapshot(RequestDoc, request);
    assert.strictEqual(record?.status, "pending");
  } finally {
    await runtime.close();
  }
}, 30_000);

it("the answer is normalized to the canonical label", () => {
  const record: RequestRecord = {
    runId: "run:1",
    childRunId: "run:1",
    requestId: "12:c1",
    conversationId: 12,
    prompt: "Which environment?",
    options: [
      { label: "staging", description: null, recommended: false },
      { label: "production", description: null, recommended: false },
    ],
    allowOther: false,
    status: "pending",
    taskIds: [],
    requestedAt: 0,
    deadline: 0,
    answer: null,
    answeredBy: null,
    reason: null,
  };
  assert.strictEqual(normalizeAnswer(record, "1. STAGING"), "staging");
  assert.strictEqual(normalizeAnswer(record, "staging "), "staging");
  assert.strictEqual(normalizeAnswer(record, "2"), "production");
  assert.strictEqual(normalizeAnswer(record, "Production"), "production");
  assert.strictEqual(normalizeAnswer({ ...record, allowOther: true }, "  qa east  "), "qa east");
  throws(
    () => normalizeAnswer(record, "qa"),
    (error) => {
      assert.ok(Schema.is(InvalidRequestAnswer)(error), String(error));
      assert.ok(EffectString.includes(error.message, "staging, production"), error.message);
      return true;
    },
  );
  throws(() => normalizeAnswer(record, "7"), /numbered 1-2/);
  throws(
    () => normalizeAnswer({ ...record, allowOther: true }, EffectString.repeat("x", 4_097)),
    /4096/,
  );
  throws(() => normalizeAnswer(record, "  "), /required/);
});

it("control decodes the new actions", () => {
  throws(() => decodeControl({ action: "answer", run: "r1" }), /request is required/);
  throws(
    () => decodeControl({ action: "answer", run: "r1", request: "12:c1" }),
    /answer is required/,
  );
  throws(() => decodeControl({ action: "decline", run: "r1" }), /request is required/);
});

it("stop cancels the run's pending requests", async () => {
  const runtime = await openAsker(askOnce);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0] as string;

    await runIn(
      runtime,
      control(
        { action: "stop", run: launched.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );

    const record = await runtime.snapshot(RequestDoc, request);
    assert.strictEqual(record?.status, "cancelled");
    assert.strictEqual(record?.reason, "stopped");
  } finally {
    await runtime.close();
  }
}, 30_000);

it("an expired request renders no waiting text", async () => {
  let now = 1_000;
  const runtime = await openAsker(askOnce, () => now);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0];
    assert.ok(request !== undefined, jsonText(launched.view));
    const record = await runtime.snapshot(RequestDoc, request);
    assert.ok(record !== undefined);
    now = record.deadline + 1;

    const run = await runIn(runtime, viewRun(launched.view.runId, runtime));
    const text = renderStatusText({ runs: [run], lanes: [], gates: [], requests: [], reviews: [] });

    assert.ok(!EffectString.includes(text, "waiting on request"), text);
    assert.ok(run.requests.length === 0, jsonText(run));
  } finally {
    await runtime.close();
  }
}, 30_000);

it("status names the waiting request", async () => {
  const runtime = await openAsker(askOnce);
  try {
    const launched = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "asker", task: "deploy it" },
        { runtime, catalogue: askCatalogue, host, waitMs: 5_000 },
      ),
    );
    const request = launched.view.requests[0] as string;
    const run = await runIn(runtime, viewRun(launched.view.runId, runtime));
    const text = renderStatusText({
      runs: [run],
      lanes: [],
      gates: [],
      requests: [],
      reviews: [],
    });

    assert.ok(EffectString.includes(text, `waiting on request ${request}`), text);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("control names the action's own missing field before run when both are absent", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
  });
  try {
    await rejects(
      runIn(runtime, control({ action: "answer" }, { runtime, wait: { policy: "commit" } })),
      (error: unknown) =>
        Schema.is(InvalidControlRequest)(error) &&
        error.message === 'Control action "answer" is invalid: request is required.',
    );
  } finally {
    await runtime.close();
  }
});

it("control names run last when the action is complete but the run is absent", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(stubHostSource({ text: "done" })),
  });
  try {
    await rejects(
      runIn(
        runtime,
        control({ action: "approve", gate: "deploy" }, { runtime, wait: { policy: "commit" } }),
      ),
      (error: unknown) =>
        Schema.is(InvalidControlRequest)(error) &&
        EffectString.endsWith(error.message, "run is required."),
    );
  } finally {
    await runtime.close();
  }
});

const childAgent = async (runtime: SessionRuntime, childId: number) =>
  runtime.harness.snapshot(AgentDoc, childId as never, BACKGROUND_CONTEXT);

it("resume refuses a budget that does not raise the recorded budget", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-budget"),
    models: new HostModelAdapter(
      stubHostSource({ toolCall: { name: "read", arguments: { path: "x" } }, text: "resumed" }),
    ),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 1 },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    assert.strictEqual(result.view.status, "failed");
    const before = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(before?.maxTurns, 1);

    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: result.view.runId, maxTurns: 1 },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotResumable)(error) &&
        error.message ===
          `Run ${result.view.runId} ran with maxTurns 1; resume needs a larger maxTurns.`,
    );

    // A refusal writes nothing: the same task still owns the run.
    const after = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(after?.taskId, before?.taskId);
    assert.strictEqual(after?.resolution, before?.resolution);
    assert.strictEqual(
      (await runIn(runtime, viewRun(result.view.runId, runtime))).status,
      "failed",
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("resume refuses a group that carries a budget", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-budget-group"),
    models: new HostModelAdapter(stubHostSource({ hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "fanout",
          lane: "review",
          agents: [
            { agent: "scout", task: "first" },
            { agent: "scout", task: "second" },
          ],
        },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();
    const before = await runtime.snapshot(RunDoc, result.view.runId);

    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: result.view.runId, maxTurns: 5 },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotResumable)(error) &&
        error.message ===
          `Run ${result.view.runId} is a group; resume with a larger maxTurns is not supported yet.`,
    );

    const after = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(after?.taskId, before?.taskId);
    assert.strictEqual(
      (await runIn(runtime, viewRun(result.view.runId, runtime))).status,
      "stopped",
    );
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a resume that cannot add rounds is refused naming the ceiling", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-ceiling"),
    models: new HostModelAdapter(stubHostSource({ text: "clamped", hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 400 },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();
    const before = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(before?.maxTurns, 400);
    const refusal =
      `Run ${result.view.runId} is at the ceiling (400); resume cannot add rounds. ` +
      `Split the task.`;

    // Above the ceiling and exactly at it: no larger value exists either way.
    for (const budget of [9000, 400]) {
      await rejects(
        runIn(
          runtime,
          control(
            { action: "resume", run: result.view.runId, maxTurns: budget },
            { runtime, wait: { policy: "settle", waitMs: 10_000 } },
          ),
        ),
        (error: unknown) => Schema.is(RunNotResumable)(error) && error.message === refusal,
      );
    }

    const after = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(after?.taskId, before?.taskId);
    assert.strictEqual(
      (await runIn(runtime, viewRun(result.view.runId, runtime))).status,
      "stopped",
    );
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a resume above the ceiling clamps when the run recorded less than the ceiling", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-clamp"),
    models: new HostModelAdapter(stubHostSource({ text: "clamped", hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 5 },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();

    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId, maxTurns: 9000 },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(resumed.view?.status, "answered");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.maxTurns, 400);
    assert.ok(doc?.childConversationId !== null && doc?.childConversationId !== undefined);
    assert.strictEqual((await childAgent(runtime, doc.childConversationId))?.maxTurns, 400);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a resume falls back to the stored input when the run document recorded no budget", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-legacy"),
    models: new HostModelAdapter(
      stubHostSource({ toolCall: { name: "read", arguments: { path: "x" } }, text: "resumed" }),
    ),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 1 },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    const runId = result.view.runId;
    const before = await runtime.snapshot(RunDoc, runId);
    assert.strictEqual(before?.maxTurns, 1);
    assert.ok(before !== undefined);
    // A migrated document records no budget; the stored input still holds one.
    await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, runId, {
          definition: before.definition,
          lane: before.lane,
        });
        doc.maxTurns = null;
      }, context),
    );

    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: runId, maxTurns: 1 },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotResumable)(error) &&
        error.message === `Run ${runId} ran with maxTurns 1; resume needs a larger maxTurns.`,
    );

    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: runId, maxTurns: 2 },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    assert.strictEqual(resumed.view?.status, "answered");
    assert.strictEqual((await runtime.snapshot(RunDoc, runId))?.maxTurns, 2);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a resume without a budget leaves the reused child's agent document unchanged", async () => {
  const hold = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-nobudget"),
    models: new HostModelAdapter(stubHostSource({ text: "answered", hold: () => hold.promise })),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look", maxTurns: 5 },
        { ...deps(runtime), waitMs: 50 },
      ),
    );
    const before = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = before?.childConversationId;
    assert.ok(childId !== null && childId !== undefined);
    const agentBefore = await childAgent(runtime, childId);
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    hold.release();

    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(resumed.view?.status, "answered");
    const after = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(after?.childConversationId, childId);
    assert.deepStrictEqual(await childAgent(runtime, childId), agentBefore);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a chained resume takes its baseline from the budget the previous resume wrote", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-chained"),
    models: new HostModelAdapter(
      stubHostSource({
        respond: ({ callNumber }) =>
          callNumber <= 6
            ? { toolCall: { name: "read", arguments: { path: `f${callNumber}` } } }
            : { text: "answered after eight" },
      }),
    ),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "walk", maxTurns: 1 },
        { ...deps(runtime), waitMs: 10_000 },
      ),
    );
    const runId = result.view.runId;
    const doc = await runtime.snapshot(RunDoc, runId);
    assert.strictEqual(result.view.status, "failed");
    assert.strictEqual(doc?.maxTurns, 1);
    const childId = doc?.childConversationId;
    assert.ok(childId !== null && childId !== undefined);

    const atFive = await runIn(
      runtime,
      control(
        { action: "resume", run: runId, maxTurns: 5 },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(atFive.view?.status, "failed");
    assert.strictEqual(atFive.view?.maxTurns, 5);
    assert.deepStrictEqual(atFive.view?.failure, { reason: "turn_limit", detail: "5 turns" });
    assert.strictEqual((await runtime.snapshot(RunDoc, runId))?.maxTurns, 5);

    // The baseline is the budget the first resume wrote, not the launch's 1.
    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: runId, maxTurns: 5 },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      (error: unknown) =>
        Schema.is(RunNotResumable)(error) &&
        error.message === `Run ${runId} ran with maxTurns 5; resume needs a larger maxTurns.`,
    );

    const atEight = await runIn(
      runtime,
      control(
        { action: "resume", run: runId, maxTurns: 8 },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    assert.strictEqual(atEight.view?.status, "answered");
    assert.strictEqual(atEight.view?.answer, "answered after eight");
    assert.strictEqual(atEight.view?.maxTurns, 8);
    assert.strictEqual((await runtime.snapshot(RunDoc, runId))?.childConversationId, childId);
  } finally {
    await runtime.close();
  }
}, 40_000);
