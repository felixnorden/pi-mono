import { MemoryStorage } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../../test-support/platform.ts";
import { rejects } from "../../../test-support/assertions.ts";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../definitions.ts";
import { RunIndexDoc } from "../run-records.ts";
import { CODING_EXTENSION } from "../names.ts";
import { control } from "./control.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import type { LogFields, LogLevel, LogSink } from "../../runtime/log.ts";
import { type SessionRuntime } from "../../runtime/session.ts";

import { HostModelMissing, launch, type HostDefaults } from "./launch.ts";
import { openTestSession, type TestSession } from "../../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const catalogue = createCatalogue([deployer]);

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

const open = async (
  log?: LogSink,
  options: {
    readonly hang?: boolean;
    readonly text?: string;
    readonly toolCall?: { readonly name: string; readonly arguments: Record<string, unknown> };
  } = {},
): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-launch-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource(options)),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const deps = (runtime: SessionRuntime, waitMs = 5_000) => ({
  runtime,
  catalogue,
  host,
  waitMs,
});

it("a launch fails before task creation when the host model is empty", async () => {
  const { sink, entries } = recordingSink();
  const runtime = await open(sink);
  try {
    await rejects(
      launch(
        { kind: "single", agent: "scout", task: "look" },
        {
          runtime,
          catalogue,
          host: { model: { provider: "", modelId: "" }, thinkingLevel: "low" },
          waitMs: 5_000,
        },
      ),
      (error: unknown) =>
        error instanceof HostModelMissing &&
        error.message.includes("scout") &&
        error.message.includes("model.provider") &&
        error.message.includes("model.modelId"),
    );

    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds ?? [], []);
    assert.deepStrictEqual(
      entries.map((entry) => entry.code),
      ["launch.host_model_missing"],
    );
    assert.strictEqual(entries[0]?.level, "error");
    assert.strictEqual(entries[0]?.fields.agent, "scout");
  } finally {
    await runtime.close();
  }
});

it("a timeout and a gate are logged with the run id, and settled is not", async () => {
  const timed = recordingSink();
  const slow = await open(timed.sink, { hang: true });
  try {
    const result = await launch({ kind: "single", agent: "scout", task: "slow" }, deps(slow, 50));
    const waits = timed.entries.filter((entry) => entry.code.startsWith("wait."));
    assert.deepStrictEqual(
      waits.map((entry) => [entry.code, entry.fields.runId]),
      [["wait.timeout", result.view.runId]],
    );
  } finally {
    await slow.close();
  }

  const gated = recordingSink();
  const gatedRuntime = await open(gated.sink, {
    text: "deployed",
    toolCall: { name: "bash", arguments: { command: "echo deploy" } },
  });
  try {
    const parked = await launch(
      { kind: "single", agent: "deployer", task: "deploy it" },
      deps(gatedRuntime, 10_000),
    );
    assert.strictEqual(parked.view.status, "waiting");
    const waits = gated.entries.filter((entry) => entry.code.startsWith("wait."));
    assert.deepStrictEqual(
      waits.map((entry) => [entry.code, entry.fields.runId]),
      [["wait.gate", parked.view.runId]],
    );
    await control(
      { action: "approve", run: parked.view.runId, gate: "deploy" },
      { runtime: gatedRuntime, wait: { policy: "settle", waitMs: 10_000 } },
    );
  } finally {
    await gatedRuntime.close();
  }

  const answered = recordingSink();
  const done = await open(answered.sink, { text: "done" });
  try {
    await launch({ kind: "single", agent: "scout", task: "look" }, deps(done));
    assert.deepStrictEqual(
      answered.entries.filter((entry) => entry.code.startsWith("wait.")),
      [],
    );
  } finally {
    await done.close();
  }
}, 20_000);

it("a cancelled launch logs aborted and ends stopped", async () => {
  const { sink, entries } = recordingSink();
  const runtime = await open(sink, { hang: true });
  try {
    const controller = new AbortController();
    const pending = launch(
      { kind: "single", agent: "scout", task: "slow" },
      { ...deps(runtime), signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 25);
    const result = await pending;

    assert.strictEqual(result.view.status, "stopped");
    const waits = entries.filter((entry) => entry.code.startsWith("wait."));
    assert.deepStrictEqual(
      waits.map((entry) => [entry.code, entry.fields.runId]),
      [["wait.aborted", result.view.runId]],
    );
  } finally {
    await runtime.close();
  }
});
