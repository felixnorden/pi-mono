import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { it } from "vitest";
import { HostModelAdapter } from "../runtime/models.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { createDelegatesExtension } from "./entry.ts";
import { defineAgent } from "../domain/definitions.ts";

it("the factory throws the refusal and registers nothing", () => {
  const stub = makeStubPi({ settings: { packages: ["npm:pi-subagents"] } });
  assert.throws(
    () => createDelegatesExtension()(stub.api),
    (error: unknown) =>
      error instanceof Error && error.message.includes("pi remove npm:pi-subagents"),
  );
  assert.deepStrictEqual(stub.registrations.tools, []);
  assert.deepStrictEqual(stub.registrations.commands, []);
  assert.deepStrictEqual(stub.registrations.renderers, []);
  assert.strictEqual(stub.registrations.handlers.size, 0);
});

it("the factory registers the command and the start handler when clear", () => {
  const stub = makeStubPi({ settings: { packages: [] } });
  assert.doesNotThrow(() => createDelegatesExtension()(stub.api));
  assert.deepStrictEqual(stub.registrations.commands, ["delegates"]);
  assert.strictEqual(stub.registrations.handlers.get("session_start")?.length, 1);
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
  createDelegatesExtension()(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  assert.deepStrictEqual([...stub.registrations.tools].sort(), [
    "delegate_control",
    "delegate_launch",
    "delegate_status",
  ]);
  await stub.fire("session_shutdown", { type: "session_shutdown" });
});
