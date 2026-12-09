/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { Message } from "@earendil-works/pi-ai";
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { makeTempDir } from "../../../test-support/platform.ts";
import { rejects, throws } from "../../../test-support/assertions.ts";
import {
  Array as EffectArray,
  Effect,
  Layer,
  Option,
  Order,
  Ref,
  Schema,
  String as EffectString,
} from "effect";
import { stubHostSource, type StubModelSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent, decodeInlineDefinition } from "../definitions.ts";
import { RUN_TOOL_NAMES, CODING_EXTENSION } from "../names.ts";
import { RunDoc, RunIndexDoc } from "../run-records.ts";
import { GateDoc, GateIndexDoc } from "./gates.ts";
import { ToolkitDoc, ToolkitUnresolved, bindToolkit, type ToolkitResolver } from "../toolkit.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { SessionRuntimeTag, type SessionRuntime } from "../../runtime/session.ts";
import { openReadOnlyRuntime, type GraphOverlay } from "../../layers.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { HarnessFailure } from "../../runtime/bridge.ts";
import { CommitService } from "../../runtime/commit.ts";
import { viewRun, viewSession } from "../view.ts";
import { control, RunNotFound, RunNotRunning } from "./control.ts";
import {
  WorkflowNotEnabled,
  WorkflowOnly,
  WorkflowTooLarge,
  launch,
  type HostDefaults,
} from "./launch.ts";
import {
  runTools,
  settleOutcome,
  WorkflowService,
  WorkflowRefused,
  type WorkflowError,
} from "./workflow.ts";
import { openTestSession, runIn, type TestSession } from "../../../test-support/seams.ts";
import { failingCommitHarness } from "../../../test-support/counting-runtime.ts";
import type { HandleAccessor } from "../../runtime/handle.ts";

/**
 * The layers the session graph provides, with this test's runtime standing in: the
 * workflow service, and the two graph tags its layer reads.
 */
const graphTagsFor = (runtime: SessionRuntime) =>
  Layer.mergeAll(
    Layer.succeed(SessionRuntimeTag, runtime),
    Layer.succeed(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
    Layer.succeed(CommitService, CommitService.make(runtime.bridge)),
  );

const workflowLayerFor = (runtime: SessionRuntime) =>
  WorkflowService.layer.pipe(Layer.provide(graphTagsFor(runtime)));

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const composer = defineAgent({
  name: "composer",
  role: "Workflow composer",
  prompt: { role: "You compose workflows." },
  tools: ["read"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
  codemode: "runs",
});

const catalogue = createCatalogue([composer]);

const identityFor = async (sessionId: string) => {
  const sessionDir = await makeTempDir("delegates-workflow-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const open = async (options: {
  readonly source: StubModelSource;
  readonly storage?: Storage;
  readonly sessionId?: string;
  readonly catalogue?: typeof catalogue;
  readonly sandbox?: CodemodeSandboxBase;
  readonly store?: boolean;
  /** The graph overlay a case needs, such as a harness whose commit rejects. */
  readonly overlay?: GraphOverlay;
}): Promise<TestSession> =>
  openTestSession(
    {
      identity: await identityFor(options.sessionId ?? "s-1"),
      models: new HostModelAdapter(options.source),
      ...((options.store ?? false) ? {} : { storage: options.storage ?? new MemoryStorage() }),
      catalogue: options.catalogue ?? catalogue,
      host: () => host,
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    },
    options.overlay,
  );

const deps = (runtime: SessionRuntime, waitMs = 20_000) => ({
  runtime,
  catalogue,
  host,
  waitMs,
});

/** The stored extension selection, as names: `AgentState.extensions` is an array or an edit. */
const extensionsOf = (state: unknown): readonly string[] => {
  const value = (state as { readonly extensions?: unknown } | undefined)?.extensions;
  return EffectArray.isArray(value) ? (value as readonly string[]) : [];
};

/** The last user turn's text: the task a child was given. */
const userText = (messages: readonly Message[]): string => {
  const last = Option.getOrUndefined(
    EffectArray.findFirst([...messages].reverse(), (message) => message.role === "user"),
  );
  if (last === undefined) return "";
  const content = last.content as unknown;
  if (typeof content === "string") return content;
  if (!EffectArray.isArray(content)) return "";
  return EffectArray.join(
    EffectArray.map(
      content as readonly { readonly type?: string; readonly text?: string }[],
      (part) => (part.type === "text" ? (part.text ?? "") : ""),
    ),
    "",
  );
};

/** The text of the newest tool result, so a scripted model can echo what a script returned. */
const lastToolText = (messages: readonly Message[]): string => {
  const last = Option.getOrUndefined(
    EffectArray.findFirst([...messages].reverse(), (message) => message.role === "toolResult"),
  );
  const content = (last?.content ?? []) as readonly {
    readonly type?: string;
    readonly text?: string;
  }[];
  return EffectArray.join(
    EffectArray.map(content, (part) => (part.type === "text" ? (part.text ?? "") : "")),
    "",
  );
};

/**
 * One scripted workflow: the workflow conversation passes `script` to `codemode`
 * and echoes the script's value; every child answers from its task text.
 */
const scriptedSource = (script: string, answer: (task: string) => string): StubModelSource =>
  stubHostSource({
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim"))
        return { text: answer(userText(messages)) };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });

type WorkflowRun = {
  readonly runId: string;
  readonly taskId: number;
  readonly conversationId: number;
  readonly childRunIds: readonly string[];
};

const workflowRun = async (runtime: SessionRuntime): Promise<WorkflowRun> => {
  const index = await runtime.snapshot(RunIndexDoc);
  for (const runId of index?.runIds ?? []) {
    const doc = await runtime.snapshot(RunDoc, runId);
    if (doc?.mode === "workflow") {
      return {
        runId,
        taskId: doc.taskId as number,
        conversationId: doc.childConversationId as number,
        childRunIds: doc.childRunIds,
      };
    }
  }
  throw new Error("no workflow run");
};

const children = async (
  runtime: SessionRuntime,
  parent: WorkflowRun,
): Promise<
  readonly {
    readonly runId: string;
    readonly doc: Awaited<ReturnType<typeof runDoc>>;
  }[]
> => {
  const found = [];
  for (const runId of parent.childRunIds) {
    found.push({ runId, doc: await runDoc(runtime, runId) });
  }
  return found;
};

const runDoc = (runtime: SessionRuntime, runId: string) => runtime.snapshot(RunDoc, runId);

const countingSandbox = (order: string[] = []) => {
  const events: string[] = [];
  const inner = new CodemodeSandbox();
  const sandbox = Object.create(inner) as CodemodeSandboxBase & { events: string[] };
  Object.defineProperty(sandbox, "events", { value: events });
  sandbox.start = (code, runOptions) => {
    events.push("start");
    order.push("start");
    return inner.start(code, runOptions);
  };
  sandbox.close = async () => {
    events.push("close");
    order.push("close");
    await inner.close();
  };
  return sandbox;
};

it("a workflow launch runs the script and returns its result", async () => {
  const source = stubHostSource({
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim")) return { text: "child answer" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: "42" }
        : { toolCall: { name: "codemode", arguments: { code: "return 6 * 7" } } };
    },
  });
  const runtime = await open({ source });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: "return 6 * 7" }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered");
    assert.strictEqual(result.view.answer, "42");
    assert.strictEqual(result.view.mode, "workflow");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.mode, "workflow");
    assert.strictEqual((await runtime.snapshot(RunIndexDoc))?.runIds.length, 1);
    const agent = await runtime.harness.snapshot(
      AgentDoc,
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    assert.ok(extensionsOf(agent).includes("codemode"), jsonText(extensionsOf(agent)));
    assert.ok(extensionsOf(agent).includes("runs"), jsonText(extensionsOf(agent)));
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a definition without code mode refuses a workflow launch", async () => {
  const runtime = await open({
    source: stubHostSource({ text: "ok" }),
    catalogue: createCatalogue(),
  });
  try {
    await rejects(
      runIn(
        runtime,
        launch({ kind: "workflow", agent: "scout", script: "return 1" }, deps(runtime)),
      ),
      (error: unknown) =>
        Schema.is(WorkflowNotEnabled)(error) &&
        EffectString.includes(error.message, "scout") &&
        EffectString.includes(error.message, 'codemode: "runs"'),
    );
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("an inline definition cannot enable code mode", () => {
  throws(
    () =>
      decodeInlineDefinition({
        name: "inline",
        role: "Inline",
        prompt: { role: "You inline." },
        tools: [],
        codemode: "runs",
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "DefinitionFieldNotAllowed" &&
      (error as unknown as { field?: string }).field === "codemode",
  );
});

it("the model sees codemode and not the run tools", async () => {
  const runtime = await open({ source: workflowSource() });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: "return 6 * 7" }, deps(runtime)),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const conversation = await runtime.run((context) =>
      runtime.harness.conversation(doc!.childConversationId as never, context),
    );
    const agent = await runtime.run((context) => conversation!.agent(context));
    const offered = EffectArray.map(agent.tools, (tool) => tool.name);
    assert.ok(offered.includes("codemode"), jsonText(offered));
    for (const name of RUN_TOOL_NAMES) {
      assert.ok(!offered.includes(name), `${name} in ${jsonText(offered)}`);
    }
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a codemode definition refuses a single launch", async () => {
  const runtime = await open({ source: stubHostSource({ text: "ok" }) });
  try {
    await rejects(
      runIn(runtime, launch({ kind: "single", agent: "composer", task: "hello" }, deps(runtime))),
      (error: unknown) =>
        Schema.is(WorkflowOnly)(error) &&
        EffectString.includes(error.message, "composer") &&
        EffectString.includes(error.message, 'kind: "workflow"'),
    );
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("a codemode definition refuses a fanout and a review launch", async () => {
  const runtime = await open({ source: stubHostSource({ text: "ok" }) });
  try {
    await rejects(
      runIn(
        runtime,
        launch(
          { kind: "fanout", lane: "workflow", agents: [{ agent: "composer", task: "a" }] },
          deps(runtime),
        ),
      ),
      (error: unknown) =>
        Schema.is(WorkflowOnly)(error) && EffectString.includes(error.message, "composer"),
    );
    await rejects(
      runIn(
        runtime,
        launch({ kind: "review", task: "a", reviewers: [{ agent: "composer" }] }, deps(runtime)),
      ),
      (error: unknown) =>
        Schema.is(WorkflowOnly)(error) && EffectString.includes(error.message, "composer"),
    );
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("a script over 64 KiB is refused", async () => {
  const runtime = await open({ source: workflowSource() });
  try {
    await rejects(
      runIn(
        runtime,
        launch(
          { kind: "workflow", agent: "composer", script: EffectString.repeat("x", 65_537) },
          deps(runtime),
        ),
      ),
      (error: unknown) =>
        Schema.is(WorkflowTooLarge)(error) && EffectString.includes(error.message, "65536"),
    );
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("codemode and runs are reserved extension names", async () => {
  const resolver: ToolkitResolver = {
    availableExtensions: [],
    availableTools: [],
    availableSkills: [],
    extension: () => undefined,
    tool: () => undefined,
    skill: () => undefined,
    mcpServers: [],
    codemodeTools: [],
    unconnected: undefined,
    matchTools: () => [],
  };
  await rejects(
    Effect.runPromise(
      bindToolkit({ ...composer, codemode: undefined, extensions: ["runs"] }, resolver),
    ),
    (error: unknown) =>
      Schema.is(ToolkitUnresolved)(error) &&
      EffectString.includes(error.message, "runs") &&
      EffectString.includes(error.message, "codemode"),
  );
});

it("the workflow section tells the model to pass the script", async () => {
  const source = workflowSource();
  const runtime = await open({ source });
  try {
    await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: "return 6 * 7" }, deps(runtime)),
    );
    const prompt = source.requests[0]?.systemPrompt ?? "";
    assert.ok(EffectString.includes(prompt, "verbatim"), prompt);
    assert.ok(EffectString.includes(prompt, "codemode"), prompt);
    assert.ok(EffectString.includes(prompt, "runs"), prompt);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a read-only runtime starts no worker", async () => {
  const source = workflowSource();
  // No `storage` override: the store must survive the first runtime for the viewer to read it.
  const runtime = await open({ source, store: true });
  let runId: string | undefined;
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: "return 6 * 7" }, deps(runtime)),
    );
    runId = result.view.runId;
  } finally {
    await runtime.close();
  }

  const sandbox = countingSandbox();
  const readOnly = await openReadOnlyRuntime({
    storePath: runtime.storePath,
    models: new HostModelAdapter(stubHostSource()),
    sandbox,
  });
  try {
    const doc = await readOnly.run(
      Effect.flatMap(DurableHarness, (harness) => harness.snapshot(RunDoc, runId!)),
    );
    assert.strictEqual(doc?.mode, "workflow");
    assert.deepStrictEqual(sandbox.events, []);
  } finally {
    await readOnly.close();
  }
}, 30_000);

it("closing a runtime closes its sandbox", async () => {
  const order: string[] = [];
  const sandbox = countingSandbox(order);
  const source = workflowSource();
  const runtime = await open({ source, sandbox });
  void runtime.harness.closed.then(() => order.push("harness-close"));
  await runIn(
    runtime,
    launch({ kind: "workflow", agent: "composer", script: "return 6 * 7" }, deps(runtime)),
  );
  await runtime.close();
  assert.deepStrictEqual(sandbox.events, ["start", "close"]);
  assert.deepStrictEqual(order, ["start", "harness-close", "close"]);
}, 30_000);

const workflowSource = (): StubModelSource =>
  stubHostSource({
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim")) return { text: "child answer" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: "42" }
        : { toolCall: { name: "codemode", arguments: { code: "return 6 * 7" } } };
    },
  });

it("a script launches two children and returns both answers", async () => {
  const script =
    'const a = await tools.launch({ agent: "scout", task: "a" }); ' +
    'const b = await tools.launch({ agent: "scout", task: "b" }); ' +
    "return [a.answer, b.answer].join('|');";
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("answer a"), result.view.answer ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("answer b"), result.view.answer ?? "");
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 2);
    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 3);
    for (const runId of parent.childRunIds) {
      const doc = await runDoc(runtime, runId);
      assert.ok((doc?.childConversationId ?? null) !== null);
    }
  } finally {
    await runtime.close();
  }
}, 60_000);

it("two identical scripted launches create two children", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "same" }); ' +
    'await tools.launch({ agent: "scout", task: "same" }); return "both";';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 2);
    assert.notStrictEqual(parent.childRunIds[0], parent.childRunIds[1]);
    const conversations = new Set<number>();
    for (const runId of parent.childRunIds) {
      const doc = await runDoc(runtime, runId);
      conversations.add(doc!.childConversationId as number);
    }
    assert.strictEqual(conversations.size, 2);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a child run is owned by the workflow run and inherits its lane", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "a" }); ' +
    'await tools.launch({ agent: "scout", task: "b" }); return "done";';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    await runIn(runtime, launch({ kind: "workflow", agent: "composer", script }, deps(runtime)));
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 2);
    for (const { doc } of await children(runtime, parent)) {
      assert.strictEqual(doc?.parentRunId, parent.runId);
      assert.strictEqual(doc?.lane, "workflow");
      const task = await runtime.run((context) =>
        runtime.harness.getTask(doc!.taskId as never, context),
      );
      assert.strictEqual(task?.owner as unknown, parent.taskId);
    }
  } finally {
    await runtime.close();
  }
}, 60_000);

it("the run tools are exactly eight and never offered to the model", async () => {
  const runtime = await open({ source: scriptedSource('return "done";', (task) => task) });
  try {
    const snapshotTools = EffectArray.sort(
      EffectArray.map(
        EffectArray.filter(
          runtime.registry.snapshot().tools(),
          (entry) => entry.tool.callers?.length === 1 && entry.tool.callers[0] === "tools",
        ),
        (entry) => entry.tool.name,
      ),
      Order.String,
    );
    assert.deepStrictEqual(snapshotTools, EffectArray.sort(RUN_TOOL_NAMES, Order.String));
  } finally {
    await runtime.close();
  }
});

it("a script reads a lane and a status", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "a" }); ' +
    'await tools.launch({ agent: "scout", task: "b" }); ' +
    'const lane = await tools.lane({ name: "workflow" }); ' +
    "const status = await tools.status({}); " +
    "return [lane.answered, typeof lane.running, typeof lane.queued, status.runs.length, " +
    'Object.keys(status.runs[0]).sort().join(",")].join("|");';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    assert.ok(
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
      result.view.answer?.includes("2|number|number|3|definition,lane,run,status"),
      result.view.answer ?? "",
    );
  } finally {
    await runtime.close();
  }
}, 60_000);

it("status narrows to one run", async () => {
  const script =
    'const mine = (await tools.status({})).runs.find((run) => run.definition === "composer"); ' +
    "const one = await tools.status({ run: mine.run }); " +
    'return [one.runs.length, one.runs[0].run === mine.run].join("|");';
  const runtime = await open({ source: scriptedSource(script, (task) => task) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("1|true"), result.view.answer ?? "");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("status refuses an unknown run", async () => {
  const script =
    'try { await tools.status({ run: "run:missing#1" }); return "listed"; } ' +
    "catch (error) { return String(error && error.message ? error.message : error); }";
  const runtime = await open({ source: scriptedSource(script, (task) => task) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("run:missing#1"), result.view.answer ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(!(result.view.answer?.includes("listed") ?? false), result.view.answer ?? "");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("ref returns the run's conversation and gate run", async () => {
  const script =
    "const status = await tools.status({}); " +
    'const mine = status.runs.find((run) => run.definition === "composer"); ' +
    "const r = await tools.ref({ run: mine.run }); " +
    'return [r.run === mine.run, typeof r.conversationId, r.gateRunId === mine.run].join("|");';
  const runtime = await open({ source: scriptedSource(script, (task) => task) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("true|number|true"), result.view.answer ?? "");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("launch_many starts a group and returns one entry per child", async () => {
  const script =
    "const g = await tools.launch_many({ children: [" +
    '{ agent: "scout", task: "a" }, { agent: "scout", task: "b" }] }); ' +
    'return g.runs.map((run) => run.status).join(",");';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("answered,answered"), result.view.answer ?? "");
    const parent = await workflowRun(runtime);
    const index = await runtime.snapshot(RunIndexDoc);
    let group: { readonly childRunIds: readonly string[] } | undefined;
    for (const runId of index?.runIds ?? []) {
      const doc = await runDoc(runtime, runId);
      if (doc?.mode === "fanout") group = { childRunIds: doc.childRunIds };
    }
    assert.ok(group !== undefined, "no group run");
    assert.deepStrictEqual([...parent.childRunIds].sort(), [...group!.childRunIds].sort());
    for (const runId of parent.childRunIds) {
      const childDoc = await runDoc(runtime, runId);
      assert.strictEqual(childDoc?.parentRunId, parent.runId);
      assert.strictEqual(childDoc?.gateRunId, parent.runId);
    }
    const view = await runIn(runtime, viewSession(runtime));
    const workflow = Option.getOrUndefined(
      EffectArray.findFirst(view.runs, (run) => run.runId === parent.runId),
    );
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      workflow?.children.map((child) => child.runId),
      [...parent.childRunIds],
    );
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a gated child of a group parks under the workflow", async () => {
  const deployer = defineAgent({
    name: "deployer",
    role: "Deploy agent",
    prompt: { role: "You deploy things." },
    tools: ["bash"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [{ name: "ship", tools: ["bash"], match: "deploy" }] },
  });
  const script =
    'const g = await tools.launch_many({ children: [{ agent: "deployer", task: "ship it" }] }); ' +
    'return g.runs.map((run) => run.status + ":" + run.answer).join("|");';
  const source = stubHostSource({
    respond: ({ systemPrompt, messages }) => {
      if (EffectString.includes(systemPrompt, "verbatim")) {
        const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
        return answered
          ? { text: lastToolText(messages) }
          : { toolCall: { name: "codemode", arguments: { code: script } } };
      }
      const ran = EffectArray.some(messages, (message) => message.role === "toolResult");
      return ran
        ? { text: "deployed" }
        : { toolCall: { name: "bash", arguments: { command: "deploy now" } } };
    },
  });
  const runtime = await open({ source, catalogue: createCatalogue([composer, deployer]) });
  try {
    void runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime, 500)),
    ).catch(() => undefined);
    const parent = await waitFor(async () => {
      try {
        return await workflowRun(runtime);
      } catch {
        return undefined;
      }
    });
    const gate = await waitFor(async () => {
      const record = await runtime.snapshot(GateDoc, gateKeyOf(parent.runId, "ship"));
      return record?.status === "pending" ? record : undefined;
    });
    assert.strictEqual(gate.runId, parent.runId);
    assert.strictEqual(gate.childRunIds.length, 1, jsonText(gate.childRunIds));
    const parkedParent = await workflowRun(runtime);
    assert.ok(
      parkedParent.childRunIds.includes(gate.childRunIds[0]!),
      jsonText(parkedParent.childRunIds),
    );
    const parkedView = await runIn(runtime, viewRun(parkedParent.runId, runtime));
    assert.ok(
      EffectArray.some(parkedView.children, (child) => child.runId === gate.childRunIds[0]),
      jsonText(parkedView.children),
    );

    await runIn(
      runtime,
      control(
        { action: "approve", run: parent.runId, gate: "ship" },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    const done = await waitFor(async () => {
      const view = await runIn(runtime, viewRun(parent.runId, runtime));
      return view.status === "answered" ? view : undefined;
    });
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(done.answer?.includes("answered:deployed"), done.answer ?? "");
    const childId = gate.childRunIds[0]!;
    const childDoc = await runDoc(runtime, childId);
    assert.strictEqual(childDoc?.gateRunId, parent.runId);
    assert.strictEqual(childDoc?.parentRunId, parent.runId);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("stopping a workflow mid-group keeps its child nested", async () => {
  const script =
    'const g = await tools.launch_many({ children: [{ agent: "scout", task: "a" }] }); ' +
    "return g.runs[0].status;";
  let release: () => void = () => {};
  const hold = { promise: new Promise<void>((resolve) => (release = resolve)) };
  const source = stubHostSource({
    hold: () => hold.promise,
    holdAt: [2],
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim")) return { text: "answer" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });
  const runtime = await open({ source });
  try {
    void runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime, 500)),
    ).catch(() => undefined);
    const parent = await waitFor(async () => {
      try {
        const run = await workflowRun(runtime);
        return run.childRunIds.length === 1 ? run : undefined;
      } catch {
        return undefined;
      }
    });
    const childId = parent.childRunIds[0]!;
    await runIn(
      runtime,
      control(
        { action: "stop", run: parent.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    const stopped = await runIn(runtime, viewRun(parent.runId, runtime));
    assert.strictEqual(stopped.status, "stopped");
    assert.ok(
      EffectArray.some(stopped.children, (child) => child.runId === childId),
      jsonText(stopped.children),
    );
    assert.strictEqual((await runDoc(runtime, childId))?.parentRunId, parent.runId);
    release();
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a script cannot stop its own run", async () => {
  const script =
    'const mine = (await tools.status({})).runs.find((run) => run.definition === "composer"); ' +
    'try { await tools.stop({ run: mine.run }); return "stopped"; } catch { return "refused"; }';
  const runtime = await open({ source: scriptedSource(script, (task) => task) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("refused"), result.view.answer ?? "");
    const session = await runIn(runtime, viewSession(runtime));
    assert.strictEqual(session.runs.length, 1);
    assert.strictEqual(session.runs[0]?.status, "answered");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("stopping the workflow stops its running children", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "a" }); ' +
    'await tools.launch({ agent: "scout", task: "b" }); return "done";';
  const source = stubHostSource({
    hold: () => new Promise<void>(() => {}),
    holdAt: [3],
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim"))
        return { text: `answer ${userText(messages)}` };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });
  const runtime = await open({ source });
  try {
    const pending = runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime, 30_000)),
    );
    // Stop only once both children were claimed; the second one is held mid-generation.
    const parent = await waitFor(async () => {
      try {
        const run = await workflowRun(runtime);
        return run.childRunIds.length === 2 ? run : undefined;
      } catch {
        return undefined;
      }
    });
    await runIn(
      runtime,
      control(
        { action: "stop", run: parent.runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    const result = await pending;
    assert.strictEqual(result.view.status, "stopped");
    const stoppedParent = await workflowRun(runtime);
    assert.strictEqual(stoppedParent.childRunIds.length, 2);
    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 3);
    for (const { doc } of await children(runtime, stoppedParent)) {
      const task = await runtime.run((context) =>
        runtime.harness.getTask(doc!.taskId as never, context),
      );
      assert.notStrictEqual(task?.state.status, "running");
    }
  } finally {
    await runtime.close();
  }
}, 60_000);

it("the session view nests scripted children", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "a" }); ' +
    'await tools.launch({ agent: "scout", task: "b" }); return "done";';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    await runIn(runtime, launch({ kind: "workflow", agent: "composer", script }, deps(runtime)));
    const parent = await workflowRun(runtime);
    const view = await runIn(runtime, viewSession(runtime));
    const workflow = Option.getOrUndefined(
      EffectArray.findFirst(view.runs, (run) => run.runId === parent.runId),
    );
    assert.ok(workflow !== undefined, "workflow not in the view");
    assert.strictEqual(workflow.mode, "workflow");
    assert.deepStrictEqual(
      EffectArray.map(workflow.children, (child) => child.runId),
      [...parent.childRunIds],
    );
    for (const runId of parent.childRunIds) {
      assert.ok(
        !EffectArray.some(view.runs, (run) => run.runId === runId),
        `${runId} is top level`,
      );
    }
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a service method refuses an unknown run", async () => {
  const runtime = await open({ source: stubHostSource({ text: "ok" }) });
  try {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* WorkflowService;
        return yield* Effect.flip(
          service.stop(
            { run: "run:missing#1" },
            {
              conversationId: runtime.root.id,
              snapshot: async (token: unknown) =>
                token === ToolkitDoc
                  ? { runId: "run:other#1", runTaskId: runtime.root.id }
                  : undefined,
            } as never,
            BACKGROUND_CONTEXT,
          ),
        );
      }).pipe(Effect.provide(workflowLayerFor(runtime))),
    );
    assert.ok(Schema.is(RunNotFound)(error), String(error));
    assert.ok(EffectString.includes(error.message, "run:missing#1"), error.message);
  } finally {
    await runtime.close();
  }
});

/** Polls until `probe` returns a value; fails after a few seconds. */
const waitFor = async <A>(probe: () => Promise<A | undefined>): Promise<A> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await probe();
    if (value !== undefined) return value;
    // oxlint-disable-next-line effecttsgo/global-timers -- the probe runs on a real Promise-shaped host double
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out");
};

const restartIdentity = async (sessionId: string) => {
  const sessionDir = await makeTempDir("delegates-restart-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const terminal = (status: string): boolean =>
  status === "answered" || status === "failed" || status === "stopped" || status === "denied";

/** A source whose third generation (the second child) is held until the test releases it. */
const twoChildSource = (
  script: string,
  hold: { readonly promise: Promise<void> },
  generations: (task: string) => void,
): StubModelSource =>
  stubHostSource({
    hold: () => hold.promise,
    holdAt: [3],
    respond: ({ systemPrompt, messages }) => {
      if (EffectString.includes(systemPrompt, "verbatim")) {
        const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
        return answered
          ? { text: lastToolText(messages) }
          : { toolCall: { name: "codemode", arguments: { code: script } } };
      }
      const task = userText(messages);
      generations(task);
      return { text: `answer ${task}` };
    },
  });

it("a restart mid-script reattaches without duplicating or re-claiming children", async () => {
  const script =
    'await tools.launch({ agent: "scout", task: "a" }); ' +
    'await tools.launch({ agent: "scout", task: "b" }); return "both";';
  let release: () => void = () => {};
  const hold = { promise: new Promise<void>((resolve) => (release = resolve)) };
  // The plan asked for a claimLaunch spy. The generation count proves the same
  // fact at the model boundary: a re-claimed child would generate a second time.
  const counts = new Map<string, number>();
  const source = twoChildSource(script, hold, (task) =>
    counts.set(task, (counts.get(task) ?? 0) + 1),
  );
  const identity = await restartIdentity("s-restart");
  const openWith = () =>
    openTestSession({
      identity,
      models: new HostModelAdapter(source),
      catalogue,
      host: () => host,
    });

  let runId: string | undefined;
  let firstA: { readonly runId: string; readonly taskId: unknown } | undefined;
  const first = await openWith();
  try {
    void runIn(
      first,
      launch({ kind: "workflow", agent: "composer", script }, { ...deps(first), runtime: first }),
    ).catch(() => undefined);
    const parent = await waitFor(async () => {
      try {
        const run = await workflowRun(first);
        return run.childRunIds.length === 2 ? run : undefined;
      } catch {
        return undefined;
      }
    });
    runId = parent.runId;
    const a = await runDoc(first, parent.childRunIds[0]!);
    firstA = { runId: parent.childRunIds[0]!, taskId: a?.taskId };
    const before = await runIn(first, viewRun(runId, first));
    assert.notStrictEqual(before.status, "answered", "the held child answered before the restart");
  } finally {
    await first.close();
  }
  release();

  const second = await openWith();
  try {
    const view = await waitFor(async () => {
      const current = await runIn(second, viewRun(runId!, second));
      return terminal(current.status) ? current : undefined;
    });
    assert.strictEqual(view.status, "answered", view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(view.answer?.includes("both"), view.answer ?? "");
    const parent = await workflowRun(second);
    assert.strictEqual(parent.childRunIds.length, 2);
    const answers: string[] = [];
    for (const childRunId of parent.childRunIds) {
      const childView = await runIn(second, viewRun(childRunId, second));
      assert.strictEqual(childView.status, "answered", childView.diagnostic ?? "");
      answers.push(childView.answer ?? "");
    }
    assert.deepStrictEqual(answers, ["answer a", "answer b"]);
    const index = await second.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 3);
    const conversations = new Set<number>();
    for (const childRunId of parent.childRunIds) {
      const doc = await runDoc(second, childRunId);
      conversations.add(doc!.childConversationId as number);
    }
    assert.strictEqual(conversations.size, 2);
    // The finished child kept its run and task, and was not generated again.
    const resumedA = await runDoc(second, firstA!.runId);
    assert.strictEqual(resumedA?.taskId, firstA!.taskId);
    assert.strictEqual(counts.get("a"), 1);
    // The held child's aborted generation is the one the restart ran again.
    assert.strictEqual(counts.get("b"), 2);
  } finally {
    await second.close();
  }
}, 60_000);

it("a sandbox that cannot start fails the script call with a diagnostic", async () => {
  const sandbox = {
    start: () => {
      throw new Error("boom");
    },
    execute: async () => ({
      ok: false as const,
      error: { kind: "sandbox" as const, message: "boom" },
    }),
    close: async () => {},
  } as unknown as CodemodeSandboxBase;
  const script = 'return "never";';
  const runtime = await open({ source: scriptedSource(script, (task) => task), sandbox });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    // A throwing tool is an error result the model sees; the run then answers the error text.
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("workflow sandbox: boom"), result.view.answer ?? "");
    const parent = await workflowRun(runtime);
    const conversation = await runtime.run((context) =>
      runtime.harness.conversation(parent.conversationId as never, context),
    );
    const transcript = await runtime.run((context) => conversation!.context(context));
    const texts = EffectArray.flatMap(transcript.messages, (message) =>
      message.role === "toolResult"
        ? EffectArray.map(
            message.content as readonly { readonly type?: string; readonly text?: string }[],
            (part) => (part.type === "text" ? (part.text ?? "") : ""),
          )
        : [],
    );
    assert.ok(
      EffectArray.some(texts, (text) => EffectString.includes(text, "workflow sandbox: boom")),
      EffectArray.join(texts, "\n"),
    );
    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 1);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("resuming a workflow is refused", async () => {
  const runtime = await open({ source: stubHostSource({ hang: true }) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: "return 1" }, deps(runtime, 100)),
    );
    assert.strictEqual(result.view.status, "running");
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 5_000 } },
      ),
    );
    await rejects(
      runIn(
        runtime,
        control(
          { action: "resume", run: result.view.runId },
          { runtime, wait: { policy: "settle", waitMs: 0 } },
        ),
      ),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "RunNotResumable" &&
        EffectString.includes(error.message, result.view.runId) &&
        EffectString.includes(error.message, "workflow"),
    );
  } finally {
    await runtime.close();
  }
}, 60_000);

it("resuming a stopped single run is unchanged", async () => {
  const runtime = await open({ source: stubHostSource({ hang: true }) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look" }, deps(runtime, 100)),
    );
    assert.strictEqual(result.view.status, "running");
    await runIn(
      runtime,
      control(
        { action: "stop", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 5_000 } },
      ),
    );
    const resumed = await runIn(
      runtime,
      control(
        { action: "resume", run: result.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 100 } },
      ),
    );
    assert.notStrictEqual(resumed.view!.status, "stopped");
  } finally {
    await runtime.close();
  }
}, 60_000);

const gateKeyOf = (runId: string, name: string): string => `${runId}:${name}`;

const gateScript =
  'const g = await tools.gate({ name: "ship" }); ' +
  'if (g.decision !== "approved") return "blocked"; ' +
  'return (await tools.launch({ agent: "scout", task: "go" })).answer;';

it("a gate created by a script parks the workflow", async () => {
  const runtime = await open({ source: scriptedSource(gateScript, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: gateScript }, deps(runtime, 20_000)),
    );
    assert.strictEqual(result.view.status, "waiting");
    assert.deepStrictEqual(result.view.gates, ["script:ship"]);
    const parent = await workflowRun(runtime);
    const record = await runtime.snapshot(GateDoc, gateKeyOf(parent.runId, "script:ship"));
    assert.strictEqual(record?.status, "pending");
    assert.strictEqual(parent.childRunIds.length, 0);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("approving the gate releases the script", async () => {
  const runtime = await open({ source: scriptedSource(gateScript, (task) => `answer ${task}`) });
  try {
    const parked = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: gateScript }, deps(runtime, 20_000)),
    );
    const parent = await workflowRun(runtime);
    const decided = await runIn(
      runtime,
      control(
        { action: "approve", run: parent.runId, gate: "script:ship" },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(decided.view!.answer?.includes("answer go"), decided.view!.answer ?? "");
    const after = await workflowRun(runtime);
    assert.strictEqual(after.childRunIds.length, 1);
    const record = await runtime.snapshot(GateDoc, gateKeyOf(parked.view.runId, "script:ship"));
    assert.strictEqual(record?.status, "approved");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("denying the gate lets the script branch", async () => {
  const runtime = await open({ source: scriptedSource(gateScript, (task) => `answer ${task}`) });
  try {
    const parked = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script: gateScript }, deps(runtime, 20_000)),
    );
    const decided = await runIn(
      runtime,
      control(
        { action: "deny", run: parked.view.runId, gate: "script:ship" },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(decided.view!.answer?.includes("blocked"), decided.view!.answer ?? "");
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 0);
    const record = await runtime.snapshot(GateDoc, gateKeyOf(parent.runId, "script:ship"));
    assert.strictEqual(record?.status, "denied");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a script gate survives a restart without a duplicate", async () => {
  const identity = await restartIdentity("s-gate-restart");
  const source = scriptedSource(gateScript, (task) => `answer ${task}`);
  const openWith = () =>
    openTestSession({
      identity,
      models: new HostModelAdapter(source),
      catalogue,
      host: () => host,
    });

  const first = await openWith();
  let runId = "";
  let key = "";
  let taskIds: readonly number[] = [];
  try {
    const parked = await runIn(
      first,
      launch({ kind: "workflow", agent: "composer", script: gateScript }, deps(first, 20_000)),
    );
    assert.strictEqual(parked.view.status, "waiting");
    runId = parked.view.runId;
    key = gateKeyOf(runId, "script:ship");
    const record = await waitFor(async () => first.snapshot(GateDoc, key));
    assert.strictEqual(record.status, "pending");
    taskIds = [...record.taskIds];
    assert.strictEqual(taskIds.length, 1);
  } finally {
    await first.close();
  }

  const second = await openWith();
  try {
    const pending = await waitFor(async () => second.snapshot(GateDoc, key));
    assert.strictEqual(pending.status, "pending");
    assert.deepStrictEqual(pending.taskIds, taskIds);
    const keys = (await second.snapshot(GateIndexDoc))?.keys ?? [];
    assert.deepStrictEqual(keys, [key]);

    const decided = await runIn(
      second,
      control(
        { action: "approve", run: runId, gate: "script:ship" },
        { runtime: second, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(decided.view?.answer?.includes("answer go"), decided.view?.answer ?? "");
    const parent = await workflowRun(second);
    assert.strictEqual(parent.childRunIds.length, 1);
    const gate = await second.snapshot(GateDoc, key);
    assert.strictEqual(gate?.status, "approved");
  } finally {
    await second.close();
  }
}, 60_000);

it("a repeated gate name in one script is refused", async () => {
  const script =
    'try { await tools.gate({ name: "ship" }); await tools.gate({ name: "ship" }); ' +
    'return "twice"; } catch { return "refused"; }';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const parked = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime, 20_000)),
    );
    const decided = await runIn(
      runtime,
      control(
        { action: "approve", run: parked.view.runId, gate: "script:ship" },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(decided.view!.answer?.includes("refused"), decided.view!.answer ?? "");
    const keys = (await runtime.snapshot(GateIndexDoc))?.keys ?? [];
    assert.deepStrictEqual(keys, [gateKeyOf(parked.view.runId, "script:ship")]);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a script gate does not collide with an approval rule of the same name", async () => {
  const script = 'const g = await tools.gate({ name: "ship" }); return g.decision;';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const parked = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime, 20_000)),
    );
    const parent = await workflowRun(runtime);
    const ruleKey = gateKeyOf(parent.runId, "ship");
    await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(GateDoc, ruleKey, { runId: parent.runId, gate: "ship" });
        doc.status = "pending";
        doc.tool = "bash";
        doc.requestedAt = runtime.now();
        doc.deadline = runtime.now() + 60_000;
        const index = await tx.doc(GateIndexDoc);
        if (!index.keys.includes(ruleKey)) index.keys.push(ruleKey);
      }, context),
    );

    const decided = await runIn(
      runtime,
      control(
        { action: "approve", run: parked.view.runId, gate: "script:ship" },
        { runtime, wait: { policy: "settle", waitMs: 20_000 } },
      ),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(decided.view!.answer?.includes("approved"), decided.view!.answer ?? "");
    const rule = await runtime.snapshot(GateDoc, ruleKey);
    assert.strictEqual(rule?.status, "pending");
    const scriptGate = await runtime.snapshot(GateDoc, gateKeyOf(parent.runId, "script:ship"));
    assert.strictEqual(scriptGate?.status, "approved");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a gate is refused when the conversation has no toolkit", async () => {
  const runtime = await open({ source: stubHostSource({ text: "ok" }) });
  try {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* WorkflowService;
        return yield* Effect.flip(
          service.gate(
            { name: "ship" },
            {
              conversationId: runtime.root.id,
              snapshot: async () => undefined,
              taskId: runtime.root.id,
              now: () => runtime.now(),
            } as never,
            BACKGROUND_CONTEXT,
          ),
        );
      }).pipe(Effect.provide(workflowLayerFor(runtime))),
    );
    assert.ok(Schema.is(WorkflowRefused)(error), String(error));
    assert.strictEqual(error.reason, "unknown-gate");
    assert.strictEqual(await runtime.snapshot(GateIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("a script's gate commit failure settles the script, not the session", async () => {
  const script = 'const g = await tools.gate({ name: "ship" }); return "ran " + g.decision;';
  // The overlay replaces the harness service's committer: the gate write rejects, the store survives.
  const runtime = await open({
    source: scriptedSource(script, (task) => `answer ${task}`),
    overlay: { harness: failingCommitHarness().layer },
  });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    // The script's own call failed where it stood: the run settled with that failure text.
    const answer = result.view.answer ?? "";
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    assert.ok(EffectString.includes(answer, "Tool gate failed"), answer);
    assert.ok(EffectString.includes(answer, "gate (error)"), answer);
    // One call failed; the session itself never did.
    assert.strictEqual(runtime.state.kind, "ready");
    const parent = await workflowRun(runtime);
    assert.strictEqual(
      await runtime.snapshot(GateDoc, gateKeyOf(parent.runId, "script:ship")),
      undefined,
    );
    assert.strictEqual(await runtime.snapshot(GateIndexDoc), undefined);

    // The typed failure the write produced: one HarnessFailure on the gate's own channel.
    const api = {
      conversationId: runtime.root.id,
      taskId: runtime.root.id,
      now: () => runtime.now(),
      snapshot: async (token: unknown) =>
        token === ToolkitDoc ? { runId: parent.runId, runTaskId: parent.taskId } : undefined,
      memo: async (_name: string, candidate: number) => candidate,
    };
    const failure = await Effect.runPromise(
      runtime.handle
        .run(
          Effect.flatMap(WorkflowService, (service) =>
            service.gate({ name: "ship" }, api as never, BACKGROUND_CONTEXT),
          ),
        )
        .pipe(Effect.flip),
    );
    if (!Schema.is(HarnessFailure)(failure)) {
      assert.fail(`expected HarnessFailure, got ${String(failure)}`);
    }
    assert.strictEqual(failure.reason, "disk");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a script steers and stops a child", async () => {
  const holds: Array<() => void> = [];
  const source = stubHostSource({
    text: "done",
    hold: () => new Promise<void>((resolve) => holds.push(resolve)),
    holdAt: [1, 3],
  });
  const runtime = await open({ source });
  try {
    const work = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "long" }, { ...deps(runtime), waitMs: 100 }),
    );
    assert.strictEqual(work.view.status, "running");
    const api = {
      conversationId: runtime.root.id,
      taskId: runtime.root.id,
      snapshot: async (token: unknown) =>
        token === ToolkitDoc ? { runId: "run:workflow#1", runTaskId: runtime.root.id } : undefined,
    };
    const runService = <A>(
      use: (service: WorkflowService["Service"]) => Effect.Effect<A, WorkflowError>,
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* WorkflowService;
          return yield* use(service);
        }).pipe(Effect.provide(workflowLayerFor(runtime))),
      );

    await runService((service) =>
      service.steer({ run: work.view.runId, message: "hurry" }, api as never, BACKGROUND_CONTEXT),
    );
    holds[0]!();
    const answered = await waitFor(async () => {
      const current = await runIn(runtime, viewRun(work.view.runId, runtime));
      return current.status === "answered" ? current : undefined;
    });
    assert.strictEqual(answered.answer, "done");
    const doc = await runDoc(runtime, work.view.runId);
    const conversation = await runtime.run((context) =>
      runtime.harness.conversation(doc!.childConversationId as never, context),
    );
    const transcript = await runtime.run((context) => conversation!.context(context));
    assert.ok(
      EffectString.includes(userText(transcript.messages), "hurry"),
      userText(transcript.messages),
    );

    const second = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "long-2" }, { ...deps(runtime), waitMs: 100 }),
    );
    assert.strictEqual(second.view.status, "running");
    await runService((service) =>
      service.stop({ run: second.view.runId }, api as never, BACKGROUND_CONTEXT),
    );
    const stopped = await runIn(runtime, viewRun(second.view.runId, runtime));
    assert.strictEqual(stopped.status, "stopped");
    const refused = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* WorkflowService;
        return yield* Effect.flip(
          service.steer(
            { run: second.view.runId, message: "again" },
            api as never,
            BACKGROUND_CONTEXT,
          ),
        );
      }).pipe(Effect.provide(workflowLayerFor(runtime))),
    );
    assert.ok(Schema.is(RunNotRunning)(refused), String(refused));
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a failed child comes back as a value the script branches on", async () => {
  const script =
    'const a = await tools.launch({ agent: "scout", task: "broken" }); ' +
    'if (a.status !== "failed") return "unexpected " + a.status; ' +
    'return [a.status, a.answer === "" ? "empty" : "answer", typeof a.run].join("|");';
  const source = stubHostSource({
    // The workflow's generation passes the script; the child's generation fails.
    failAt: [2],
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim")) return { text: "never" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });
  const runtime = await open({ source });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.view.answer?.includes("failed|empty|string"), result.view.answer ?? "");
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 1);
    const child = await runIn(runtime, viewRun(parent.childRunIds[0]!, runtime));
    assert.strictEqual(child.status, "failed");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a scripted launch records the lane it names", async () => {
  const script =
    'const a = await tools.launch({ agent: "scout", task: "a", lane: "review" }); ' +
    "return a.status;";
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    const parent = await workflowRun(runtime);
    assert.strictEqual(parent.childRunIds.length, 1);
    const child = await runDoc(runtime, parent.childRunIds[0]!);
    assert.strictEqual(child?.lane, "review");
    const parentDoc = await runDoc(runtime, parent.runId);
    assert.strictEqual(parentDoc?.lane, "workflow");
  } finally {
    await runtime.close();
  }
}, 60_000);

it("stopping an already stopped run answers success", async () => {
  let script = "";
  const source = stubHostSource({
    hold: () => new Promise<void>(() => {}),
    holdAt: [1],
    respond: ({ systemPrompt, messages }) => {
      if (!EffectString.includes(systemPrompt, "verbatim")) return { text: "done" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });
  const runtime = await open({ source });
  try {
    const stopped = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "long" }, { ...deps(runtime), waitMs: 100 }),
    );
    assert.strictEqual(stopped.view.status, "running");
    await runIn(
      runtime,
      control(
        { action: "stop", run: stopped.view.runId },
        { runtime, wait: { policy: "settle", waitMs: 5_000 } },
      ),
    );
    assert.strictEqual(
      (await runIn(runtime, viewRun(stopped.view.runId, runtime))).status,
      "stopped",
    );

    script = `const r = await tools.stop({ run: "${stopped.view.runId}" }); return "again";`;
    const workflow = await runIn(
      runtime,
      launch(
        { kind: "workflow", agent: "composer", script },
        { runtime, catalogue, host, waitMs: 20_000 },
      ),
    );
    assert.strictEqual(workflow.view.status, "answered", workflow.view.diagnostic ?? "");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(workflow.view.answer?.includes("again"), workflow.view.answer ?? "");
    assert.strictEqual(
      (await runIn(runtime, viewRun(stopped.view.runId, runtime))).status,
      "stopped",
    );
    assert.strictEqual(
      (await runIn(runtime, viewRun(workflow.view.runId, runtime))).status,
      "answered",
    );
  } finally {
    await runtime.close();
  }
}, 60_000);

it("the settle outcome classifies a refusal as a Result when the effect refuses", async () => {
  const refusal = RunNotFound.make({ message: "Run r-1 not found." });
  const failing = Effect.fail(refusal);
  const result = (await settleOutcome(failing)) as {
    readonly _tag?: string;
    readonly failure?: { readonly output?: readonly { readonly text: string }[] };
  };
  assert.strictEqual(result._tag, "Failure");
  assert.strictEqual(result.failure?.output?.[0]?.text, "Run r-1 not found.");
  await rejects(settleOutcome(Effect.die(new Error("boom"))), /boom/);
});

/**
 * One scripted workflow whose child generations are held: only the workflow's
 * own generations run. The gate is chosen per generation from the system prompt,
 * so a child holds and the workflow never does.
 */
const heldChildrenSource = (script: string) => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gate: Promise<void> = Promise.resolve();
  const source = stubHostSource({
    hold: () => gate,
    respond: ({ systemPrompt, messages }) => {
      const workflow = EffectString.includes(systemPrompt, "verbatim");
      gate = workflow ? Promise.resolve() : held;
      if (!workflow) return { text: "child" };
      const answered = EffectArray.some(messages, (message) => message.role === "toolResult");
      return answered
        ? { text: lastToolText(messages) }
        : { toolCall: { name: "codemode", arguments: { code: script } } };
    },
  });
  return { source, release: () => release() };
};

it("a detached script launch returns the run id, status and an empty answer", async () => {
  const script =
    'const a = await tools.launch({ agent: "scout", task: "slow", execution: "detached" }); ' +
    'return [a.run, a.answer === "" ? "empty" : a.answer, a.status].join("|");';
  const { source, release } = heldChildrenSource(script);
  const runtime = await open({ source });
  try {
    const launched = runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    // The script reached its next effect while the child's generation is held: the run exists.
    const parent = await waitFor(async () => {
      try {
        const run = await workflowRun(runtime);
        return run.childRunIds.length === 1 ? run : undefined;
      } catch {
        return undefined;
      }
    });
    const childRunId = parent.childRunIds[0] ?? "";
    const opening = await runIn(runtime, viewRun(childRunId, runtime));
    assert.strictEqual(opening.answer, null);
    assert.strictEqual((await runDoc(runtime, childRunId))?.execution, "detached");

    release();
    const result = await launched;
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    assert.match(result.view.answer ?? "", /\|empty\|queued$/);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a detached script group returns one empty-answer entry per child", async () => {
  const script =
    'const r = await tools.launch_many({ children: [{ agent: "scout", task: "a" }, ' +
    '{ agent: "scout", task: "b" }], execution: "detached" }); ' +
    'return r.runs.map((x) => (x.answer === "" ? "empty" : x.answer) + ":" + x.status).join(",");';
  const { source, release } = heldChildrenSource(script);
  const runtime = await open({ source });
  try {
    const launched = runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    const parent = await waitFor(async () => {
      try {
        const run = await workflowRun(runtime);
        return run.childRunIds.length === 2 ? run : undefined;
      } catch {
        return undefined;
      }
    });
    for (const runId of parent.childRunIds) {
      assert.strictEqual((await runDoc(runtime, runId))?.execution, "detached");
    }

    release();
    const result = await launched;
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    const answer = result.view.answer ?? "";
    assert.ok(EffectString.includes(answer, "empty:queued,empty:queued"), answer);
    const last = EffectString.split(EffectString.trimEnd(answer), "\n").at(-1) ?? "";
    assert.strictEqual(EffectString.split(last, ",").length, 2, answer);
  } finally {
    await runtime.close();
  }
}, 60_000);

it("a script launch budgets per child", async () => {
  const script =
    'await tools.launch_many({ children: [{ agent: "scout", task: "a", maxTurns: 60 }, ' +
    '{ agent: "scout", task: "b" }] }); return "done";';
  const runtime = await open({ source: scriptedSource(script, (task) => `answer ${task}`) });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "workflow", agent: "composer", script }, deps(runtime)),
    );
    assert.strictEqual(result.view.status, "answered", result.view.diagnostic ?? "");
    const parent = await workflowRun(runtime);
    const docs = await children(runtime, parent);
    assert.deepStrictEqual(
      EffectArray.map(docs, (entry) => entry.doc?.maxTurns),
      [60, 120],
    );
  } finally {
    await runtime.close();
  }
}, 60_000);

it("the script tool descriptions state the detached answer", () => {
  const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
  const descriptions = new Map(
    EffectArray.map(runTools(current), (tool) => [tool.name, tool.description]),
  );
  for (const name of ["launch", "launch_many"]) {
    const description = descriptions.get(name) ?? "";
    assert.ok(EffectString.includes(description, 'execution: "detached"'), description);
    assert.ok(EffectString.includes(description, "empty"), description);
  }
});
