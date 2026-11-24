import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { defineAgent } from "../domain/definitions.ts";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import type { SessionView } from "../domain/view.ts";
import { nullLogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSessionRuntime } from "../runtime/session.ts";
import { noticeFor, type RefusedVerdict } from "./revocation.ts";
import { printDelegatesListing, registerDelegatesCommand } from "./commands.ts";

const refused: RefusedVerdict = {
  kind: "refused",
  conflict: "pi-subagents",
  message: "pi-delegates cannot load while pi-subagents is enabled.",
};

const viewWithRun = (runId: string, diagnostic: string | null = null): SessionView => ({
  runs: [
    {
      runId,
      definition: "scout",
      mode: "single",
      lane: "default",
      conversationId: null,
      taskId: null,
      status: "queued",
      answer: null,
      durationMs: null,
      children: [],
      missing: [],
      gates: [],
      diagnostic,
    },
  ],
  lanes: [],
  gates: [],
  reviews: [],
});

it("the delegates command lists each definition's declared skills", async () => {
  const stub = makeStubPi();
  registerDelegatesCommand(stub.api, {
    definitions: [
      defineAgent({
        name: "tester",
        role: "Test agent",
        prompt: { role: "You test." },
        tools: ["read"],
        extensions: [],
        approval: { gates: [] },
        skills: ["alpha", "beta"],
      }),
    ],
    log: () => nullLogSink,
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);
  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(notice.includes("skills: alpha, beta"), notice);
});

it("the listing prints each run's mode except for single", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-command-"));
  const runtime = await openSessionRuntime({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    await runtime.harness.commit(async (tx) => {
      const workflow = await tx.doc(RunDoc, "run:wf", {
        definition: "composer",
        lane: "workflow",
        mode: "workflow",
      });
      workflow.requestedAgent = "composer";
      const single = await tx.doc(RunDoc, "run:one", { definition: "scout", lane: "default" });
      single.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:wf", "run:one");
    }, BACKGROUND_CONTEXT);

    const stub = makeStubPi();
    await printDelegatesListing(stub.context as ExtensionContext, {
      definitions: [],
      runtime: () => runtime,
      log: () => nullLogSink,
    });
    const notice = stub.notices.at(-1)?.message ?? "";
    assert.ok(notice.includes("run:wf composer · workflow · queued"), notice);
    assert.ok(notice.includes("run:one scout · queued"), notice);
    assert.ok(!notice.includes("single"), notice);
  } finally {
    await runtime.close();
  }
});

it("the refused command prints the message and the runs", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(notice.startsWith(refused.message), notice);
  assert.strictEqual(notice.split("\n").at(-1), "run:kept scout · queued");
});

it("the refused listing prints the same run line as the live listing", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept", "why it stopped")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.strictEqual(
    stub.notices.at(-1)?.message.split("\n").at(-1),
    "run:kept scout · queued (why it stopped)",
  );
});

it("a refused listing on a missing store prints the message alone", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(undefined),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.deepStrictEqual(
    stub.notices.map((entry) => entry.message),
    [noticeFor(refused)],
  );
});

it("a refused listing with a failing reader prints the message and one line", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-command-"));
  const stub = makeStubPi({ sessionDir, mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.reject(new Error("the store is gone")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(notice.startsWith(refused.message), notice);
  assert.strictEqual(notice.split("\n").at(-1), "The stored runs could not be read.");
  assert.ok(notice.startsWith(noticeFor(refused)), notice);
  const entries = readFileSync(join(sessionDir, "delegates.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { code: string });
  assert.deepStrictEqual(
    entries.map((entry) => entry.code),
    ["command.viewer_failed"],
  );
});

it("the refused command never toggles the inspector", async () => {
  const stub = makeStubPi({ mode: "tui" });
  let toggled = 0;
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept")),
    inspector: () => {
      toggled += 1;
      return Promise.resolve();
    },
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.strictEqual(toggled, 0);
  assert.ok((stub.notices.at(-1)?.message ?? "").startsWith(refused.message));
});
