import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../test-support/platform.ts";
import { Array as EffectArray, Ref, Option } from "effect";
import { GateDoc, GateIndexDoc, gateKey } from "../domain/orchestration/gates.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { type SessionRuntime } from "../runtime/session.ts";

import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { makeStubPi, type StubPi } from "../../test-support/stub-pi.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { waitFor } from "../../test-support/wait.ts";
import {
  GATE_ALERT_ENTRY,
  hostFor,
  readGateAlerts,
  runDelegatesCommand,
  teardownInspector,
} from "./inspector-command.ts";
import type { InspectorCommandDeps } from "./inspector-command.ts";
import { startGateAlerts } from "./gate-alerts.ts";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { openTestSession, type TestSession } from "../../test-support/seams.ts";
import type { HandleAccessor } from "../runtime/handle.ts";

const openRuntime = async (log?: LogSink): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-gate-alerts-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const seedGate = async (
  runtime: SessionRuntime,
  input: {
    readonly runId: string;
    readonly gate: string;
    readonly childRunIds?: readonly string[];
  },
): Promise<void> => {
  await runtime.harness.commit(async (tx) => {
    const index = await tx.doc(GateIndexDoc);
    const key = gateKey(input.runId, input.gate);
    const doc = await tx.doc(GateDoc, key, { runId: input.runId, gate: input.gate });
    doc.status = "pending";
    doc.requestedAt = 1_000;
    doc.childRunIds = [...(input.childRunIds ?? [])];
    if (!index.keys.includes(key)) index.keys.push(key);
  }, BACKGROUND_CONTEXT);
};

const seedEmptyIndex = async (runtime: SessionRuntime): Promise<void> => {
  await runtime.harness.commit(async (tx) => {
    await tx.doc(GateIndexDoc);
  }, BACKGROUND_CONTEXT);
};

const start = (stub: StubPi, runtime: SessionRuntime) =>
  startGateAlerts({
    runtime,
    host: hostFor(stub.api, stub.context as ExtensionContext, () => runtime.log),
    shortcut: "ctrl+space",
  });

it("a pending gate alerts while the inspector is off", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  await seedEmptyIndex(runtime);
  const watch = start(stub, runtime);
  try {
    await seedGate(runtime, {
      runId: "run:fan",
      gate: "deploy",
      childRunIds: ["run:fan:child:0"],
    });

    await waitFor(() => stub.notices.length === 1, "the gate warning landed");
    await waitFor(() => stub.messages.length === 1, "the gate message landed");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(stub.notices[0]?.message.includes("gate deploy on run run:fan"));
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(stub.notices[0]?.message.includes("run:fan:child:0"));
    assert.strictEqual(stub.notices[0]?.severity, "warning");
    assert.strictEqual(
      (stub.messages[0]?.message as { readonly customType?: string } | undefined)?.customType,
      "delegates.gate",
    );
    assert.deepStrictEqual(stub.messages[0]?.options, {
      deliverAs: "followUp",
      triggerTurn: true,
    });
  } finally {
    await watch.close();
    await runtime.close();
  }
});

it("closing before the index exists clears the retry", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const watch = start(stub, runtime);
  await watch.close();
  await runtime.close();
  assert.deepStrictEqual(stub.notices, []);
});

it("a gate already pending when the watcher starts alerts once", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  await seedGate(runtime, { runId: "run:fan", gate: "deploy" });
  const watch = start(stub, runtime);
  try {
    await waitFor(() => stub.notices.length === 1, "the existing gate warning landed");
    assert.strictEqual(stub.messages.length, 1);
  } finally {
    await watch.close();
    await runtime.close();
  }
});

it("the watcher attaches after the first gate creates the index", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const watch = start(stub, runtime);
  try {
    await seedGate(runtime, { runId: "run:fan", gate: "deploy" });
    await waitFor(() => stub.notices.length === 1, "the retry attached and alerted", 3_000);
  } finally {
    await watch.close();
    await runtime.close();
  }
});

it("a failed read pass retries and still alerts", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const session = await openRuntime();
  await seedEmptyIndex(session);
  const state = { failures: 0 };
  // The first gate-record read fails; only the retry on the clock can recover it.
  const runtime = new Proxy(session, {
    get(target, property) {
      if (property === "snapshot") {
        return (token: unknown, key?: string) => {
          if (token === GateDoc && key !== undefined && state.failures === 0) {
            state.failures = 1;
            return Promise.reject(new Error("read failed"));
          }
          return (target.snapshot as (doc: unknown, docKey?: string) => Promise<unknown>)(
            token,
            key,
          );
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestSession;
  const watch = start(stub, runtime);
  try {
    await seedGate(runtime, { runId: "run:fan", gate: "deploy" });

    await waitFor(() => stub.notices.length === 1, "the retried pass alerted", 3_000);
    assert.strictEqual(state.failures, 1);
    assert.strictEqual(stub.messages.length, 1);
  } finally {
    await watch.close();
    await session.close();
  }
});

it("a restarted watcher does not repeat an announced gate", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  await seedGate(runtime, { runId: "run:fan", gate: "deploy" });
  const first = start(stub, runtime);
  try {
    await waitFor(() => stub.notices.length === 1, "the first warning landed");
  } finally {
    await first.close();
  }

  const second = start(stub, runtime);
  try {
    // The assertion is about a window of real time: no second notice may arrive.
    // oxlint-disable-next-line effecttsgo/global-timers -- the test asserts a quiet 50 ms window
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(stub.notices.length, 1);
    assert.strictEqual(stub.messages.length, 1);
    assert.deepStrictEqual(
      EffectArray.map(
        EffectArray.filter(
          stub.entries,
          (entry) => entry.type === "custom" && entry.customType === GATE_ALERT_ENTRY,
        ),
        (entry) => (entry as { data?: { gateId?: string } }).data?.gateId,
      ),
      ["gate:run:fan:deploy"],
    );
  } finally {
    await second.close();
    await runtime.close();
  }
});

it("the active inspector does not duplicate the watcher's alert", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  await seedEmptyIndex(runtime);
  const fake = fakeObservations();
  const deps: InspectorCommandDeps = {
    session: Ref.makeUnsafe<HandleAccessor | undefined>(runtime.handle),
    host: (ctx) => hostFor(stub.api, ctx, () => runtime.log),
    shortcut: "ctrl+space",
    inspector: {
      observe: fake,
      view: async () => ({ runs: [], lanes: [], gates: [], requests: [], reviews: [] }),
      now: () => 4_000,
      timers: inspectorClock(),
    },
  };
  const watch = start(stub, runtime);
  try {
    await runDelegatesCommand(deps, stub.context as ExtensionContext);
    await seedGate(runtime, { runId: "run:fan", gate: "deploy" });
    await waitFor(() => stub.notices.length === 1, "the watcher warning landed");
    assert.strictEqual(stub.messages.length, 1);
  } finally {
    await teardownInspector({ markOff: false });
    await watch.close();
    await runtime.close();
  }
});

it("a read that never recovers logs the read error, not the retry wrapper", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  const session = await openRuntime(sink);
  await seedEmptyIndex(session);
  // Every attempt on the gate record fails, so the retry runs out and the
  // watcher logs the failure its pass carried.
  const runtime = new Proxy(session, {
    get(target, property) {
      if (property === "snapshot") {
        return (token: unknown, key?: string) =>
          token === GateDoc && key !== undefined
            ? Promise.reject(new Error("read failed"))
            : (target.snapshot as (doc: unknown, docKey?: string) => Promise<unknown>)(token, key);
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TestSession;
  const watch = start(stub, runtime);
  try {
    await seedGate(runtime, { runId: "run:fan", gate: "deploy" });

    await waitFor(
      () => EffectArray.some(entries, (entry) => entry.code === "inspector.gate_alert_failed"),
      "the failed pass was logged",
      3_000,
    );
    const failure = Option.getOrUndefined(
      EffectArray.findFirst(entries, (entry) => entry.code === "inspector.gate_alert_failed"),
    );
    assert.strictEqual(failure?.level, "warn");
    assert.strictEqual(failure?.fields.error, "Error");
    assert.strictEqual(failure?.fields.detail, "read failed");
    assert.strictEqual(stub.notices.length, 0);
  } finally {
    await watch.close();
    await session.close();
  }
});

it("a rejected agent message is logged without dropping the toast", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  const host = hostFor(stub.api, stub.context as ExtensionContext, () => sink);
  const send = stub.api.sendMessage.bind(stub.api);
  (stub.api as { sendMessage: unknown }).sendMessage = () => {
    throw new Error("agent channel closed");
  };
  try {
    host.notifyGate(
      {
        id: "gate:run:fan:deploy",
        runId: "run:fan",
        gate: "deploy",
        childRunIds: [],
      },
      "ctrl+space",
    );
    assert.strictEqual(stub.notices.length, 1);
    assert.deepStrictEqual(
      EffectArray.map(entries, (entry) => [entry.level, entry.code, entry.fields.surface]),
      [["warn", "inspector.notify_failed", "agent"]],
    );
  } finally {
    (stub.api as { sendMessage: unknown }).sendMessage = send;
    await runtime.close();
  }
});

it("readGateAlerts ignores malformed entries", () => {
  const entries = [
    { type: "custom", customType: GATE_ALERT_ENTRY, data: { gateId: "gate:one" } },
    { type: "custom", customType: GATE_ALERT_ENTRY, data: { gateId: 4 } },
    { type: "label" },
  ] as unknown as readonly SessionEntry[];
  assert.deepStrictEqual([...readGateAlerts(entries)], ["gate:one"]);
});
