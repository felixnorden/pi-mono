/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Array as EffectArray, String as EffectString } from "effect";
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../test-support/platform.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../domain/definitions.ts";
import { CODING_EXTENSION } from "../domain/names.ts";
import { control } from "../domain/orchestration/control.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { RunDoc } from "../domain/run-records.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import type { Timers } from "../runtime/clock.ts";

import { runInspectorAction } from "./actions.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";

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

interface Recorder {
  readonly timers: Timers;
  readonly delays: number[];
}

/** Real timers with a delay log, so the harness still schedules. */
const recordingTimers = (): Recorder => {
  const delays: number[] = [];
  return {
    delays,
    timers: {
      setTimeout: (callback, ms) => {
        delays.push(ms);
        // oxlint-disable-next-line effecttsgo/global-timers -- the double records the delay, then arms the real timer
        return setTimeout(callback, ms);
      },
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
  };
};

const recordingLog = (): {
  readonly sink: LogSink;
  readonly entries: { level: LogLevel; code: string; fields: LogFields }[];
} => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  return {
    entries,
    sink: {
      write: (level, code, fields = {}) => {
        entries.push({ level, code, fields });
      },
    },
  };
};

const openRuntime = async (clock: Recorder, log?: LogSink): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-actions-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(
      stubHostSource({
        text: "deployed",
        toolCall: { name: "bash", arguments: { command: "echo deploy" } },
      }),
    ),
    storage: new MemoryStorage(),
    timers: clock.timers,
    ...(log === undefined ? {} : { log }),
  });
};

const parkedRun = async (runtime: TestSession): Promise<string> => {
  const result = await runIn(
    runtime,
    launch(
      { kind: "single", agent: "deployer", task: "deploy it" },
      { runtime, catalogue, host, waitMs: 10_000 },
    ),
  );
  return result.view.runId;
};

it("the commit policy arms no settlement wait and returns no view", async () => {
  const clock = recordingTimers();
  const runtime = await openRuntime(clock);
  try {
    const runId = await parkedRun(runtime);
    const result = await runIn(
      runtime,
      control({ action: "stop", run: runId }, { runtime, wait: { policy: "commit" } }),
    );
    assert.ok(!("view" in result));
    assert.ok(
      !clock.delays.includes(4_321),
      EffectArray.join(EffectArray.map(clock.delays, String), ","),
    );
  } finally {
    await runtime.close();
  }
});

it("the settle policy still arms one wait and returns a view", async () => {
  const clock = recordingTimers();
  const runtime = await openRuntime(clock);
  try {
    const runId = await parkedRun(runtime);
    const result = await runIn(
      runtime,
      control(
        { action: "stop", run: runId },
        { runtime, wait: { policy: "settle", waitMs: 4_321 } },
      ),
    );
    assert.ok(
      clock.delays.includes(4_321),
      EffectArray.join(EffectArray.map(clock.delays, String), ","),
    );
    assert.ok(result.view !== undefined);
  } finally {
    await runtime.close();
  }
});

it("a verb that does not apply renders the pinned line and writes nothing", async () => {
  const clock = recordingTimers();
  const runtime = await openRuntime(clock);
  let refreshed = 0;
  try {
    const result = await runInspectorAction({
      runtime,
      target: { rowId: "child:r1", runId: "r1" },
      verb: "approve",
      refresh: async () => {
        refreshed += 1;
      },
    });
    assert.deepStrictEqual(result, {
      ok: false,
      message: "approve does not apply to run r1",
    });
    assert.strictEqual(refreshed, 0);
  } finally {
    await runtime.close();
  }
});

it("an already-decided gate renders the pinned refusal naming gate and run", async () => {
  const clock = recordingTimers();
  const log = recordingLog();
  const runtime = await openRuntime(clock, log.sink);
  let refreshed = 0;
  try {
    const runId = await parkedRun(runtime);
    await runIn(
      runtime,
      control(
        { action: "approve", run: runId, gate: "deploy" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    const result = await runInspectorAction({
      runtime,
      target: { rowId: `gate:${runId}:deploy`, runId, gate: "deploy" },
      verb: "approve",
      refresh: async () => {
        refreshed += 1;
      },
    });
    assert.strictEqual(result.ok, false);
    assert.ok(
      EffectString.startsWith(result.message, `gate deploy on run ${runId}: `),
      result.message,
    );
    assert.strictEqual(refreshed, 0);
    const failures = EffectArray.filter(
      log.entries,
      (entry) => entry.code === "inspector.action_failed",
    );
    assert.strictEqual(failures.length, 1);
    assert.strictEqual(failures[0]?.fields.target, `gate deploy on run ${runId}`);
  } finally {
    await runtime.close();
  }
});

it("a committed action asks for an immediate refresh", async () => {
  const clock = recordingTimers();
  const runtime = await openRuntime(clock);
  const events: string[] = [];
  try {
    const runId = await parkedRun(runtime);
    const result = await runInspectorAction({
      runtime,
      target: { rowId: `child:${runId}`, runId },
      verb: "stop",
      refresh: async () => {
        events.push("refresh");
      },
    });
    events.push("resolved");
    assert.deepStrictEqual(result, { ok: true, message: `stopped run ${runId}` });
    assert.deepStrictEqual(events, ["refresh", "resolved"]);
    const doc = await runtime.snapshot(RunDoc, runId);
    assert.ok(doc !== undefined);
  } finally {
    await runtime.close();
  }
});

it("a refused write names the target and writes no notification", async () => {
  const clock = recordingTimers();
  const runtime = await openRuntime(clock);
  const notices: string[] = [];
  try {
    const result = await runInspectorAction({
      runtime,
      target: { rowId: "child:run-absent", runId: "run-absent" },
      verb: "stop",
      refresh: async () => {
        notices.push("refresh");
      },
    });
    assert.strictEqual(result.ok, false);
    assert.ok(EffectString.startsWith(result.message, "run run-absent: "), result.message);
    assert.deepStrictEqual(notices, []);
  } finally {
    await runtime.close();
  }
});
