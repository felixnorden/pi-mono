/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
import { assert, it } from "@effect/vitest";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, readText } from "../../test-support/platform.ts";
import { Array as EffectArray, Effect, Result, String as EffectString } from "effect";
import { throws } from "../../test-support/assertions.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSupervisorRuntime } from "../layers.ts";
import type { SupervisorRuntime } from "../runtime/supervisor.ts";

import type { LogLevel, LogSink } from "../runtime/log.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import type { StubPi } from "../../test-support/stub-pi.ts";
import { supervisorHandleFor } from "../../test-support/supervisor-handle.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { createDelegatesExtension } from "./entry.ts";
import { defineAgent } from "../domain/definitions.ts";
import type { RunRouter } from "../runtime/router.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import { hostFrom } from "./tools.ts";

/** A scratch agent directory, so a session start never scans the developer's `~/.pi/agent`. */
const tempAgentDir = (): Promise<string> => makeTempDir("delegates-agent-");

/** The identity the entry builds for a stub: the same fields a real host hands it. */
const identityOf = (
  stub: StubPi,
  agentDir: string,
): { sessionId: string; sessionDir: string; cwd: string; agentDir: string } => {
  const ctx = stub.context as {
    readonly sessionManager: {
      readonly getSessionId: () => string;
      readonly getSessionDir: () => string;
    };
    readonly cwd: string;
  };
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionDir: ctx.sessionManager.getSessionDir(),
    cwd: ctx.cwd,
    agentDir,
  };
};

/**
 * A supervisor binds one socket per session, and the next generation of the
 * same session asks for the same path: a second open only succeeds once the
 * previous runtime released it, so this is the close a test can observe.
 */
const socketIsFree = async (identity: {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly cwd: string;
  readonly agentDir: string;
}): Promise<boolean> => {
  try {
    const reopened = await openSupervisorRuntime({ identity });
    await reopened.close();
    return true;
  } catch {
    return false;
  }
};

/** A router double for the command surface; the listing reads the plane, never the router. */
const silentRouter: RunRouter["Service"] = {
  claim: () => Effect.succeed(Result.fail({ code: "unused", detail: "no claim in this test" })),
  read: () => Effect.succeedNone,
  rehydrate: () => Effect.succeedNone,
  act: () => Effect.succeed(Result.fail({ code: "unused", detail: "no act in this test" })),
};

/** The host a launch falls back to when the context names no model. */
const fallbackHost: HostDefaults = {
  model: { provider: "", modelId: "" },
  thinkingLevel: "low",
};

/** The session's JSONL failure log, as the entry writes it. */
const readLog = (sessionDir: string): Promise<string> =>
  readText(join(sessionDir, "delegates.log"));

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
  const runtimes: SupervisorRuntime[] = [];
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
    EffectString.split(EffectString.trim(await readLog(sessionDir)), "\n"),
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

it("a model or thinking-level switch updates the host a launch reads", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  try {
    assert.ok(stub.registrations.handlers.has("model_select"));
    assert.ok(stub.registrations.handlers.has("thinking_level_select"));

    const base = stub.context as Record<string, unknown>;
    const model = { provider: "stub", id: "stub-2" };
    const switched = { ...base, model, thinkingLevel: "high" };
    await stub.fire(
      "model_select",
      { type: "model_select", model, previousModel: undefined, source: "user" },
      switched,
    );
    const lowered = { ...switched, thinkingLevel: "low" };
    await stub.fire(
      "thinking_level_select",
      { type: "thinking_level_select", level: "low", previousLevel: "high" },
      lowered,
    );

    // A launch reads the host from its own context, so the switched context is
    // what the router plans with; the events keep the entry's fallback in step.
    assert.deepStrictEqual(hostFrom(lowered as unknown as ExtensionContext, fallbackHost), {
      model: { provider: "stub", modelId: "stub-2" },
      thinkingLevel: "low",
    });
    // A switch changes no surface: the three tools and the commands stay as they were.
    assert.deepStrictEqual([...stub.registrations.tools].sort(), [
      "delegate_control",
      "delegate_launch",
      "delegate_status",
    ]);
    assert.strictEqual(stub.notices.length, 0);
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
  const agentDir = await tempAgentDir();
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const runtimes: SupervisorRuntime[] = [];
  createDelegatesExtension({
    agentDir,
    onRuntime: (current) => {
      if (current !== undefined) runtimes.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  // The reload asks for the same session socket, so it binds only after the
  // first runtime released it; a still-open graph would refuse the start.
  await stub.fire("session_start", { type: "session_start", reason: "reload" });
  assert.strictEqual(runtimes.length, 2);
  assert.notStrictEqual(runtimes[0], runtimes[1]);
  assert.strictEqual(runtimes[0]?.socketPath, runtimes[1]?.socketPath);
  assert.strictEqual(runtimes[0]?.controlPlanePath, runtimes[1]?.controlPlanePath);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
  assert.strictEqual(await socketIsFree(identityOf(stub, agentDir)), true);
});

it("a session shutdown closes the runtime it opened", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const agentDir = await tempAgentDir();
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const delivered: (SupervisorRuntime | undefined)[] = [];
  createDelegatesExtension({
    agentDir,
    onRuntime: (current) => {
      delivered.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.strictEqual(delivered.length, 1);
  assert.ok(delivered[0] !== undefined);

  await stub.fire("session_shutdown", { type: "session_shutdown" });
  assert.strictEqual(delivered.length, 2);
  assert.strictEqual(delivered[1], undefined);
  assert.strictEqual(await socketIsFree(identityOf(stub, agentDir)), true);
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

  const lines = EffectString.split(EffectString.trim(await readLog(sessionDir)), "\n");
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
  // A closed supervisor is the read that fails: the plane cannot be read again.
  const handle = supervisorHandleFor({ router: silentRouter });
  await handle.close();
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
    supervisor: () => handle,
    log: () => sink,
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.includes(notice, "deployer — Deploy agent"), notice);
  assert.deepStrictEqual(entries, [{ level: "warn", code: "command.viewer_failed" }]);
});

it("a late conflict withdraws the tools and closes the runtime", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const agentDir = await tempAgentDir();
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const delivered: (SupervisorRuntime | undefined)[] = [];
  createDelegatesExtension({
    agentDir,
    onRuntime: (current) => {
      delivered.push(current);
    },
  })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.ok(delivered.at(-1) !== undefined);
  stub.activeTools.push("delegate_launch", "delegate_control", "delegate_status");

  stub.addTool({ name: "delegate_launch", source: "npm:pi-subagents" });
  await stub.fire("session_start", { type: "session_start", reason: "reload" });

  assert.strictEqual(delivered.at(-1), undefined);
  assert.deepStrictEqual(stub.activeTools, []);
  assert.strictEqual(stub.notices.length, 1);
  assert.strictEqual(
    EffectArray.filter(stub.registrations.commands, (name) => name === "delegates").length,
    1,
  );
  // The refusal closed the graph it opened: the session socket is free again.
  assert.strictEqual(await socketIsFree(identityOf(stub, agentDir)), true);
});

it("the prompt section is present before the refusal and absent after", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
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
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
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
  const sessionDir = await makeTempDir("delegates-entry-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
  });
  const delivered: (SupervisorRuntime | undefined)[] = [];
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

it("a start reads Pi's configured skill paths", async () => {
  const sessionDir = await makeTempDir("delegates-entry-");
  const missing = join(await makeTempDir("delegates-skills-"), "missing-root");
  const stub = makeStubPi({
    settings: { packages: [], skills: [missing] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
    mode: "rpc",
  });
  createDelegatesExtension({ agentDir: await tempAgentDir() })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  try {
    const handler = stub.registrations.commandHandlers.get("delegates:list");
    assert.ok(handler !== undefined);
    await handler("", stub.context);
    const notice = stub.notices.at(-1)?.message ?? "";
    // The supervisor scanned the root Pi is configured with, so its read
    // failure names that path; an unwired graph would report nothing.
    assert.ok(EffectString.includes(notice, missing), notice);
    assert.ok(EffectString.includes(notice, "skill."), notice);
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});
