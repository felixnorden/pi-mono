/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { assert, afterEach, it } from "@effect/vitest";
import { jsonText, jsonValue } from "@ftrdotdev/pi-test-kit";
import { join, makeDir, makeTempDir, readText, writeText } from "../../test-support/platform.ts";
import { Array as EffectArray, Effect, Ref, Schema, String as EffectString } from "effect";
import { rejects, throws } from "../../test-support/assertions.ts";
import { GateDoc, GateIndexDoc, gateKey } from "../domain/orchestration/gates.ts";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { waitFor } from "../../test-support/wait.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { DurableBridge, HarnessClosed } from "../runtime/bridge.ts";
import { openReadOnlyRuntime } from "../layers.ts";

import type { LogLevel, LogSink } from "../runtime/log.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import type { StubPi } from "../../test-support/stub-pi.ts";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { createDelegatesExtension } from "./entry.ts";
import { ACTIVATION_ENTRY } from "./inspector-command.ts";
import type { SessionView } from "../domain/view.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { defineAgent } from "../domain/definitions.ts";
import { CODING_EXTENSION } from "../domain/names.ts";
import { openTestSession } from "../../test-support/seams.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import { handleFor } from "../../test-support/session-handle.ts";
import { UsageDoc } from "@earendil-works/pi-durable";

/** A scratch agent directory, so a session start never scans the developer's `~/.pi/agent`. */
const tempAgentDir = (): Promise<string> => makeTempDir("delegates-agent-");

it("a first-start conflict registers only the commands", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    activeTools: ["read", "delegate_launch", "delegate_control", "delegate_status", "bash"],
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  let opened = 0;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: () => {
      opened += 1;
    },
  })(stub.api);

  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  assert.deepStrictEqual(stub.registrations.tools, []);
  assert.deepStrictEqual(stub.registrations.commands, [
    "delegates",
    "delegates:list",
    "delegates:answer",
  ]);
  assert.ok(stub.registrations.handlers.has("before_agent_start"));
  assert.deepStrictEqual(stub.activeTools, ["read", "bash"]);
  assert.strictEqual(stub.calls.setActiveTools, 1);
  assert.strictEqual(stub.notices.length, 1);
  assert.strictEqual(stub.notices[0]?.severity, "error");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(stub.notices[0]?.message.includes("pi remove npm:pi-subagents"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(stub.notices[0]?.message.includes("resume"));
  assert.strictEqual(opened, 0);
  await stub.fire("before_agent_start", { type: "before_agent_start", prompt: "hello" });
  assert.strictEqual(stub.notices.length, 1);
});

it("a conflict that registers after the start is refused before the first turn", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(stub.registrations.tools.includes("delegate_launch"));

  // A discovered package loads after the explicit extension, so its tools land late.
  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("before_agent_start", { type: "before_agent_start", prompt: "hello" });

  assert.ok(!stub.activeTools.includes("delegate_launch"));
  assert.strictEqual(stub.notices.length, 1);
  assert.strictEqual(stub.notices[0]?.severity, "error");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(stub.notices[0]?.message.includes("pi remove npm:pi-subagents"));
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a later start re-filters without a second notice", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    activeTools: ["read", "delegate_launch"],
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  stub.restoreRegisteredTools();
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(stub.calls.setActiveTools, 2);
  assert.strictEqual(stub.notices.length, 1);
  assert.deepStrictEqual(stub.registrations.tools, []);
});

it("a clear verdict after a refusal changes nothing", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  let opened = 0;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: () => {
      opened += 1;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  stub.setTools([]);
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(opened, 0);
  assert.deepStrictEqual(stub.registrations.tools, []);
  assert.strictEqual(stub.notices.length, 1);
});

it("a clear session registers and opens the runtime", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const runtimes: SessionRuntime[] = [];
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      if (current !== undefined) runtimes.push(current);
    },
  })(stub.api);
  try {
    await stub.fire("session_start", { type: "session_start", reason: "startup" });
    assert.deepStrictEqual([...stub.registrations.tools].sort(), [
      "delegate_control",
      "delegate_launch",
      "delegate_status",
    ]);
    assert.ok(stub.registrations.handlers.has("before_agent_start"));
    assert.strictEqual(runtimes.length, 1);
    assert.deepStrictEqual(stub.activeTools, []);
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

it("a clear start activates the tools it registers", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    activeTools: ["read", "bash"],
    activateOnRegister: true,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  try {
    await stub.fire("session_start", { type: "session_start", reason: "startup" });
    assert.deepStrictEqual(stub.activeTools, [
      "read",
      "bash",
      "delegate_launch",
      "delegate_control",
      "delegate_status",
    ]);
    assert.strictEqual(stub.calls.setActiveTools, 0);
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

it("a start reports a stored terminal run's usage through the host", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const agentDir = await tempAgentDir();
  const identity = { sessionId: "s-usage", sessionDir, cwd: sessionDir, agentDir };
  const seed = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    await seed.run((context) =>
      seed.harness.commit(async (tx) => {
        const index = await tx.doc(RunIndexDoc);
        index.runIds.push("r#1");
        const run = await tx.doc(RunDoc, "r#1", { definition: "scout", lane: "default" });
        run.childConversationId = seed.root.id;
        run.taskId = 7;
        run.resolution = "answered";
        const ledger = await tx.doc(UsageDoc, seed.root.id);
        ledger.models["stub/stub-1"] = {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 1,
          totalTokens: 18,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.02, cacheWrite: 0.01, total: 0.33 },
        };
      }, context),
    );
  } finally {
    await seed.close();
  }

  const stub = makeStubPi({
    sessionId: identity.sessionId,
    sessionDir,
    cwd: sessionDir,
    settings: { packages: [] },
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir })(stub.api);
  try {
    await stub.fire("session_start", { type: "session_start", reason: "startup" });
    await waitFor(
      () => stub.usageRecords.length === 1,
      "the entry reported the stored run's usage",
    );
    assert.strictEqual(stub.usageRecords[0]?.kind, "subagent");
    assert.strictEqual(stub.usageRecords[0]?.provider, "stub");
    assert.strictEqual(stub.usageRecords[0]?.model, "stub-1");
    assert.strictEqual(stub.usageRecords[0]?.usage.input, 10);
    assert.strictEqual(stub.usageRecords[0]?.note, "scout");
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

it("print mode gets the message on stderr", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    mode: "print",
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  const writes: string[] = [];
  const stderr = process.stderr;
  const original = stderr.write.bind(stderr);
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await stub.fire("session_start", { type: "session_start", reason: "startup" });
  } finally {
    stderr.write = original;
  }
  assert.strictEqual(writes.length, 1);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(writes[0]?.includes("pi remove npm:pi-subagents"), writes[0] ?? "");
  // One stderr line, not the two lines the TUI notice uses.
  assert.strictEqual(
    EffectString.includes(EffectString.replace(writes[0] ?? "", /\n$/, ""), "\n"),
    false,
  );
});

it("a refusal writes one log line", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  const entries = EffectArray.map(
    EffectString.split(EffectString.trim(await readText(join(sessionDir, "delegates.log"))), "\n"),
    (line) => jsonValue(line) as { code: string; conflict?: string; removed?: string },
  );
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0]?.code, "coexistence.revoked");
  assert.strictEqual(entries[0]?.conflict, "pi-subagents");
  assert.ok(!("removed" in (entries[0] ?? {})));
});

it("a reload reports again", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const factory = createDelegatesExtension({ agentDir: await tempAgentDir() });
  const first = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  factory(first.api);
  await first.fire("session_start", { type: "session_start", reason: "startup" });

  const second = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    tools: [{ name: "delegate_launch", source: "npm:pi-subagents" }],
  });
  factory(second.api);
  await second.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(first.notices.length, 1);
  assert.strictEqual(second.notices.length, 1);
});

it("a model or thinking-level switch updates the host", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  let current: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (runtime) => {
      current = runtime;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  try {
    const base = stub.context as Record<string, unknown>;
    const model = { provider: "stub", id: "stub-2" };
    const switched = { ...base, model, thinkingLevel: "high" };
    await stub.fire(
      "model_select",
      { type: "model_select", model, previousModel: undefined, source: "user" },
      switched,
    );
    assert.deepStrictEqual(current?.host(), {
      model: { provider: "stub", modelId: "stub-2" },
      thinkingLevel: "high",
    });

    await stub.fire(
      "thinking_level_select",
      { type: "thinking_level_select", level: "low", previousLevel: "high" },
      { ...switched, thinkingLevel: "low" },
    );
    assert.strictEqual(current?.host().thinkingLevel, "low");
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

it("an installed but disabled pi-subagents does not block", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: ["npm:pi-subagents"] },
    commands: [{ name: "skill:pi-subagents", source: "npm:pi-subagents", kind: "skill" }],
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension()(stub.api);

  // The package stays in the settings, but -ne loads no extension, so it
  // contributes no tool or command. The guard must not treat it as enabled.
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.deepStrictEqual([...stub.registrations.tools].sort(), [
    "delegate_control",
    "delegate_launch",
    "delegate_status",
  ]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the factory reads no host action while the extension loads", () => {
  const stub = makeStubPi({ settings: { packages: [] } });
  assert.doesNotThrow(() => createDelegatesExtension()(stub.api));
  throws(
    () => stub.api.getSettings(),
    (error: unknown) =>
      error instanceof Error && EffectString.includes(error.message, "during extension loading"),
  );
});

it("the first session start registers the command when clear", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  assert.deepStrictEqual(stub.registrations.commands, []);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.deepStrictEqual(stub.registrations.commands, [
    "delegates",
    "delegates:list",
    "delegates:answer",
    "delegates:overlay",
  ]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the delegates command lists each agent's tools and gates", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
    mode: "rpc",
  });
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    definitions: [
      defineAgent({
        name: "deployer",
        role: "Deploy agent",
        prompt: { role: "You deploy things." },
        tools: ["bash"],
        extensions: [],
        approval: { gates: [{ name: "deploy", tools: ["bash"] }] },
      }),
    ],
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);
  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.includes(notice, "deployer — Deploy agent — tools: bash"), notice);
  assert.ok(EffectString.includes(notice, "gates: deploy"), notice);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a reload closes the previous runtime before opening the next", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const runtimes: SessionRuntime[] = [];
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      if (current !== undefined) runtimes.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(runtimes.length, 2);
  assert.strictEqual(runtimes[0]?.state.kind, "closed");
  assert.strictEqual(runtimes[1]?.state.kind, "ready");
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a session registers exactly the three delegation tools", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.deepStrictEqual([...stub.registrations.tools].sort(), [
    "delegate_control",
    "delegate_launch",
    "delegate_status",
  ]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("an unverified version note is logged at session start", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    version: { kind: "clear", note: "unverified" },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  const lines = EffectString.split(
    EffectString.trim(await readText(join(sessionDir, "delegates.log"))),
    "\n",
  );
  const entries = EffectArray.map(
    lines,
    (line) => jsonValue(line) as { code: string; level: string },
  );
  const notes = EffectArray.filter(entries, (entry) => entry.code === "version.unverified");
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0]?.level, "warn");
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the delegates command logs a viewer failure and still prints the registry", async () => {
  const stub = makeStubPi({ settings: { packages: [] }, mode: "rpc" });
  const entries: { level: LogLevel; code: string }[] = [];
  const sink: LogSink = {
    write: (level, code) => {
      entries.push({ level, code });
    },
  };
  const failing = {
    snapshot: () => Promise.reject(new Error("viewer gone")),
  } as unknown as SessionRuntime;
  registerDelegatesCommand(stub.api, {
    definitions: [
      defineAgent({
        name: "deployer",
        role: "Deploy agent",
        prompt: { role: "You deploy things." },
        tools: ["bash"],
        extensions: [],
        approval: { gates: [{ name: "deploy", tools: ["bash"] }] },
      }),
    ],
    session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(failing)),
    log: () => sink,
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.includes(notice, "deployer — Deploy agent"), notice);
  assert.deepStrictEqual(entries, [{ level: "warn", code: "command.viewer_failed" }]);
});

let cleanStub: StubPi | undefined;

const stubForSession = async (mode: "tui" | "rpc" = "tui"): Promise<StubPi> => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
    mode,
  });
  cleanStub = stub;
  return stub;
};

const sessionDirOf = (stub: StubPi): string =>
  (
    stub.context as { sessionManager: { getSessionDir: () => string } }
  ).sessionManager.getSessionDir();

// A failed assertion must not leave an activation or an open runtime for the next test.
afterEach(async () => {
  const stub = cleanStub;
  cleanStub = undefined;
  if (stub !== undefined) await stub.fire("session_shutdown", { type: "session_shutdown" });
});

const liveView = (): SessionView => ({
  runs: [
    {
      runId: "run:a",
      definition: "fanout",
      mode: "fanout",
      lane: "default",
      conversationId: 10,
      taskId: null,
      status: "running",
      answer: null,
      durationMs: null,
      children: [
        {
          child: 0,
          runId: "run:a",
          conversationId: 10,
          taskId: null,
          agent: "deployer",
          status: "running",
          answer: null,
          durationMs: null,
          maxTurns: null,
          failure: null,
        },
      ],
      missing: [],
      gates: [],
      requests: [],
      diagnostic: null,
      execution: "wait",
      maxTurns: null,
      failure: null,
    },
  ],
  lanes: [],
  gates: [],
  reviews: [],
  requests: [],
});

const marker = (active: boolean): SessionEntry =>
  ({ type: "custom", customType: ACTIVATION_ENTRY, data: { active } }) as SessionEntry;

const markerEntries = (stub: StubPi): readonly SessionEntry[] =>
  EffectArray.filter(
    stub.entries,
    (entry) => entry.type === "custom" && entry.customType === ACTIVATION_ENTRY,
  );

const inspectorOptions = (fake: ReturnType<typeof fakeObservations>) => ({
  observe: fake,
  view: async () => liveView(),
  now: () => 4_000,
  timers: inspectorClock(),
});

it("an rpc session start restores no surfaces", async () => {
  const stub = await stubForSession("rpc");
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(stub.customCalls.length, 0);
  assert.strictEqual(stub.statusCalls.length, 0);
  assert.strictEqual(fake.attaches.length, 0);
});

it("a session that never opted in writes no footer line", async () => {
  const stub = await stubForSession();
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "new" });

  assert.strictEqual(stub.statusCalls.length, 0);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a resume with the inspector off names the command in the footer", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(false));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "resume" });

  assert.strictEqual(stub.statusCalls.at(-1)?.text, "delegates off · /delegates");
  assert.strictEqual(stub.widgetCalls.length, 0);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("an rpc resume with the inspector off writes no footer line", async () => {
  const stub = await stubForSession("rpc");
  stub.entries.push(marker(false));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "resume" });

  assert.strictEqual(stub.statusCalls.length, 0);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a reload restores the strip through the session_start handler", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(stub.widgetCalls.length, 1);
  assert.strictEqual(typeof stub.widgetCalls[0]?.content, "function");
  assert.ok(fake.attaches.length > 0);
  assert.strictEqual(stub.notices.length, 0);

  await stub.fire("session_shutdown", { type: "session_shutdown" });
  assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
  assert.strictEqual(stub.statusCalls.at(-1)?.text, undefined);
  assert.deepStrictEqual(fake.attached(), []);
  assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
  assert.strictEqual(stub.notices.length, 0);
});

it("a resume restores the strip through the session_start handler", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "resume" });

  assert.strictEqual(typeof stub.widgetCalls.at(-1)?.content, "function");
  assert.ok(fake.attaches.length > 0);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the first delegate launch activates the inspector in a tui session", async () => {
  const stub = await stubForSession();
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.deepStrictEqual(markerEntries(stub), []);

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
        agent: "scout",
        task: "look",
        definition: {
          name: "scout",
          role: "Scout",
          prompt: { role: "look" },
          tools: ["read"],
          model: { provider: "stub", modelId: "stub-1" },
        },
      },
    },
    undefined,
    undefined,
    stub.context,
  );

  assert.deepStrictEqual(
    EffectArray.map(
      markerEntries(stub),
      (entry) => (entry as { data?: { active?: boolean } }).data,
    ),
    [{ active: true }],
    result.content[0]?.text ?? "",
  );
  assert.strictEqual(stub.widgetCalls.length, 1);
  assert.strictEqual(typeof stub.widgetCalls[0]?.content, "function");
  assert.ok(fake.attaches.length > 0);
});

it("a gate alert starts with the session, not the inspector", async () => {
  const stub = await stubForSession();
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    onRuntime: (current) => {
      runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.deepStrictEqual(markerEntries(stub), []);
  assert.ok(runtime !== undefined);

  await runtime.harness.commit(async (tx) => {
    const index = await tx.doc(GateIndexDoc);
    const key = gateKey("run:fan", "deploy");
    const gate = await tx.doc(GateDoc, key, { runId: "run:fan", gate: "deploy" });
    gate.status = "pending";
    gate.requestedAt = 1_000;
    index.keys.push(key);
  }, BACKGROUND_CONTEXT);
  await waitFor(() => stub.notices.length === 1, "the session watcher alerted");
  assert.strictEqual(stub.messages.length, 1);
  assert.strictEqual(stub.widgetCalls.length, 0);
});

it("a new session starts with no surfaces through the handler", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "new" });

  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(stub.customCalls.length, 0);
  assert.strictEqual(fake.attaches.length, 0);
  assert.strictEqual(markerEntries(stub).length, 1);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a fork starts with no surfaces and its reload stays empty", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "fork" });

  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(fake.attaches.length, 0);
  assert.deepStrictEqual(
    EffectArray.map(
      markerEntries(stub),
      (entry) => (entry as { data?: { active?: boolean } }).data,
    ),
    [{ active: true }, { active: false }],
  );

  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(fake.attaches.length, 0);
  assert.strictEqual(markerEntries(stub).length, 2);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a fork outside tui still writes the off marker the resume reads", async () => {
  const stub = await stubForSession("rpc");
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "fork" });

  assert.deepStrictEqual(
    EffectArray.map(
      markerEntries(stub),
      (entry) => (entry as { data?: { active?: boolean } }).data,
    ),
    [{ active: true }, { active: false }],
  );
  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(stub.statusCalls.length, 0);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a branch switch follows the marker through the session_tree handler", async () => {
  const stub = await stubForSession();
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.strictEqual(stub.widgetCalls.length, 0);

  stub.entries.push(marker(true));
  await stub.fire("session_tree", { type: "session_tree" });
  assert.strictEqual(typeof stub.widgetCalls.at(-1)?.content, "function");
  const attaches = fake.attaches.length;
  assert.ok(attaches > 0);

  // An active marker while the owner is live changes nothing.
  await stub.fire("session_tree", { type: "session_tree" });
  assert.strictEqual(stub.widgetCalls.length, 1);
  assert.strictEqual(fake.attaches.length, attaches);

  stub.entries.push(marker(false));
  await stub.fire("session_tree", { type: "session_tree" });
  assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
  assert.strictEqual(fake.detaches.length, attaches);

  stub.entries.push(marker(true));
  await stub.fire("session_tree", { type: "session_tree" });
  assert.strictEqual(
    EffectArray.filter(stub.widgetCalls, (call) => call.content !== undefined).length,
    2,
  );
  assert.strictEqual(fake.attaches.length, attaches * 2);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a second session_start without a shutdown replaces the activation", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  const attaches = fake.attaches.length;
  assert.ok(attaches > 0);

  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(fake.detaches.length, attaches);
  assert.strictEqual(fake.attaches.length, attaches * 2);
  assert.strictEqual(
    EffectArray.filter(stub.widgetCalls, (call) => call.content !== undefined).length,
    2,
  );
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("session shutdown removes the strip, writes no notice and detaches once", async () => {
  const stub = await stubForSession();
  stub.entries.push(marker(true));
  const fake = fakeObservations();
  createDelegatesExtension({ inspector: inspectorOptions(fake) })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  const attaches = fake.attaches.length;

  await stub.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
  assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
  assert.strictEqual(stub.notices.length, 0);
  assert.strictEqual(fake.detaches.length, attaches);
  assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
});

it("a late conflict withdraws the tools and closes the runtime", async () => {
  const stub = await stubForSession();
  const delivered: Array<SessionRuntime | undefined> = [];
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      delivered.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  const first = delivered.at(-1);
  assert.ok(first !== undefined);
  stub.activeTools.push("delegate_launch", "delegate_control", "delegate_status");

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(delivered.at(-1), undefined);
  assert.strictEqual(first.state.kind, "closed");
  assert.deepStrictEqual(stub.activeTools, []);
  assert.strictEqual(stub.notices.length, 1);
  assert.strictEqual(
    EffectArray.filter(stub.registrations.commands, (name) => name === "delegates").length,
    1,
  );
});

it("the notice precedes the close", async () => {
  const stub = await stubForSession();
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      if (current !== undefined) runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(runtime !== undefined);

  // The harness close is the graph's finalizer, preceded by the notice count it observes.
  const harness = runtime.harness as {
    close: (context: typeof BACKGROUND_CONTEXT) => Promise<void>;
  };
  const original = harness.close.bind(runtime.harness);
  let noticesAtClose = -1;
  harness.close = async (context) => {
    noticesAtClose = stub.notices.length;
    await original(context);
  };

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(noticesAtClose, 1);
});

it("the inspector and the gate alerts stop", async () => {
  const stub = await stubForSession();
  const fake = fakeObservations();
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    inspector: inspectorOptions(fake),
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  const toggle = stub.registrations.commandHandlers.get("delegates");
  assert.ok(toggle !== undefined);
  await toggle("", stub.context);
  assert.strictEqual(stub.widgetCalls.length, 1);
  assert.ok(fake.attaches.length > 0);

  stub.addTool({ name: "delegate_control", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
  assert.deepStrictEqual(fake.attached(), []);

  // A gate appended after the refusal must not alert: the watcher stopped with the runtime.
  const sessionDir = sessionDirOf(stub);
  const second = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    await second.harness.commit(async (tx) => {
      const index = await tx.doc(GateIndexDoc);
      const key = gateKey("run:fan", "deploy");
      const gate = await tx.doc(GateDoc, key, { runId: "run:fan", gate: "deploy" });
      gate.status = "pending";
      gate.requestedAt = 1_000;
      index.keys.push(key);
    }, BACKGROUND_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.strictEqual(stub.messages.length, 0);
    assert.strictEqual(stub.notices.length, 1);
  } finally {
    await second.close();
  }
});

it("a close that never settles does not block the start", async () => {
  const stub = await stubForSession();
  const delivered: Array<SessionRuntime | undefined> = [];
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    revocationCloseMs: 5,
    onRuntime: (current) => {
      delivered.push(current);
      if (current !== undefined) runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(runtime !== undefined);

  // A close that outlives the bound: the harness close settles only when the test releases it.
  const harness = runtime.harness as {
    close: (context: typeof BACKGROUND_CONTEXT) => Promise<void>;
  };
  let release: () => void = () => {};
  const hanging = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.close = () => hanging;

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  // The start was not blocked; release the close so the shutdown drain terminates.
  release();
  await stub.fire("session_shutdown", { type: "session_shutdown" });

  const entries = EffectArray.map(
    EffectString.split(
      EffectString.trim(await readText(join(sessionDirOf(stub), "delegates.log"))),
      "\n",
    ),
    (line) => jsonValue(line) as { code: string },
  );
  assert.ok(
    EffectArray.some(entries, (entry) => entry.code === "revocation.close_timeout"),
    jsonText(entries),
  );

  const filtered = stub.calls.setActiveTools;
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(stub.calls.setActiveTools, filtered + 1);
  // Startup opened one runtime; the refusal and the shutdown each reported none.
  assert.strictEqual(delivered.length, 3);
  assert.strictEqual(delivered[1], undefined);
  assert.strictEqual(delivered[2], undefined);
});

it("the prompt section is present before the refusal and absent after", async () => {
  const stub = await stubForSession();
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });

  const before = {
    systemPromptOptions: {
      selectedTools: ["delegate_launch"],
      sections: {} as Record<string, string>,
    },
  };
  await stub.fire("before_agent_start", before);
  assert.ok(
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    before.systemPromptOptions.sections.delegates?.startsWith("Delegates (call delegate_launch):"),
    before.systemPromptOptions.sections.delegates ?? "",
  );

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  const after = {
    systemPromptOptions: {
      selectedTools: ["delegate_launch"],
      sections: {} as Record<string, string>,
    },
  };
  await stub.fire("before_agent_start", after);
  assert.ok(!("delegates" in after.systemPromptOptions.sections));
});

it("a later turn still omits the section", async () => {
  const stub = await stubForSession();
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  for (let turn = 0; turn < 2; turn += 1) {
    const event = {
      systemPromptOptions: {
        selectedTools: ["delegate_launch"],
        sections: {} as Record<string, string>,
      },
    };
    await stub.fire("before_agent_start", event);
    assert.ok(!("delegates" in event.systemPromptOptions.sections));
  }
});

it("every later start re-filters", async () => {
  const stub = await stubForSession();
  const delivered: Array<SessionRuntime | undefined> = [];
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      delivered.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  stub.activeTools.push("delegate_launch", "delegate_control", "delegate_status");

  stub.addTool({ name: "delegate_status", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  const afterRefusal = stub.calls.setActiveTools;
  assert.ok(afterRefusal > 0);

  stub.restoreRegisteredTools();
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(stub.calls.setActiveTools, afterRefusal + 2);
  assert.strictEqual(stub.notices.length, 1);
  assert.strictEqual(delivered.length, 2);
  assert.strictEqual(delivered[1], undefined);
});

it("committed runs stay readable", async () => {
  const stub = await stubForSession();
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    onRuntime: (current) => {
      if (current !== undefined) runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(runtime !== undefined);
  const storePath = runtime.storePath;

  // Launch one run through the registered tool, as a live session does.
  const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
    execute: (
      id: string,
      params: unknown,
      signal: undefined,
      onUpdate: undefined,
      ctx: unknown,
    ) => Promise<{ content: readonly { readonly text: string }[] }>;
  };
  await tool.execute(
    "",
    {
      request: {
        kind: "single",
        agent: "scout",
        task: "look",
        definition: {
          name: "scout",
          role: "Scout",
          prompt: { role: "look" },
          tools: ["read"],
          model: { provider: "stub", modelId: "stub-1" },
        },
      },
    },
    undefined,
    undefined,
    stub.context,
  );
  const written = await runtime.snapshot(RunIndexDoc);
  const runId = written?.runIds.at(-1);
  assert.ok(runId !== undefined);

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  const viewer = await openReadOnlyRuntime({
    storePath,
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const index = await viewer.run(
      Effect.flatMap(DurableHarness, (harness) => harness.snapshot(RunIndexDoc)),
    );
    assert.ok(index?.runIds.includes(runId), jsonText(index?.runIds));
    await rejects(
      viewer.run(
        Effect.flatMap(DurableBridge, (bridge) =>
          Effect.flatMap(DurableHarness, (harness) =>
            bridge.call((context) =>
              harness.commit(async (tx) => {
                const doc = await tx.doc(RunIndexDoc);
                doc.runIds.push("run:forbidden");
              }, context),
            ),
          ),
        ),
      ),
      (error: unknown) => Schema.is(HarnessClosed)(error),
    );
  } finally {
    await viewer.close();
  }
});

it("a close that settles after the bound is retried at shutdown", async () => {
  const stub = await stubForSession();
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    revocationCloseMs: 5,
    onRuntime: (current) => {
      if (current !== undefined) runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(runtime !== undefined);

  // The harness close resolves only after the bound; one close is awaited, never started twice.
  const harness = runtime.harness as {
    close: (context: typeof BACKGROUND_CONTEXT) => Promise<void>;
  };
  const original = harness.close.bind(runtime.harness);
  let closeCalls = 0;
  let settled = false;
  harness.close = async (context) => {
    closeCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    settled = true;
    await original(context);
  };

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  await stub.fire("session_shutdown", { type: "session_shutdown" });

  // The retry re-awaits the same dispose: the drain terminates and the close ran once.
  assert.strictEqual(closeCalls, 1);
  assert.strictEqual(settled, true);
});

it("the catalogue loads Pi's configured skill paths", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const agentDir = await tempAgentDir();
  const extraDir = await makeTempDir("delegates-skills-");
  await makeDir(join(extraDir, "gamma"));
  await writeText(
    join(extraDir, "gamma", "SKILL.md"),
    "---\nname: gamma\ndescription: The gamma skill\n---\n\nGAMMA_BODY\n",
  );
  const stub = makeStubPi({
    settings: { packages: [], skills: [extraDir] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const runtimes: SessionRuntime[] = [];
  createDelegatesExtension({
    agentDir,
    onRuntime: (current) => {
      if (current !== undefined) runtimes.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  try {
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    const names = runtimes[0]?.skills.all().map((skill) => skill.name) ?? [];
    assert.ok(names.includes("gamma"), EffectArray.join(names, ", "));
    assert.ok(names.length === 1, EffectArray.join(names, ", "));
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

it("a close that outlives its bound still closes once when the shutdown drains it", async () => {
  const stub = await stubForSession();
  let runtime: SessionRuntime | undefined;
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    revocationCloseMs: 5,
    onRuntime: (current) => {
      if (current !== undefined) runtime = current;
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(runtime !== undefined);

  // The harness close outlives the bound; the shutdown drain awaits it exactly once.
  const harness = runtime.harness as {
    close: (context: typeof BACKGROUND_CONTEXT) => Promise<void>;
  };
  const original = harness.close.bind(runtime.harness);
  let closes = 0;
  harness.close = async (context) => {
    closes += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await original(context);
  };

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  await stub.fire("session_shutdown", { type: "session_shutdown" });

  assert.strictEqual(closes, 1);
  const entries = EffectArray.map(
    EffectString.split(
      EffectString.trim(await readText(join(sessionDirOf(stub), "delegates.log"))),
      "\n",
    ),
    (line) => jsonValue(line) as { code: string },
  );
  assert.strictEqual(
    EffectArray.filter(entries, (entry) => entry.code === "revocation.close_timeout").length,
    1,
    jsonText(entries),
  );
});

it("a reload swap serves the new runtime when the next tool call runs", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: stubHostSource({ text: "served" }),
  });
  const runtimes: SessionRuntime[] = [];
  createDelegatesExtension({
    agentDir: await tempAgentDir(),
    definitions: [
      defineAgent({
        name: "scout",
        role: "Scout",
        prompt: { role: "You look around." },
        tools: ["bash"],
        extensions: [CODING_EXTENSION],
        approval: { gates: [] },
        model: { provider: "stub", modelId: "stub-1" },
      }),
    ],
    onRuntime: (current) => {
      if (current !== undefined) runtimes.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(runtimes.length, 2);

  const tool = stub.registrations.toolDefinitions.get("delegate_launch") as {
    execute: (
      id: string,
      params: unknown,
      signal: undefined,
      onUpdate: undefined,
      ctx: unknown,
    ) => Promise<{ readonly content: readonly { readonly text: string }[] }>;
  };
  const result = await tool.execute(
    "",
    { request: { kind: "single", agent: "scout", task: "look" } },
    undefined,
    undefined,
    stub.context,
  );

  assert.strictEqual(result.content[0]?.text, "served");
  assert.strictEqual(runtimes[0]?.state.kind, "closed");
  const index = await runtimes[1]?.snapshot(RunIndexDoc);
  assert.strictEqual(index?.runIds.length, 1, jsonText(index));
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});
