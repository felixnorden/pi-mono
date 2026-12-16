import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, MemoryStorage, type Harness, type Storage } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { assert, it } from "@effect/vitest";

import { rejects } from "../../test-support/assertions.ts";
import { makeTempDir } from "../../test-support/platform.ts";
import { stubHostSource, type StubModelSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { supervisorHandleFor } from "../../test-support/supervisor-handle.ts";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { createCatalogue, defineAgent, type DefinitionCatalogue } from "../domain/definitions.ts";
import { registerDelegateTools } from "./tools.ts";
import { viewOfRow, type ChildView, type RunView } from "../domain/view.ts";
import { launch, type HostDefaults, type LaunchRequest } from "../domain/orchestration/launch.ts";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import { ToolkitDoc } from "../domain/toolkit.ts";
import { CODING_EXTENSION, GATE_GUARD_EXTENSION } from "../domain/names.ts";
import { nullLogSink, type LogFields, type LogLevel, type LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { storePathFor, type SessionIdentity, type SessionRuntime } from "../runtime/session.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import { RunRouter, type ClaimedRun, type ControlVerb } from "../runtime/router.ts";
import { GroupCoordinator, type GroupOpenInput } from "../domain/orchestration/group.ts";
import { ControlPlane } from "../control/plane.ts";
import type { RunRow } from "../control/schema.ts";
import { Array as Arr, Effect, Record as Rec, String as Str, Option, Result } from "effect";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

interface RenderCallTool {
  readonly renderCall: (
    args: unknown,
    theme: ReturnType<typeof themeDouble>,
    context: { readonly expanded: boolean },
  ) => { readonly render: () => string[] };
}

const callTheme = themeDouble();

const renderCallLine = (tool: RenderCallTool, args: unknown, expanded = false): string =>
  Str.replace(Arr.join(tool.renderCall(args, callTheme, { expanded }).render(), "\n"), /\s+/g, " ");

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-launch-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const open = async (
  options: {
    readonly identity?: SessionIdentity;
    readonly storage?: Storage;
    readonly hang?: boolean;
    readonly text?: string;
    readonly failAt?: readonly number[];
    readonly failMessage?: string;
    readonly log?: LogSink;
    readonly catalogue?: DefinitionCatalogue;
    readonly source?: StubModelSource;
  } = {},
): Promise<TestSession> =>
  openTestSession({
    identity: options.identity ?? (await identityFor("s-1")),
    models: new HostModelAdapter(
      options.source ??
        stubHostSource({
          ...(options.hang === undefined ? {} : { hang: options.hang }),
          ...(options.text === undefined ? {} : { text: options.text }),
          ...(options.failAt === undefined ? {} : { failAt: options.failAt }),
          ...(options.failMessage === undefined ? {} : { failMessage: options.failMessage }),
        }),
    ),
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.catalogue === undefined ? {} : { catalogue: options.catalogue }),
  });

const depsFor = (runtime: SessionRuntime, waitMs = 5_000) => ({
  runtime,
  catalogue: createCatalogue(),
  host,
  waitMs,
});

const childAgent = (harness: Harness, childId: number) =>
  harness.snapshot(AgentDoc, childId as never, BACKGROUND_CONTEXT);

/** A view literal: the row projections fill only a few fields, so a render test states the rest. */
const runView = (overrides: Partial<RunView> = {}): RunView => ({
  runId: "run:1",
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
  status: "answered",
  answer: "done",
  durationMs: null,
  children: [],
  missing: [],
  gates: [],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: null,
  failure: null,
  ...overrides,
});

const childView = (overrides: Partial<ChildView> = {}): ChildView => ({
  child: 0,
  runId: "run:1:child:0",
  conversationId: null,
  taskId: null,
  agent: "scout",
  status: "answered",
  answer: null,
  durationMs: null,
  maxTurns: null,
  failure: null,
  ...overrides,
});

const claimed = (runId: string): ClaimedRun => ({
  runId,
  storePath: `/tmp/${runId}.sqlite`,
  lockPath: `/tmp/${runId}.sqlite.lock`,
  generation: `${runId}-1`,
});

type RouterCall =
  | { readonly kind: "claim" }
  | { readonly kind: "read"; readonly runId: string }
  | { readonly kind: "act"; readonly runId: string; readonly verb: ControlVerb["kind"] };

interface RouterScript {
  readonly claim?: RunRouter["Service"]["claim"];
  readonly read?: RunRouter["Service"]["read"];
  readonly act?: RunRouter["Service"]["act"];
}

/** A router double that records every crossing, so a read can be shown to touch no child. */
const recordingRouter = (script: RouterScript = {}) => {
  const calls: RouterCall[] = [];
  const service: RunRouter["Service"] = {
    claim: (request, host, options) => {
      calls.push({ kind: "claim" });
      return script.claim === undefined
        ? Effect.succeed(Result.fail({ code: "test", detail: "no claim scripted" }))
        : script.claim(request, host, options);
    },
    read: (runId) => {
      calls.push({ kind: "read", runId });
      return script.read === undefined ? Effect.succeedNone : script.read(runId);
    },
    rehydrate: () => Effect.succeedNone,
    act: (runId, verb) => {
      calls.push({ kind: "act", runId, verb: verb.kind });
      return script.act === undefined
        ? Effect.succeed(Result.succeed({ controlId: 1, kind: verb.kind }))
        : script.act(runId, verb);
    },
  };
  return { service, calls };
};

/** One supervisor handle over the scripted router; the caller closes it. */
const registerWithRouter = (
  router: RunRouter["Service"],
  options: {
    readonly catalogue?: DefinitionCatalogue;
    readonly onRunCreated?: Parameters<typeof registerDelegateTools>[1]["onRunCreated"];
    readonly log?: () => LogSink;
    readonly launchWaitMs?: () => number;
    readonly groups?: GroupCoordinator["Service"];
  } = {},
) => {
  const stub = makeStubPi({ settings: { packages: [] } });
  const handle = supervisorHandleFor({
    router,
    ...(options.groups === undefined ? {} : { groups: options.groups }),
  });
  registerDelegateTools(stub.api, {
    supervisor: () => handle,
    catalogue: options.catalogue ?? createCatalogue(),
    host,
    launchWaitMs: options.launchWaitMs ?? (() => 0),
    log: options.log ?? (() => nullLogSink),
    ...(options.onRunCreated === undefined ? {} : { onRunCreated: options.onRunCreated }),
  });
  return { stub, handle };
};

const registeredTools = (_runtime?: SessionRuntime, definitions = createCatalogue()) => {
  const stub = makeStubPi({ settings: { packages: [] } });
  registerDelegateTools(stub.api, {
    supervisor: () => undefined,
    catalogue: definitions,
    host,
    launchWaitMs: () => 5_000,
    log: () => nullLogSink,
  });
  return stub;
};

/** Every `maxTurns` description the schema carries, wherever a request shape nests it. */
const maxTurnsDescriptions = (value: unknown, found: string[] = []): string[] => {
  if (Arr.isArray(value)) {
    for (const item of value) maxTurnsDescriptions(item, found);
    return found;
  }
  if (value === null || typeof value !== "object") return found;
  const record = value as Record<string, unknown>;
  const properties = record.properties;
  if (properties !== null && typeof properties === "object") {
    const budget = (properties as Record<string, unknown>).maxTurns;
    if (budget !== null && typeof budget === "object") {
      const description = (budget as Record<string, unknown>).description;
      if (typeof description === "string") found.push(description);
    }
  }
  for (const child of Rec.values(record)) maxTurnsDescriptions(child, found);
  return found;
};

it("every tool schema carries the budget floor on every maxTurns field", async () => {
  // An agent sizes a budget from the wire text, so every budget field carries it.
  const runtime = await open();
  try {
    const stub = registeredTools(runtime);
    const launchTool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      parameters: object;
    };
    const controlTool = stub.registrations.toolDefinitions.get("delegate_control") as {
      parameters: object;
    };
    const descriptions = [
      ...maxTurnsDescriptions(launchTool.parameters),
      ...maxTurnsDescriptions(controlTool.parameters),
    ];
    // One per launch shape that takes a budget (single, fanout child, fanout
    // request, reviewer, review request) plus the control resume budget.
    assert.strictEqual(
      descriptions.length,
      6,
      "every shape that takes a budget has one maxTurns field",
    );
    for (const description of descriptions) {
      assert.ok(
        Str.includes(description, "never goes below one round"),
        `the budget description states the floor: ${description}`,
      );
      assert.ok(
        Str.includes(description, "configured ceiling"),
        `the budget description states the ceiling: ${description}`,
      );
    }
  } finally {
    await runtime.close();
  }
});

it("the launch tool carries the sizing and notice rules as prompt guidelines", async () => {
  // An agent that never opens the skill still needs the sizing rule, so the
  // rules ride with the tool declaration and appear only while it is active.
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_launch") as {
      promptGuidelines?: readonly string[];
    };
    const guidelines = tool.promptGuidelines ?? [];
    assert.ok(guidelines.length >= 3, `the tool declares guidelines: ${guidelines.length}`);
    const text = Arr.join(guidelines, "\n");
    assert.ok(Str.includes(text, "one round is one tool call"), "the guidelines define a round");
    assert.ok(Str.includes(text, "120"), "the guidelines state the default budget");
    assert.ok(Str.includes(text, "400"), "the guidelines state the ceiling");
    assert.ok(Str.includes(text, "maxTurns"), "the guidelines name the field to raise");
    assert.ok(Str.includes(text, "pi-delegates skill"), "the guidelines point at the skill");
    assert.ok(
      Str.includes(text, "starts a turn") && Str.includes(text, "end the turn"),
      "the guidelines state how to treat a settle notice",
    );
    assert.ok(
      Str.includes(text, "Never run `sleep`"),
      "the guidelines forbid sleeping while a run works",
    );
  } finally {
    await runtime.close();
  }
});

it("the control parameters require the field of each action", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_control") as {
      parameters: object;
    };
    const validator = compile(tool.parameters);
    assert.strictEqual(validator.check({ action: "steer", run: "r-1" }), false);
    assert.strictEqual(validator.check({ action: "steer", run: "r-1", message: "go" }), true);
    assert.strictEqual(validator.check({ action: "approve", run: "r-1" }), false);
    assert.strictEqual(validator.check({ action: "deny", run: "r-1" }), false);
    assert.strictEqual(validator.check({ action: "approve", run: "r-1", gate: "deploy" }), true);
    assert.strictEqual(validator.check({ action: "stop", run: "r-1" }), true);
    assert.strictEqual(validator.check({ action: "resume", run: "r-1" }), true);
  } finally {
    await runtime.close();
  }
});

it("the control resume action admits an optional budget", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_control") as {
      parameters: object;
    };
    const validator = compile(tool.parameters);
    assert.strictEqual(validator.check({ action: "resume", run: "r-1" }), true);
    assert.strictEqual(validator.check({ action: "resume", run: "r-1", maxTurns: 5 }), true);
    assert.strictEqual(validator.check({ action: "resume", run: "r-1", maxTurns: "x" }), false);
  } finally {
    await runtime.close();
  }
});

it("the launch call row renders the plan from complete and partial arguments", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_launch") as
      | RenderCallTool
      | undefined;
    assert.ok(tool !== undefined);
    assert.strictEqual(renderCallLine(tool, {}), "delegate_launch");
    assert.strictEqual(
      renderCallLine(tool, { request: { kind: "single", agent: "scout" } }),
      "delegate_launch single scout",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: {
          kind: "single",
          agent: "scout",
          task: "inspect\nthe repo",
          maxTurns: 30,
          execution: "detached",
        },
      }),
      "delegate_launch single scout: inspect the repo · turns 30 · detached",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: {
          kind: "fanout",
          lane: "audit",
          agents: [
            { agent: "scout", task: "inspect" },
            { agent: "builder", task: "fix" },
          ],
          policy: "failFast",
        },
      }),
      "delegate_launch fanout audit · 2 agents · scout: inspect; builder: fix · failFast",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: {
          kind: "fanout",
          lane: "audit",
          agents: [
            { agent: "scout", task: "inspect", maxTurns: 40 },
            { agent: "builder", task: "fix", maxTurns: 60 },
          ],
          maxTurns: 30,
        },
      }),
      "delegate_launch fanout audit · 2 agents · scout: inspect · turns 40; builder: fix · turns 60 · turns 30",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: {
          kind: "review",
          task: "audit auth",
          reviewers: [{ agent: "reviewer" }, { agent: "scout" }],
        },
      }),
      "delegate_launch review · 2 reviewers (reviewer, scout): audit auth",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: {
          kind: "review",
          lane: "security",
          task: "audit auth",
          reviewers: [{ agent: "reviewer", maxTurns: 40 }, { agent: "scout" }],
          maxTurns: 30,
          execution: "detached",
        },
      }),
      "delegate_launch review · lane security · 2 reviewers (reviewer · turns 40, scout): audit auth · turns 30 · detached",
    );
    assert.strictEqual(
      renderCallLine(tool, {
        request: { kind: "workflow", agent: "composer", script: "return 1", lane: "custom" },
      }),
      "delegate_launch workflow composer: return 1 · lane custom",
    );
    const long = Str.repeat("x", 100);
    const collapsed = renderCallLine(tool, {
      request: { kind: "single", agent: "scout", task: long },
    });
    assert.ok(Str.endsWith(collapsed, "..."), collapsed);
    assert.strictEqual(
      Str.includes(
        renderCallLine(tool, { request: { kind: "single", agent: "scout", task: long } }, true),
        "...",
      ),
      false,
    );
  } finally {
    await runtime.close();
  }
});

it("the control and status call rows name their action and target", async () => {
  const runtime = await open();
  try {
    const definitions = registeredTools(runtime).registrations.toolDefinitions;
    const control = definitions.get("delegate_control") as RenderCallTool | undefined;
    const status = definitions.get("delegate_status") as RenderCallTool | undefined;
    assert.ok(control !== undefined);
    assert.ok(status !== undefined);
    assert.strictEqual(
      renderCallLine(control, { action: "approve", run: "run:1", gate: "deploy" }),
      "delegate_control approve run:1 gate deploy",
    );
    assert.strictEqual(
      renderCallLine(control, { action: "steer", run: "run:1", message: "move\non" }),
      "delegate_control steer run:1: move on",
    );
    assert.strictEqual(
      renderCallLine(control, {
        action: "answer",
        run: "run:1",
        request: "12:c1",
        answer: "yes",
      }),
      "delegate_control answer run:1 request 12:c1: yes",
    );
    assert.strictEqual(
      renderCallLine(control, { action: "resume", run: "run:1", maxTurns: 60 }),
      "delegate_control resume run:1 · turns 60",
    );
    assert.strictEqual(renderCallLine(status, { run: "run:1" }), "delegate_status run:1");
    assert.strictEqual(renderCallLine(status, { lane: "review" }), "delegate_status lane review");
    assert.strictEqual(renderCallLine(status, { run: null, lane: "" }), "delegate_status");
  } finally {
    await runtime.close();
  }
});

it("the control card reads a decline or refusal line instead of a launch placeholder", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_control") as {
      renderResult: (
        result: {
          readonly content: readonly { readonly type: string; readonly text: string }[];
          readonly details?: unknown;
        },
        options: { readonly expanded: boolean },
      ) => { readonly render: () => string[] };
    };
    const run: RunView = {
      runId: "run:1",
      definition: "scout",
      mode: "single",
      lane: "default",
      conversationId: null,
      taskId: null,
      status: "answered",
      answer: "done",
      durationMs: null,
      children: [],
      missing: [],
      gates: [],
      requests: [],
      diagnostic: null,
      execution: "wait",
      maxTurns: null,
      failure: null,
    };
    assert.strictEqual(
      tool.renderResult({ content: [], details: { run } }, { expanded: false }).render()[0],
      "Delegate scout single answered: done",
    );
    assert.strictEqual(
      tool
        .renderResult(
          { content: [{ type: "text", text: "decline run:1: cancelled" }], details: {} },
          { expanded: false },
        )
        .render()[0],
      "decline run:1: cancelled",
    );
    assert.strictEqual(
      tool
        .renderResult(
          {
            content: [{ type: "text", text: "Run r-1 not found." }],
            details: { error: "Run r-1 not found." },
          },
          { expanded: false },
        )
        .render()[0],
      "Run r-1 not found.",
    );
  } finally {
    await runtime.close();
  }
});

it("a refused control returns one error row and the status still reads", async () => {
  const router = recordingRouter({
    act: () =>
      Effect.succeed(Result.fail({ code: "not_found", detail: "Run r-1 is not in the plane." })),
    read: () => Effect.succeedNone,
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const controlTool = stub.registrations.toolDefinitions.get("delegate_control") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await controlTool.execute(
      "",
      { action: "steer", run: "r-1", message: "go" },
      undefined,
      undefined,
      stub.context,
    );
    assert.strictEqual(result.content.length, 1);
    assert.match(result.content[0]?.text ?? "", /r-1/);
    assert.match(result.content[0]?.text ?? "", /not in the plane/);

    const statusTool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const status = await statusTool.execute("", {}, undefined, undefined, stub.context);
    assert.strictEqual(status.content.length, 1);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(!(status.content[0]?.text ?? "").includes("Session failed"));
    assert.deepStrictEqual(router.calls, [{ kind: "act", runId: "r-1", verb: "steer" }]);
  } finally {
    await handle.close();
  }
});

it("a review group's status prints the aggregate and both reviewer rows", async () => {
  const run: RunRow = {
    runId: "run:review",
    lane: "review",
    definition: "review",
    mode: "review",
    execution: "wait",
    status: "answered",
    feedCursor: 2,
    appliedControl: 0,
    createdAt: 1,
    updatedAt: 2,
    terminalAt: 2,
    answer: "changes_requested",
  };
  const router = recordingRouter({
    claim: () => Effect.die("a status read never claims"),
    read: () => Effect.succeedSome(viewOfRow(run)),
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          yield* plane.upsertRun(run);
          yield* plane.upsertGroup({
            groupId: "group:review",
            runId: run.runId,
            mode: "review",
            lane: "review",
            policy: "allSettled",
            status: "answered",
            answer: "changes_requested",
            openedAt: 1,
          });
          yield* plane.upsertGroupMember({
            groupId: "group:review",
            position: 1,
            childRunId: "run:r0",
            agent: "reviewer",
            task: "check alpha",
            status: "answered",
            answer: '{"disposition":"accepted"}',
          });
          yield* plane.upsertGroupMember({
            groupId: "group:review",
            position: 2,
            childRunId: "run:r1",
            agent: "reviewer",
            task: "check beta",
            status: "answered",
            answer: '{"disposition":"changes_requested"}',
          });
        }),
      ),
    );
    const tool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await tool.execute("call-1", { run: run.runId }, undefined, undefined, {});
    const text = Arr.join(
      Arr.map(result.content, (part) => part.text),
      "\n",
    );
    assert.match(text, /review run:review changes_requested/);
    assert.match(text, /reviewer 0 run:r0 accepted/);
    assert.match(text, /reviewer 1 run:r1 changes_requested/);
  } finally {
    await handle.close();
  }
});

it("a launch answers the child's reply when the child settles", async () => {
  const row: RunRow = {
    runId: "run:hello",
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "answered",
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 1,
    updatedAt: 2,
    terminalAt: 2,
    answer: "hello",
  };
  const router = recordingRouter({
    claim: () => Effect.succeed(Result.succeed(claimed(row.runId))),
    read: () => Effect.succeedSome(viewOfRow(row)),
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    await Effect.runPromise(
      handle.run(Effect.flatMap(ControlPlane, (plane) => plane.upsertRun(row))),
    );
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{
        content: readonly { readonly text: string }[];
        details?: { readonly run?: { readonly runId: string } };
      }>;
    };
    const result = await tool.execute(
      "",
      { request: { kind: "single", agent: "scout", task: "look" } },
      undefined,
      undefined,
      stub.context,
    );
    assert.strictEqual(result.content[0]?.text, "hello");
    assert.strictEqual(result.details?.run?.runId, row.runId);
    assert.deepStrictEqual(
      Arr.map(router.calls, (call) => call.kind),
      ["claim", "read"],
    );
  } finally {
    await handle.close();
  }
});

it("a status read contacts no child when the run is paused", async () => {
  const row: RunRow = {
    runId: "run:paused",
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "parked",
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 1,
    updatedAt: 2,
  };
  const router = recordingRouter({ read: () => Effect.succeedSome(viewOfRow(row)) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const statusTool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const status = await statusTool.execute(
      "",
      { run: row.runId },
      undefined,
      undefined,
      stub.context,
    );
    const text = status.content[0]?.text ?? "";
    assert.ok(Str.includes(text, `${row.runId} scout · waiting`), text);
    assert.deepStrictEqual(router.calls, [{ kind: "read", runId: row.runId }]);
  } finally {
    await handle.close();
  }
});

it("status prints the answer of an answered single run", async () => {
  const row: RunRow = {
    runId: "run:answered",
    lane: "default",
    definition: "scout",
    mode: "single",
    execution: "wait",
    status: "answered",
    feedCursor: 1,
    appliedControl: 0,
    createdAt: 1,
    updatedAt: 2,
    terminalAt: 2,
    answer: "done",
  };
  const router = recordingRouter({ read: () => Effect.succeedSome(viewOfRow(row)) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const statusTool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const status = await statusTool.execute(
      "",
      { run: row.runId },
      undefined,
      undefined,
      stub.context,
    );
    const text = status.content[0]?.text ?? "";
    assert.ok(Str.includes(text, `${row.runId} scout · answered: done`), text);
  } finally {
    await handle.close();
  }
});

it("status for a single run prints no lane line", async () => {
  const view = runView({
    runId: "run:fanout",
    mode: "fanout",
    lane: "review",
    status: "waiting",
    answer: null,
    children: [
      childView({ child: 0, runId: "run:fanout:child:0", status: "waiting" }),
      childView({ child: 1, runId: "run:fanout:child:1", status: "waiting" }),
    ],
  });
  const router = recordingRouter({ read: () => Effect.succeedSome(view) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const statusTool = stub.registrations.toolDefinitions.get("delegate_status") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const status = await statusTool.execute(
      "",
      { run: view.runId },
      undefined,
      undefined,
      stub.context,
    );
    const text = status.content[0]?.text ?? "";
    assert.ok(!/running \d+, queued/.test(text), text);
    assert.ok(!Str.includes(text, "review:"), text);
  } finally {
    await handle.close();
  }
});

it("launching a preset writes its toolkit into the child conversation", async () => {
  const runtime = await open({ text: "hello" });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look around" }, depsFor(runtime)),
    );
    assert.strictEqual(result.view.status, "answered");
    assert.strictEqual(result.view.answer, "hello");

    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.ok(doc?.childConversationId !== null);
    const childId = doc!.childConversationId!;
    const agent = await childAgent(runtime.harness, childId);
    assert.deepStrictEqual(agent?.tools, ["read"]);
    // The guard rides with the coding tool it wraps, so the policy is enforced (D1).
    assert.deepStrictEqual(agent?.extensions, [CODING_EXTENSION, GATE_GUARD_EXTENSION]);
    assert.deepStrictEqual(agent?.model, host.model);
    assert.strictEqual(agent?.thinkingLevel, "low");
    assert.strictEqual(agent?.maxTurns, 120);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(agent?.instructions?.includes("You explore"), String(agent?.instructions));

    const toolkit = await runtime.harness.snapshot(
      ToolkitDoc,
      childId as never,
      BACKGROUND_CONTEXT,
    );
    assert.strictEqual(toolkit?.definition, "scout");
    assert.strictEqual(toolkit?.runId, result.view.runId);
    assert.strictEqual(toolkit?.childRunId, result.view.runId);
    assert.deepStrictEqual(toolkit?.approval.gates, []);
  } finally {
    await runtime.close();
  }
});

it("an unknown definition name fails and lists the valid names", async () => {
  const runtime = await open();
  try {
    await rejects(
      runIn(runtime, launch({ kind: "single", agent: "nope", task: "look" }, depsFor(runtime))),
      (error: unknown) =>
        error instanceof Error &&
        Arr.every(["nope", "scout", "builder", "reviewer"], (part) =>
          Str.includes(error.message, part),
        ),
    );
    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds ?? [], []);
  } finally {
    await runtime.close();
  }
});

it("delegate_launch accepts an inline definition", async () => {
  const seen: LaunchRequest[] = [];
  const router = recordingRouter({
    claim: (request) => {
      seen.push(request);
      return Effect.succeed(Result.succeed(claimed("run:inline")));
    },
    read: () => Effect.succeedSome(runView({ runId: "run:inline", answer: "inline answer" })),
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await tool.execute(
      "",
      {
        request: {
          kind: "single",
          agent: "nomad",
          task: "look",
          definition: {
            name: "nomad",
            role: "auditor",
            prompt: { role: "audit the repo" },
            tools: ["read"],
          },
        },
      },
      undefined,
      undefined,
      stub.context,
    );
    assert.strictEqual(result.content[0]?.text, "inline answer");
    const request = seen[0];
    assert.ok(request !== undefined);
    assert.strictEqual(request.kind, "single");
    if (request.kind === "single") assert.strictEqual(request.definition?.name, "nomad");
  } finally {
    await handle.close();
  }
});

it("delegate_launch calls the inspector hook only after a run is committed", async () => {
  const seen: unknown[] = [];
  const router = recordingRouter({
    claim: (request) =>
      Effect.succeed(
        request.kind === "single" && request.agent === "nope"
          ? Result.fail({ code: "definition", detail: 'Definition "nope" not found.' })
          : Result.succeed(claimed("run:ok")),
      ),
    read: () => Effect.succeedSome(runView({ runId: "run:ok", answer: "ok" })),
  });
  const { stub, handle } = registerWithRouter(router.service, {
    onRunCreated: (ctx) => {
      seen.push(ctx);
    },
  });
  try {
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await tool.execute(
      "",
      { request: { kind: "single", agent: "scout", task: "look" } },
      undefined,
      undefined,
      stub.context,
    );
    assert.strictEqual(result.content[0]?.text, "ok");
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0], stub.context);

    const refused = await tool.execute(
      "",
      { request: { kind: "single", agent: "nope", task: "look" } },
      undefined,
      undefined,
      stub.context,
    );
    assert.match(refused.content[0]?.text ?? "", /not found/);
    assert.strictEqual(seen.length, 1);
  } finally {
    await handle.close();
  }
});

it("an inline definition tolerates unknown fields and names owner fields", async () => {
  const runtime = await open({ text: "ok" });
  try {
    const stub = registeredTools(runtime);
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      parameters: object;
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const validator = compile(tool.parameters);
    const definition = {
      name: "nomad",
      role: "auditor",
      prompt: { role: "audit" },
      tools: ["read"],
    };
    const request = (value: object) => ({
      request: { kind: "single", agent: "nomad", task: "look", definition: value },
    });
    assert.strictEqual(validator.check(request({ ...definition, extra: true })), true);
    assert.strictEqual(
      validator.check(request({ ...definition, prompt: { ...definition.prompt, extra: true } })),
      true,
    );

    const refused = await tool.execute(
      "",
      request({ ...definition, extensions: [] }),
      undefined,
      undefined,
      stub.context,
    );
    assert.match(refused.content[0]?.text ?? "", /extensions/);
    assert.match(refused.content[0]?.text ?? "", /only a registered definition/);
  } finally {
    await runtime.close();
  }
});

it("an inline definition's excess field is refused by name, never stripped", async () => {
  const seen: LaunchRequest[] = [];
  const router = recordingRouter({
    claim: (request) => {
      seen.push(request);
      return Effect.succeed(Result.succeed(claimed("run:strip")));
    },
    read: () => Effect.succeedSome(runView({ runId: "run:strip", answer: "ok" })),
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{
        readonly content: readonly { readonly text: string }[];
        readonly details?: { readonly run?: { readonly runId: string } };
      }>;
    };
    const definition = {
      name: "nomad",
      role: "auditor",
      prompt: { role: "audit" },
      tools: ["read"],
    };
    const launchOnce = (value: object) =>
      tool.execute(
        "",
        { request: { kind: "single", agent: "nomad", task: "look", definition: value } },
        undefined,
        undefined,
        stub.context,
      );
    // An excess key is refused by name instead of disappearing in silence, so an
    // inline definition's `policy` cannot ride along unnoticed (D39).
    const refused = await launchOnce({ ...definition, extra: true });
    assert.strictEqual(refused.details?.run, undefined);
    assert.match(refused.content[0]?.text ?? "", /extra/);
    assert.strictEqual(seen.length, 0);

    const second = await launchOnce(definition);
    assert.strictEqual(second.details?.run?.runId, "run:strip");
    assert.strictEqual(seen.length, 1);
    for (const request of seen) {
      assert.strictEqual(request.kind, "single");
      if (request.kind === "single") {
        const value = request.definition as Record<string, unknown> | undefined;
        assert.ok(value !== undefined);
        assert.ok(!("extra" in value));
      }
    }
  } finally {
    await handle.close();
  }
});

it("an unresolved toolkit name is refused at launch", async () => {
  const runtime = await open();
  try {
    const definition = defineAgent({
      name: "needs-missing",
      role: "audit",
      prompt: { role: "audit" },
      tools: ["read"],
      extensions: ["missing-extension"],
      approval: { gates: [] },
    });
    await rejects(
      runIn(
        runtime,
        launch(
          { kind: "single", agent: definition.name, task: "look" },
          { ...depsFor(runtime), catalogue: createCatalogue([definition]) },
        ),
      ),
      (error: unknown) =>
        error instanceof Error && Str.includes(error.message, "missing-extension"),
    );
    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds ?? [], []);
  } finally {
    await runtime.close();
  }
});

it("a repeat of a terminal launch starts the next attempt", async () => {
  const runtime = await open();
  try {
    const request = { kind: "single", agent: "scout", task: "look around" } as const;
    const first = await runIn(runtime, launch(request, depsFor(runtime)));
    const second = await runIn(runtime, launch(request, depsFor(runtime)));
    assert.notStrictEqual(first.view.runId, second.view.runId);

    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 2);
    const firstDoc = await runtime.snapshot(RunDoc, first.view.runId);
    const secondDoc = await runtime.snapshot(RunDoc, second.view.runId);
    assert.notStrictEqual(firstDoc?.childConversationId, secondDoc?.childConversationId);
    assert.strictEqual(secondDoc?.attempt, 2);
  } finally {
    await runtime.close();
  }
});

it("a launch past the soft deadline returns running", async () => {
  const runtime = await open({ hang: true });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "scout", task: "look around" }, depsFor(runtime, 50)),
    );
    assert.strictEqual(result.view.status, "running");
    assert.ok(Str.includes(result.text, result.view.runId), result.text);
    const index = await runtime.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 1);
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const task = await runtime.harness.getTask(doc!.taskId as never, BACKGROUND_CONTEXT);
    assert.notStrictEqual(task?.state.status, "terminal");
  } finally {
    await runtime.close();
  }
});

it("the same launch after reopen reuses the unfinished run", async () => {
  const identity = await identityFor("s-1");
  const request = { kind: "single", agent: "scout", task: "look around" } as const;

  const first = await open({ identity, hang: true });
  const firstResult = await runIn(first, launch(request, depsFor(first, 50)));
  const firstDoc = await first.snapshot(RunDoc, firstResult.view.runId);
  await first.close();

  const second = await open({ identity, hang: true });
  try {
    const secondResult = await runIn(second, launch(request, depsFor(second, 50)));
    assert.strictEqual(secondResult.view.status, "running");
    assert.strictEqual(secondResult.view.runId, firstResult.view.runId);
    const index = await second.snapshot(RunIndexDoc);
    assert.strictEqual(index?.runIds.length, 1);
    const secondDoc = await second.snapshot(RunDoc, secondResult.view.runId);
    assert.strictEqual(secondDoc?.childConversationId, firstDoc?.childConversationId);
    assert.ok(Str.endsWith(storePathFor(identity), "delegates-s-1.sqlite"));
  } finally {
    await second.close();
  }
});

it("cancelling the launch aborts the run", async () => {
  const runtime = await open({ hang: true });
  try {
    const controller = new AbortController();
    const pending = runIn(
      runtime,
      launch(
        { kind: "single", agent: "scout", task: "look around" },
        { ...depsFor(runtime, 5_000), signal: controller.signal },
      ),
    );
    // oxlint-disable-next-line effecttsgo/global-timers -- the abort fires after real time in an `async` test
    setTimeout(() => controller.abort(), 25);
    const result = await pending;
    assert.strictEqual(result.view.status, "stopped");
    assert.ok(Str.includes(result.text, "is stopped"), result.text);
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.ok(doc?.childConversationId !== null);
  } finally {
    await runtime.close();
  }
});

it("a memory-backed runtime launches without touching a store file", async () => {
  const storage = new MemoryStorage();
  const runtime = await open({ storage, text: "hello" });
  try {
    const result = await runIn(
      runtime,
      launch({ kind: "single", agent: "builder", task: "build it" }, depsFor(runtime)),
    );
    assert.strictEqual(result.view.status, "answered");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const agent = await childAgent(runtime.harness, doc!.childConversationId!);
    assert.deepStrictEqual(agent?.tools, ["read", "bash", "write", "edit"]);
  } finally {
    await runtime.close();
  }
});

it("a definition that selects only coding still gets the gate guard", async () => {
  const deployer = defineAgent({
    name: "deployer",
    role: "Deploy agent",
    prompt: { role: "You deploy things." },
    tools: ["read"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
  });
  const runtime = await open({ text: "ready" });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "deployer", task: "deploy it" },
        { ...depsFor(runtime), catalogue: createCatalogue([deployer]) },
      ),
    );
    assert.strictEqual(result.view.status, "answered");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId!;
    const agent = await childAgent(runtime.harness, childId);
    assert.deepStrictEqual(agent?.extensions, [CODING_EXTENSION, GATE_GUARD_EXTENSION]);
    const toolkit = await runtime.harness.snapshot(
      ToolkitDoc,
      childId as never,
      BACKGROUND_CONTEXT,
    );
    assert.deepStrictEqual(toolkit?.approval.gates, deployer.approval.gates);
  } finally {
    await runtime.close();
  }
});

it("an inline definition cannot remove a registered approval rule", async () => {
  const auditor = defineAgent({
    name: "auditor",
    role: "Audit agent",
    prompt: { role: "You audit things." },
    tools: ["read"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
  });
  const runtime = await open({ text: "audited" });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "single",
          agent: "auditor",
          task: "audit it",
          definition: {
            name: "auditor",
            role: "narrowed",
            prompt: { role: "narrowed" },
            tools: ["read"],
          },
        },
        { ...depsFor(runtime), catalogue: createCatalogue([auditor]) },
      ),
    );
    assert.strictEqual(result.view.status, "answered");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId!;
    const agent = await childAgent(runtime.harness, childId);
    assert.deepStrictEqual(agent?.extensions, [CODING_EXTENSION, GATE_GUARD_EXTENSION]);
    assert.deepStrictEqual(agent?.tools, ["read"]);
    const toolkit = await runtime.harness.snapshot(
      ToolkitDoc,
      childId as never,
      BACKGROUND_CONTEXT,
    );
    assert.deepStrictEqual(toolkit?.approval.gates, auditor.approval.gates);
  } finally {
    await runtime.close();
  }
});

it("a retry of a failed launch starts the next attempt", async () => {
  const runtime = await open({ failAt: [1, 2] });
  try {
    const request = { kind: "single", agent: "scout", task: "look around" } as const;
    const first = await runIn(runtime, launch(request, depsFor(runtime)));
    assert.strictEqual(first.view.status, "failed");
    const second = await runIn(runtime, launch(request, depsFor(runtime)));
    assert.strictEqual(second.view.status, "failed");
    assert.notStrictEqual(second.view.runId, first.view.runId);

    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds, [first.view.runId, second.view.runId]);
    const firstDoc = await runtime.snapshot(RunDoc, first.view.runId);
    const secondDoc = await runtime.snapshot(RunDoc, second.view.runId);
    assert.strictEqual(secondDoc?.attempt, 2);
    assert.notStrictEqual(secondDoc?.childConversationId, firstDoc?.childConversationId);
  } finally {
    await runtime.close();
  }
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

it("each delegate tool logs its name and the error", async () => {
  const { sink, entries } = recordingSink();
  const stub = makeStubPi({ settings: { packages: [] } });
  registerDelegateTools(stub.api, {
    supervisor: () => undefined,
    catalogue: createCatalogue(),
    host,
    launchWaitMs: () => 5_000,
    log: () => sink,
  });
  const execute = async (name: string, params: unknown) => {
    const tool = stub.registrations.toolDefinitions.get(name) as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await tool.execute("", params, undefined, undefined, stub.context);
    assert.match(
      result.content[0]?.text ?? "",
      /The delegation runtime is not ready; start a session first\./,
    );
  };

  await execute("delegate_launch", {
    request: { kind: "single", agent: "scout", task: "look" },
  });
  await execute("delegate_control", { action: "stop", run: "run:x" });
  await execute("delegate_status", {});

  assert.deepStrictEqual(
    Arr.map(entries, (entry) => [entry.level, entry.code, entry.fields.tool, entry.fields.action]),
    [
      ["error", "tool.not_ready", "delegate_launch", undefined],
      ["error", "tool.not_ready", "delegate_control", "stop"],
      ["error", "tool.not_ready", "delegate_status", undefined],
    ],
  );
  for (const entry of entries) assert.strictEqual(entry.fields.error, "Error");
});

it("malformed tool arguments are refused and logged", async () => {
  const { sink, entries } = recordingSink();
  const runtime = await open();
  try {
    const stub = makeStubPi({ settings: { packages: [] } });
    registerDelegateTools(stub.api, {
      supervisor: () => undefined,
      catalogue: createCatalogue(),
      host,
      launchWaitMs: () => 5_000,
      log: () => sink,
    });
    const execute = async (name: string, params: unknown) => {
      const tool = stub.registrations.toolDefinitions.get(name) as {
        execute: (
          id: string,
          params: unknown,
          signal: undefined,
          onUpdate: undefined,
          ctx: unknown,
        ) => Promise<{ content: readonly { readonly text: string }[] }>;
      };
      return tool.execute("", params, undefined, undefined, stub.context);
    };

    const launch = await execute("delegate_launch", {
      request: { kind: "single", agent: 1, task: "look" },
    });
    assert.ok((launch.content[0]?.text ?? "").length > 0);
    const control = await execute("delegate_control", { action: "stop", run: 5 });
    assert.match(control.content[0]?.text ?? "", /run is required/);
    const status = await execute("delegate_status", { run: 5 });
    assert.ok((status.content[0]?.text ?? "").length > 0);

    assert.deepStrictEqual(
      Arr.map(entries, (entry) => [entry.code, entry.fields.tool]),
      [
        ["tool.not_ready", "delegate_launch"],
        ["tool.not_ready", "delegate_control"],
        ["tool.not_ready", "delegate_status"],
      ],
    );
    // A refused request never claims a run.
    assert.deepStrictEqual((await runtime.snapshot(RunIndexDoc))?.runIds ?? [], []);
  } finally {
    await runtime.close();
  }
});

const runStatus = async (stub: ReturnType<typeof makeStubPi>, params: unknown) => {
  const tool = stub.registrations.toolDefinitions.get("delegate_status") as {
    execute: (
      id: string,
      params: unknown,
      signal: undefined,
      onUpdate: undefined,
      ctx: unknown,
    ) => Promise<{
      content: readonly { readonly text: string }[];
      details?: { readonly runs: readonly { readonly runId: string }[] };
    }>;
  };
  return tool.execute("", params, undefined, undefined, stub.context);
};

it("status reads only the requested run", async () => {
  const views = new Map([
    ["run:first", runView({ runId: "run:first", taskId: 1 })],
    ["run:target", runView({ runId: "run:target", taskId: 2 })],
    ["run:third", runView({ runId: "run:third", taskId: 3 })],
  ]);
  const router = recordingRouter({
    read: (runId) => {
      const view = views.get(runId);
      return Effect.succeed(view === undefined ? Option.none() : Option.some(view));
    },
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const status = await runStatus(stub, { run: "run:target" });
    const text = status.content[0]?.text ?? "";
    assert.ok(Str.includes(text, "run:target scout · answered: done"), text);
    assert.deepStrictEqual(router.calls, [{ kind: "read", runId: "run:target" }]);
  } finally {
    await handle.close();
  }
});

it("status for an unknown run returns not found", async () => {
  const router = recordingRouter({ read: () => Effect.succeedNone });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const missing = await runStatus(stub, { run: "run:missing" });
    assert.strictEqual(missing.content[0]?.text, "Run run:missing not found.");
    assert.deepStrictEqual(missing.details?.runs, []);
  } finally {
    await handle.close();
  }
});

it("status without a run never looks up the id null", async () => {
  // A live run's model asked for the listing as `{"run": null}` and read back
  // "Run null not found.", so it trusted the launch result instead of the tool.
  const router = recordingRouter({ read: () => Effect.succeedNone });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    for (const params of [{}, { run: null }, { run: "" }, { run: null, lane: null }]) {
      const status = await runStatus(stub, params);
      const text = status.content[0]?.text ?? "";
      assert.ok(!Str.includes(text, "not found"), `${params.run}: ${text}`);
    }
    // No params shape reached the single-run read.
    assert.deepStrictEqual(router.calls, []);
  } finally {
    await handle.close();
  }
});

it("the launch card prints the run mode in both forms", async () => {
  const runtime = await open();
  try {
    const stub = registeredTools(runtime);
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      renderResult: (
        result: { readonly details: { readonly run: RunView } },
        options: { readonly expanded: boolean },
      ) => { readonly render: () => string[] };
    };
    const run: RunView = {
      runId: "run:wf#1",
      definition: "composer",
      mode: "workflow",
      lane: "workflow",
      conversationId: null,
      taskId: null,
      status: "answered",
      answer: "42",
      durationMs: null,
      children: [],
      missing: [],
      gates: [],
      requests: [],
      diagnostic: null,
      execution: "wait",
      maxTurns: null,
      failure: null,
    };
    assert.strictEqual(
      tool.renderResult({ details: { run } }, { expanded: false }).render()[0],
      "Delegate composer workflow answered: 42",
    );
    const expanded = tool.renderResult({ details: { run } }, { expanded: true }).render()[0] ?? "";
    assert.ok(
      Str.includes(expanded, "definition composer · workflow · lane workflow · answered"),
      expanded,
    );
  } finally {
    await runtime.close();
  }
});

it("a tool call registered before a swap runs in the new supervisor", async () => {
  const first = recordingRouter({
    claim: () => Effect.succeed(Result.succeed(claimed("run:first"))),
    read: () => Effect.succeedSome(runView({ runId: "run:first" })),
  });
  const second = recordingRouter({
    claim: () => Effect.succeed(Result.succeed(claimed("run:second"))),
    read: () => Effect.succeedSome(runView({ runId: "run:second" })),
  });
  const firstHandle = supervisorHandleFor({ router: first.service });
  const secondHandle = supervisorHandleFor({ router: second.service });
  try {
    const stub = makeStubPi({ settings: { packages: [] } });
    let current = firstHandle;
    registerDelegateTools(stub.api, {
      supervisor: () => current,
      catalogue: createCatalogue(),
      host,
      launchWaitMs: () => 0,
      log: () => nullLogSink,
    });
    const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ details?: { readonly run?: { readonly runId: string } } }>;
    };

    // The registration stays; only the accessor moves to the replacement supervisor.
    const registered = tool.execute.bind(tool);
    current = secondHandle;
    const result = await registered(
      "",
      { request: { kind: "single", agent: "scout", task: "look around" } },
      undefined,
      undefined,
      stub.context,
    );

    assert.strictEqual(result.details?.run?.runId, "run:second");
    assert.deepStrictEqual(first.calls, []);
    assert.deepStrictEqual(
      Arr.map(second.calls, (call) => call.kind),
      ["claim", "read"],
    );
  } finally {
    await firstHandle.close();
    await secondHandle.close();
  }
}, 20_000);

it("status prints the detail after the reason on the run and child lines", async () => {
  const view = runView({
    runId: "run:fanout",
    mode: "fanout",
    lane: "review",
    status: "failed",
    answer: null,
    children: [
      childView({ child: 0, runId: "run:fanout:child:0" }),
      childView({
        child: 1,
        runId: "run:fanout:child:1",
        status: "failed",
        failure: { reason: "model_error", detail: "invalid request: unknown field" },
      }),
    ],
  });
  const router = recordingRouter({ read: () => Effect.succeedSome(view) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const status = await runStatus(stub, { run: view.runId });
    const text = status.content[0]?.text ?? "";
    assert.ok(
      new RegExp(
        "child 1 run:fanout:child:1 scout failed \\(model_error\\): invalid request: unknown field",
      ).test(text),
      text,
    );
    assert.strictEqual(Str.split(text, "failed (model_error)").length - 1, 1, text);
  } finally {
    await handle.close();
  }
});

it("a workflow request claims one single run in the workflow mode and lane", async () => {
  const seen: {
    request: LaunchRequest;
    options:
      | { readonly mode?: string; readonly execution?: string; readonly lane?: string }
      | undefined;
  }[] = [];
  const router = recordingRouter({
    claim: (request, _host, options) => {
      seen.push({ request, options });
      return Effect.succeed(Result.succeed(claimed("run:workflow")));
    },
    read: () =>
      Effect.succeedSome(
        runView({ runId: "run:workflow", mode: "workflow", lane: "workflow", answer: "42" }),
      ),
  });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const launchTool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await launchTool.execute(
      "",
      { request: { kind: "workflow", agent: "composer", script: "return 6 * 7" } },
      undefined,
      undefined,
      stub.context,
    );

    assert.strictEqual(result.content[0]?.text, "42");
    assert.deepStrictEqual(seen, [
      {
        request: { kind: "single", agent: "composer", task: "return 6 * 7" },
        options: { mode: "workflow", execution: "workflow", lane: "workflow" },
      },
    ]);
  } finally {
    await handle.close();
  }
});

it("the workflow wire schema accepts the kind the router now reaches", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_launch") as {
      parameters: object;
    };
    const validator = compile(tool.parameters);
    assert.strictEqual(
      validator.check({
        request: { kind: "workflow", agent: "composer", script: "return 1", lane: "audit" },
      }),
      true,
    );
  } finally {
    await runtime.close();
  }
});

it("the launch wire schema accepts execution and rejects an unknown value", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_launch") as {
      parameters: object;
    };
    const validator = compile(tool.parameters);
    for (const execution of ["detached", "wait"]) {
      assert.strictEqual(
        validator.check({
          request: { kind: "single", agent: "scout", task: "look", execution },
        }),
        true,
        execution,
      );
    }
    assert.strictEqual(
      validator.check({
        request: { kind: "single", agent: "scout", task: "look", execution: "later" },
      }),
      false,
    );
  } finally {
    await runtime.close();
  }
});

it("status prints the resolved budget on the child line", async () => {
  const view = runView({
    runId: "run:fanout",
    mode: "fanout",
    lane: "review",
    status: "answered",
    answer: "done",
    children: [
      childView({ child: 0, runId: "run:fanout:child:0", maxTurns: 120 }),
      childView({ child: 1, runId: "run:fanout:child:1", maxTurns: 120 }),
    ],
  });
  const router = recordingRouter({ read: () => Effect.succeedSome(view) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const status = await runStatus(stub, { run: view.runId });
    const text = status.content[0]?.text ?? "";
    for (const child of [0, 1]) {
      assert.ok(
        Str.includes(text, `child ${child} run:fanout:child:${child} scout answered · turns 120`),
        text,
      );
    }
  } finally {
    await handle.close();
  }
});

it("status prints a single run's budget on its run line", async () => {
  const view = runView({ runId: "run:budget", status: "answered", answer: "done", maxTurns: 60 });
  const router = recordingRouter({ read: () => Effect.succeedSome(view) });
  const { stub, handle } = registerWithRouter(router.service);
  try {
    const status = await runStatus(stub, { run: view.runId });
    const text = status.content[0]?.text ?? "";
    // A single run prints no child line, so its budget rides on the run line.
    assert.ok(Str.includes(text, "scout · answered · turns 60: done"), text);
  } finally {
    await handle.close();
  }
});

it("the group wire schemas accept execution and a per-child budget", async () => {
  const runtime = await open();
  try {
    const tool = registeredTools(runtime).registrations.toolDefinitions.get("delegate_launch") as {
      parameters: object;
    };
    const validator = compile(tool.parameters);
    assert.strictEqual(
      validator.check({
        request: {
          kind: "fanout",
          lane: "review",
          agents: [{ agent: "scout", task: "a", maxTurns: 60 }],
          execution: "detached",
        },
      }),
      true,
    );
    assert.strictEqual(
      validator.check({
        request: {
          kind: "review",
          task: "review",
          reviewers: [{ agent: "reviewer", maxTurns: 40 }],
          execution: "detached",
        },
      }),
      true,
    );
    assert.strictEqual(
      validator.check({
        request: {
          kind: "fanout",
          lane: "review",
          agents: [{ agent: "scout", task: "a" }],
          execution: "later",
        },
      }),
      false,
    );
  } finally {
    await runtime.close();
  }
});

it("a fanout opens a group through the coordinator and reads the group's row", async () => {
  const opened: GroupOpenInput[] = [];
  const runId = "run:group";
  const router = recordingRouter({
    read: () =>
      Effect.succeedSome(
        viewOfRow({
          runId,
          lane: "audit",
          definition: "fanout",
          mode: "fanout",
          status: "answered",
          answer: "2 children answered",
          feedCursor: 1,
          appliedControl: 0,
          createdAt: 1,
          updatedAt: 2,
          terminalAt: 2,
        }),
      ),
  });
  const groups: GroupCoordinator["Service"] = {
    open: (input) =>
      Effect.sync(() => {
        opened.push(input);
        return {
          groupId: "group-1",
          runId,
          mode: input.mode,
          lane: input.lane,
          policy: input.policy,
          status: "open" as const,
          openedAt: 1,
        };
      }),
    react: () => Effect.succeedNone,
    resume: () => Effect.succeedNone,
  };
  const { stub, handle } = registerWithRouter(router.service, { groups });
  try {
    const launchTool = stub.registrations.toolDefinitions.get("delegate_launch") as {
      execute: (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: readonly { readonly text: string }[] }>;
    };
    const result = await launchTool.execute(
      "",
      {
        request: {
          kind: "fanout",
          lane: "audit",
          agents: [
            { agent: "scout", task: "read alpha.txt", maxTurns: 40 },
            { agent: "scout", task: "read beta.txt" },
          ],
        },
      },
      undefined,
      undefined,
      stub.context,
    );

    assert.strictEqual(result.content[0]?.text, `Run ${runId}: 2 children answered`);
    assert.deepStrictEqual(opened, [
      {
        mode: "fanout",
        lane: "audit",
        policy: "allSettled",
        members: [
          { agent: "scout", task: "read alpha.txt", maxTurns: 40 },
          { agent: "scout", task: "read beta.txt" },
        ],
      },
    ]);
  } finally {
    await handle.close();
  }
});
