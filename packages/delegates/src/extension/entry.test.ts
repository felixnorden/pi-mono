import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { GateDoc, GateIndexDoc, gateKey } from "../domain/orchestration/gates.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { waitFor } from "../../test-support/wait.ts";
import type { SessionRuntime } from "../runtime/session.ts";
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

/** A scratch agent directory, so a session start never scans the developer's `~/.pi/agent`. */
const tempAgentDir = (): Promise<string> => mkdtemp(join(tmpdir(), "delegates-agent-"));

it("the first session start throws the refusal and registers nothing", async () => {
  const stub = makeStubPi({
    settings: { packages: ["npm:pi-subagents"] },
    tools: [{ name: "subagent", source: "npm:pi-subagents" }],
  });
  assert.doesNotThrow(() => createDelegatesExtension()(stub.api));
  await assert.rejects(
    () => stub.fire("session_start", { type: "session_start", reason: "startup" }),
    (error: unknown) =>
      error instanceof Error && error.message.includes("pi remove npm:pi-subagents"),
  );
  assert.deepStrictEqual(stub.registrations.tools, []);
  assert.deepStrictEqual(stub.registrations.commands, []);
  assert.deepStrictEqual(stub.registrations.renderers, []);
  assert.deepStrictEqual([...stub.registrations.handlers.keys()].sort(), [
    "model_select",
    "session_shutdown",
    "session_start",
    "session_tree",
    "thinking_level_select",
  ]);
});

it("a model or thinking-level switch updates the host", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
  assert.throws(
    () => stub.api.getSettings(),
    (error: unknown) =>
      error instanceof Error && error.message.includes("during extension loading"),
  );
});

it("the first session start registers the command when clear", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
    "delegates:overlay",
  ]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the delegates command lists each agent's tools and gates", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
  assert.ok(notice.includes("deployer — Deploy agent — tools: bash"), notice);
  assert.ok(notice.includes("gates: deploy"), notice);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("a reload closes the previous runtime before opening the next", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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

  const lines = readFileSync(join(sessionDir, "delegates.log"), "utf8").trim().split("\n");
  const entries = lines.map((line) => JSON.parse(line) as { code: string; level: string });
  const notes = entries.filter((entry) => entry.code === "version.unverified");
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
    runtime: () => failing,
    log: () => sink,
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(notice.includes("deployer — Deploy agent"), notice);
  assert.deepStrictEqual(entries, [{ level: "warn", code: "command.viewer_failed" }]);
});

let cleanStub: StubPi | undefined;

const stubForSession = async (mode: "tui" | "rpc" = "tui"): Promise<StubPi> => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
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
        },
      ],
      missing: [],
      gates: [],
      diagnostic: null,
    },
  ],
  lanes: [],
  gates: [],
  reviews: [],
});

const marker = (active: boolean): SessionEntry =>
  ({ type: "custom", customType: ACTIVATION_ENTRY, data: { active } }) as SessionEntry;

const markerEntries = (stub: StubPi): readonly SessionEntry[] =>
  stub.entries.filter((entry) => entry.type === "custom" && entry.customType === ACTIVATION_ENTRY);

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
  assert.strictEqual(fake.attaches.length, 0);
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
    markerEntries(stub).map((entry) => (entry as { data?: { active?: boolean } }).data),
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
    markerEntries(stub).map((entry) => (entry as { data?: { active?: boolean } }).data),
    [{ active: true }, { active: false }],
  );

  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(stub.widgetCalls.length, 0);
  assert.strictEqual(fake.attaches.length, 0);
  assert.strictEqual(markerEntries(stub).length, 2);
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
  assert.strictEqual(stub.widgetCalls.filter((call) => call.content !== undefined).length, 2);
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
  assert.strictEqual(stub.widgetCalls.filter((call) => call.content !== undefined).length, 2);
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

it("the catalogue loads Pi's configured skill paths", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
  const agentDir = await tempAgentDir();
  const extraDir = await mkdtemp(join(tmpdir(), "delegates-skills-"));
  await mkdir(join(extraDir, "gamma"), { recursive: true });
  await writeFile(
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
    const names = runtimes[0]?.skills.all().map((skill) => skill.name) ?? [];
    assert.ok(names.includes("gamma"), names.join(", "));
    assert.ok(names.length === 1, names.join(", "));
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});
