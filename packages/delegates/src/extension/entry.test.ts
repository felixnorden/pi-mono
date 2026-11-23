import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { it } from "vitest";
import { HostModelAdapter } from "../runtime/models.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { LogLevel, LogSink } from "../runtime/log.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { createDelegatesExtension } from "./entry.ts";
import { defineAgent } from "../domain/definitions.ts";

/** A scratch agent directory, so a session start never scans the developer's `~/.pi/agent`. */
const tempAgentDir = (): Promise<string> => mkdtemp(join(tmpdir(), "delegates-agent-"));

it("the first session start throws the refusal and registers nothing", async () => {
  const stub = makeStubPi({ settings: { packages: ["npm:pi-subagents"] } });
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
  assert.deepStrictEqual(stub.registrations.commands, ["delegates"]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});

it("the delegates command lists each agent's tools and gates", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-entry-"));
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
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
  const stub = makeStubPi({ settings: { packages: [] } });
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
