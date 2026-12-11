import { assert, it } from "@effect/vitest";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Effect, String as EffectString } from "effect";
import type { GateRow, RequestRow } from "../control/schema.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { inspectorClock, type InspectorClock } from "../../test-support/inspector-clock.ts";
import { GATE_ALERT_ENTRY, hostFor, readGateAlerts } from "./inspector-command.ts";
import {
  GATE_ALERT_POLL_MS,
  startGateAlerts,
  type GateAlertDeps,
  type GateAlertWatch,
} from "./gate-alerts.ts";

/** The supervisor's clock in the fixture: past every deadline a row names below. */
const NOW = 2_000;

const gateRow = (input: Partial<GateRow> = {}): GateRow => ({
  runId: "run:fan",
  gate: "deploy",
  status: "pending",
  requestedAt: 1_000,
  deadline: 5_000,
  ...input,
});

/** The gate ids the session's metadata carries, in append order. */
const gateIds = (entries: SessionEntry[]): (string | undefined)[] =>
  EffectArray.map(
    EffectArray.filter(
      entries,
      (entry) => entry.type === "custom" && entry.customType === GATE_ALERT_ENTRY,
    ),
    (entry) => (entry as { readonly data?: { readonly gateId?: string } }).data?.gateId,
  );

/**
 * One watcher over an in-memory row list: the plane read is a promise over the
 * array, and the injected timer pair is the only thing that makes a pass happen.
 */
const harness = () => {
  const stub = makeStubPi({ mode: "tui" });
  const clock = inspectorClock();
  const logs: { readonly level: LogLevel; readonly code: string; readonly fields: LogFields }[] =
    [];
  const log: LogSink = {
    write: (level, code, fields = {}) => {
      logs.push({ level, code, fields });
    },
  };
  const rows: { readonly gates: GateRow[]; readonly requests: RequestRow[] } = {
    gates: [],
    requests: [],
  };
  const state = { at: NOW };
  const open = (deps: Partial<Pick<GateAlertDeps, "read" | "host">> = {}): GateAlertWatch =>
    startGateAlerts({
      read: deps.read ?? (() => Promise.resolve(rows)),
      host: deps.host ?? hostFor(stub.api, stub.context as ExtensionContext, () => log),
      shortcut: "ctrl+space",
      now: () => state.at,
      log,
      timers: clock,
    });
  return { stub, clock, logs, rows, open };
};

/** One poll of the watcher: the pass, then the next arm. */
const poll = (clock: InspectorClock): Promise<void> => Effect.runPromise(clock.fire);

it("a pending gate posts one notice and one message", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const watch = fixture.open();
  try {
    await poll(fixture.clock);

    assert.strictEqual(fixture.stub.notices.length, 1);
    const line = fixture.stub.notices[0]?.message ?? "";
    assert.ok(EffectString.includes(line, "gate deploy on run run:fan"), line);
    assert.strictEqual(fixture.stub.notices[0]?.severity, "warning");

    assert.strictEqual(fixture.stub.messages.length, 1);
    assert.strictEqual(
      (fixture.stub.messages[0]?.message as { readonly customType?: string } | undefined)
        ?.customType,
      "delegates.gate",
    );
    assert.deepStrictEqual(fixture.stub.messages[0]?.options, {
      deliverAs: "followUp",
      triggerTurn: true,
    });
    // The identity is the row's own key, and the session entry carries it.
    assert.deepStrictEqual(gateIds(fixture.stub.entries), ["gate:run:fan:deploy"]);
  } finally {
    await watch.close();
  }
});

it("the notice names every child the row recorded", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow({ childRunIds: ["run:fan:child:0", "run:fan:child:1"] }));
  const watch = fixture.open();
  try {
    await poll(fixture.clock);

    const line = fixture.stub.notices[0]?.message ?? "";
    // Two children read as a count; the first child id would read as one.
    assert.ok(EffectString.includes(line, "2 children"), line);
  } finally {
    await watch.close();
  }
});

it("a second pass over the same row posts nothing", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const watch = fixture.open();
  try {
    await poll(fixture.clock);
    await poll(fixture.clock);

    assert.strictEqual(fixture.stub.notices.length, 1);
    assert.strictEqual(fixture.stub.messages.length, 1);
    assert.deepStrictEqual(gateIds(fixture.stub.entries), ["gate:run:fan:deploy"]);
  } finally {
    await watch.close();
  }
});

it("a reload seeds the announced set and posts no second alert", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const first = fixture.open();
  await poll(fixture.clock);
  await first.close();

  // The reload builds a second watcher over the same session entries and row.
  const second = fixture.open();
  try {
    await poll(fixture.clock);

    assert.strictEqual(fixture.stub.notices.length, 1);
    assert.strictEqual(fixture.stub.messages.length, 1);
    assert.deepStrictEqual(gateIds(fixture.stub.entries), ["gate:run:fan:deploy"]);
  } finally {
    await second.close();
  }
});

it("a decided or expired row posts nothing", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow({ runId: "run:done", status: "approved" }));
  fixture.rows.gates.push(gateRow({ runId: "run:denied", status: "denied" }));
  // The row's own deadline is the supervisor's: at NOW this one is already expired.
  fixture.rows.gates.push(gateRow({ runId: "run:late", deadline: 1_500 }));
  const watch = fixture.open();
  try {
    await poll(fixture.clock);

    assert.deepStrictEqual(fixture.stub.notices, []);
    assert.deepStrictEqual(fixture.stub.messages, []);
    assert.deepStrictEqual(fixture.stub.entries, []);
  } finally {
    await watch.close();
  }
});

it("a pending row with no deadline still alerts", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow({ runId: "run:open", deadline: 0 }));
  const watch = fixture.open();
  try {
    await poll(fixture.clock);

    assert.strictEqual(fixture.stub.notices.length, 1);
    assert.deepStrictEqual(gateIds(fixture.stub.entries), ["gate:run:open:deploy"]);
  } finally {
    await watch.close();
  }
});

it("a failed read is logged and the next pass still alerts", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const state = { failures: 0 };
  const read = (): Promise<{
    readonly gates: readonly GateRow[];
    readonly requests: readonly RequestRow[];
  }> => {
    if (state.failures === 0) {
      state.failures = 1;
      return Promise.reject(new Error("read failed"));
    }
    return Promise.resolve(fixture.rows);
  };
  const watch = fixture.open({ read });
  try {
    await poll(fixture.clock);
    assert.strictEqual(fixture.stub.notices.length, 0);
    assert.deepStrictEqual(
      EffectArray.map(
        EffectArray.filter(fixture.logs, (entry) => entry.code === "inspector.gate_alert_failed"),
        (entry) => [entry.level, entry.fields.error, entry.fields.detail],
      ),
      [["warn", "Error", "read failed"]],
    );

    await poll(fixture.clock);
    assert.strictEqual(fixture.stub.notices.length, 1);
    assert.deepStrictEqual(gateIds(fixture.stub.entries), ["gate:run:fan:deploy"]);
  } finally {
    await watch.close();
  }
});

it("a refused host call is logged once and the row is not announced again", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const announced: string[] = [];
  const watch = fixture.open({
    host: {
      notifyGate: () => {
        throw new Error("agent channel closed");
      },
      readGateAlerts: () => new Set<string>(),
      appendGateAlert: (id) => {
        announced.push(id);
      },
    },
  });
  try {
    await poll(fixture.clock);
    assert.deepStrictEqual(
      EffectArray.map(fixture.logs, (entry) => [entry.level, entry.code, entry.fields.detail]),
      [["warn", "inspector.gate_alert_failed", "agent channel closed"]],
    );

    await poll(fixture.clock);
    assert.strictEqual(fixture.logs.length, 1);
    assert.deepStrictEqual(announced, []);
  } finally {
    await watch.close();
  }
});

it("closing clears the armed poll", async () => {
  const fixture = harness();
  fixture.rows.gates.push(gateRow());
  const watch = fixture.open();
  assert.deepStrictEqual(fixture.clock.delays, [GATE_ALERT_POLL_MS]);
  assert.strictEqual(fixture.clock.armed, 1);

  await watch.close();
  assert.strictEqual(fixture.clock.armed, 0);

  await poll(fixture.clock);
  assert.deepStrictEqual(fixture.stub.notices, []);
});

it("readGateAlerts ignores malformed entries", () => {
  const entries = [
    { type: "custom", customType: GATE_ALERT_ENTRY, data: { gateId: "gate:one" } },
    { type: "custom", customType: GATE_ALERT_ENTRY, data: { gateId: 4 } },
    { type: "label" },
  ] as unknown as readonly SessionEntry[];
  assert.deepStrictEqual([...readGateAlerts(entries)], ["gate:one"]);
});
