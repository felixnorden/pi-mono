/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { makeTempDir } from "../../test-support/platform.ts";
import { stubHostSource, type StubHostOptions } from "../../test-support/stub-model-source.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { DEFAULTS, type DelegatesConfig } from "../runtime/config.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import { createCatalogue } from "./definitions.ts";
import { launch, type HostDefaults } from "./orchestration/launch.ts";
import { RunDoc } from "./run-records.ts";
import { FAILURE_REASONS, remedyOf } from "./settlement.ts";
import { startRetryObserver } from "../extension/retry-observer.ts";
import { Array as EffectArray } from "effect";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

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
  source: StubHostOptions,
  options: {
    readonly log?: LogSink;
    readonly config?: DelegatesConfig;
  } = {},
): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-settlement-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource(source)),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.config === undefined ? {} : { config: options.config }),
  });
};

const launchScout = (runtime: TestSession, waitMs = 10_000) =>
  runIn(
    runtime,
    launch(
      { kind: "single", agent: "scout", task: "look" },
      { runtime, catalogue: createCatalogue(), host, waitMs },
    ),
  );

it("every failure reason has a remedy and the set is closed", () => {
  assert.strictEqual(FAILURE_REASONS.length, 11);
  const remedies = EffectArray.map(FAILURE_REASONS, remedyOf);
  assert.ok(
    EffectArray.every(remedies, (remedy) => remedy !== undefined),
    jsonText(remedies),
  );
  assert.deepStrictEqual(remedies, [
    "relaunch",
    "fix_config",
    "relaunch",
    "relaunch",
    "relaunch",
    "relaunch",
    "relaunch",
    "relaunch",
    "narrow",
    "narrow",
    "relaunch",
  ]);
});

it("a provider failure persists its reason and canonical detail", async () => {
  const runtime = await open({ failAt: [1], failMessage: "invalid request: no such model field" });
  try {
    const result = await launchScout(runtime);
    assert.strictEqual(result.view.status, "failed");
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.resolution, "failed");
    assert.deepStrictEqual(doc?.failure, {
      reason: "model_error",
      detail: "invalid request: no such model field",
    });
    assert.strictEqual(doc?.settledTaskId, null);
    assert.strictEqual(doc?.retryCount, 0);
  } finally {
    await runtime.close();
  }
});

it("retryable comes from the observed count, not from the text", async () => {
  const recorder = recordingSink();
  const runtime = await open(
    { failAt: [1, 2, 3, 4], failMessage: "429: rate limit exceeded" },
    { log: recorder.sink },
  );
  // The count is the retry observer's evidence, started as the entry starts it.
  const observer = startRetryObserver({ runtime, log: recorder.sink });
  try {
    const result = await launchScout(runtime, 20_000);
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.ok((doc?.retryCount ?? 0) >= 1, String(doc?.retryCount));
    const failures = EffectArray.filter(recorder.entries, (entry) => entry.code === "run.failed");
    assert.strictEqual(failures.length, 1);
    const failure = failures[0];
    assert.strictEqual(failure?.level, "error");
    assert.strictEqual(failure?.fields.reason, "model_error");
    assert.strictEqual(failure?.fields.retryable, true);
    assert.strictEqual(failure?.fields.remedy, "relaunch");
    assert.strictEqual(failure?.fields.detail, "429: rate limit exceeded");
  } finally {
    await observer.close();
    await runtime.close();
  }
}, 30_000);

it("a turn-limit run records the budget text as its detail", async () => {
  const recorder = recordingSink();
  const runtime = await open(
    { toolCall: { name: "read", arguments: { path: "x" } } },
    { log: recorder.sink, config: { ...DEFAULTS, maxTurns: 1, diagnostics: [] } },
  );
  try {
    const result = await launchScout(runtime);
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    assert.strictEqual(doc?.failure?.reason, "turn_limit");
    assert.strictEqual(doc?.failure?.detail, "1 turn");
    const failures = EffectArray.filter(recorder.entries, (entry) => entry.code === "run.failed");
    assert.strictEqual(failures.length, 1);
    assert.strictEqual(failures[0]?.fields.retryable, false);
    assert.strictEqual(failures[0]?.fields.remedy, "narrow");
  } finally {
    await runtime.close();
  }
});

it("a package-native failure keeps its diagnostic text under reason internal", async () => {
  let release = (): void => {};
  // oxlint-disable-next-line effecttsgo/new-promise -- the host double's whole contract is a promise the test releases by hand
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = await open({ text: "slow", hold: () => held });
  try {
    const result = await launchScout(runtime, 0);
    const runId = result.view.runId;
    const { control } = await import("./orchestration/control.ts");
    await runIn(
      runtime,
      control(
        { action: "stop", run: runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    // The child conversation is gone before the settle phase reads it.
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, runId, { definition: "scout", lane: "default" });
      doc.childConversationId = 9_999;
    }, BACKGROUND_CONTEXT);
    release();
    await runIn(
      runtime,
      control(
        { action: "resume", run: runId },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    const doc = await runtime.snapshot(RunDoc, runId);
    assert.strictEqual(doc?.failure?.reason, "internal");
    assert.strictEqual(doc?.failure?.detail, "child conversation is missing");
  } finally {
    await runtime.close();
  }
});

it("the recorder signals a settlement only after its commit landed", async () => {
  const runtime = await open({ text: "ok" });
  const events: string[] = [];
  const seen: Promise<string | null | undefined>[] = [];
  const detach = runtime.settle.on((event) => {
    events.push(event.runId);
    seen.push(runtime.snapshot(RunDoc, event.runId).then((doc) => doc?.resolution));
  });
  try {
    const result = await launchScout(runtime);
    assert.deepStrictEqual(events, [result.view.runId]);
    assert.deepStrictEqual(await Promise.all(seen), ["answered"]);
  } finally {
    detach();
    await runtime.close();
  }
});
