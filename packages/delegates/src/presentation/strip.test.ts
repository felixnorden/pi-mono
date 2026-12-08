import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { SELECTION_MARKER } from "@ftrdotdev/pi-tui";
import type { GateRecord } from "../domain/orchestration/gates.ts";
import {
  laneViews,
  type ChildView,
  type RunStatus,
  type RunView,
  type SessionView,
} from "../domain/view.ts";
import { projectSnapshot } from "./snapshot.ts";
import { makeDelegatesStrip, stripLines } from "./strip.ts";
import { formatElapsed } from "./wording.ts";

const plainTheme = {
  fg: (_color: string, text: string): string => text,
  bg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
  style: (text: string): string => text,
} as unknown as Theme;

const runView = (
  input: Partial<RunView> & { readonly runId: string; readonly status: RunStatus },
): RunView => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
  answer: null,
  durationMs: null,
  children: [],
  missing: [],
  gates: [],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: null,
  failure: null,
  ...input,
});

const childView = (
  input: Partial<ChildView> & { readonly child: number; readonly runId: string },
): ChildView => ({
  conversationId: null,
  taskId: null,
  agent: "scout",
  status: "running",
  answer: null,
  durationMs: null,
  maxTurns: null,
  failure: null,
  ...input,
});

const gateRecord = (input: Partial<GateRecord> & { readonly gate: string }): GateRecord => ({
  runId: "run:one",
  status: "pending",
  tool: "bash",
  taskId: null,
  taskIds: [],
  childRunIds: [],
  requestedAt: 1_000,
  deadline: 0,
  decision: null,
  decidedBy: null,
  reason: null,
  ...input,
});

const snapshotOf = (
  runs: readonly RunView[],
  gates: readonly GateRecord[] = [],
  activity: ReadonlyMap<
    string,
    { tool: string | null; slot: "running" | null; turns: number; at: number }
  > = new Map(),
) => {
  const view: SessionView = { runs, lanes: laneViews(runs), gates, requests: [], reviews: [] };
  return projectSnapshot({ view, activity, now: 100_000, revision: 1 });
};

const fanoutWith = (children: readonly ChildView[], status: RunStatus = "running"): RunView =>
  runView({ runId: "run:fanout", definition: "fanout", status, children });

it("the strip renders the house frame around its content lines", () => {
  const children = [
    childView({ child: 0, runId: "run:deployer", agent: "deployer", conversationId: 1 }),
    childView({ child: 1, runId: "run:scout", agent: "scout", conversationId: 2 }),
  ];
  const snapshot = snapshotOf(
    [fanoutWith(children)],
    [gateRecord({ runId: "run:fanout", gate: "deploy" })],
    new Map([
      ["run:deployer", { tool: "bash", slot: "running" as const, turns: 1, at: 28_000 }],
      ["run:scout", { tool: null, slot: null, turns: 0, at: 28_000 }],
    ]),
  );
  const strip = makeDelegatesStrip({ getSnapshot: () => snapshot, theme: plainTheme });
  const lines = strip.render(80);
  assert.strictEqual(lines.length, 5);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.includes("Delegates"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[1]?.includes("running 2 · gates 1 — ctrl+space"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[2]?.includes("deployer · bash"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[3]?.includes("scout · 1m 12s ago"));
});

it("the counter line names a configured shortcut", () => {
  const snapshot = snapshotOf([fanoutWith([childView({ child: 0, runId: "run:a" })])]);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(stripLines(snapshot, "ctrl+alt+i")[0]?.includes("ctrl+alt+i"));
});

it("a gates-only strip renders one content line, a live-work strip two, a full strip three", () => {
  const gate = gateRecord({ runId: "run:fanout", gate: "deploy" });
  const gatesOnly = snapshotOf([], [gate]);
  assert.strictEqual(stripLines(gatesOnly).length, 1);

  const liveWork = snapshotOf([fanoutWith([childView({ child: 0, runId: "run:a" })])], [gate]);
  assert.strictEqual(stripLines(liveWork).length, 2);

  const full = snapshotOf(
    [
      fanoutWith([
        childView({ child: 0, runId: "run:a", agent: "a" }),
        childView({ child: 1, runId: "run:b", agent: "b" }),
        childView({ child: 2, runId: "run:c", agent: "c", status: "queued" }),
        childView({ child: 3, runId: "run:d", agent: "d", status: "waiting" }),
      ]),
    ],
    [gate],
  );
  const lines = stripLines(full);
  assert.strictEqual(lines.length, 3);
  for (const line of lines) assert.notStrictEqual(line, "");
});

it("the two child lines name the oldest live rows, running before waiting", () => {
  const children = [
    childView({ child: 0, runId: "run:wait-old", agent: "wait-old", status: "waiting" }),
    childView({ child: 1, runId: "run:run-old", agent: "run-old", status: "running" }),
    childView({ child: 2, runId: "run:run-new", agent: "run-new", status: "running" }),
    childView({ child: 3, runId: "run:wait-new", agent: "wait-new", status: "waiting" }),
  ];
  const lines = stripLines(snapshotOf([fanoutWith(children)]));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[1]?.startsWith("run-old · "), lines[1]);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[2]?.startsWith("run-new · "), lines[2]);
  assert.ok(
    !EffectArray.some(lines, (line) => EffectString.includes(line, "wait-old")),
    EffectArray.join(lines, "\n"),
  );
});

it("the counter line names queued work only when non-zero", () => {
  const running = snapshotOf([
    fanoutWith([childView({ child: 0, runId: "run:a", status: "running" })]),
  ]);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(!(stripLines(running)[0]?.includes("queued") ?? false), stripLines(running)[0]);

  const queued = snapshotOf([
    fanoutWith([
      childView({ child: 0, runId: "run:a", status: "running" }),
      childView({ child: 1, runId: "run:b", status: "queued" }),
    ]),
  ]);
  const line = stripLines(queued)[0];
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(line?.includes("queued 1"), line);
});

it("elapsed ages are pinned at seconds, minutes and hours", () => {
  assert.strictEqual(formatElapsed(12_000), "12s");
  assert.strictEqual(formatElapsed(72_000), "1m 12s");
  assert.strictEqual(formatElapsed(3_900_000), "1h 05m");
  const snapshot = snapshotOf([fanoutWith([childView({ child: 0, runId: "run:a" })])]);
  for (const line of stripLines(snapshot)) {
    assert.ok(
      !EffectString.includes(line, "null") && !EffectString.includes(line, "undefined"),
      line,
    );
  }
});

it("more running children than the budget renders the pinned overflow suffix", () => {
  const children = Array.from({ length: 5 }, (_, index) =>
    childView({ child: index, runId: `run:${index}`, agent: `child ${index}` }),
  );
  const lines = stripLines(snapshotOf([fanoutWith(children)]));
  assert.strictEqual(lines.length, 3);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines.at(-1)?.endsWith("+3 more"), lines.at(-1));
});

it("the idle content stays non-blank if it is mounted", () => {
  const snapshot = snapshotOf([runView({ runId: "run:answered", status: "answered" })]);
  assert.deepStrictEqual(stripLines(snapshot), ["idle — ctrl+space"]);
  const strip = makeDelegatesStrip({ getSnapshot: () => snapshot, theme: plainTheme });
  const lines = strip.render(80);
  assert.strictEqual(lines.length, 3);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.includes("Delegates"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[1]?.includes("idle — ctrl+space"));
});

it("the strip never renders the selection marker", () => {
  const snapshot = snapshotOf([fanoutWith([childView({ child: 0, runId: "run:a", agent: "a" })])]);
  const strip = makeDelegatesStrip({ getSnapshot: () => snapshot, theme: plainTheme });
  for (const line of strip.render(80)) {
    assert.ok(!EffectString.startsWith(line, SELECTION_MARKER), line);
  }
});
