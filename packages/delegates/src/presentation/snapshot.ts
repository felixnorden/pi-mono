import { Schema } from "effect";
import type { GateRecord } from "../domain/orchestration/gates.ts";
import { laneViews, LaneView, RunStatus, type SessionView } from "../domain/view.ts";
import type { RunActivity } from "./activity.ts";

/** The status vocabulary of one live tool slot, as `LiveState.tools` carries it. */
const SlotStatus = Schema.Literals(["pending", "running", "sleeping", "waiting", "done"]);

export const InspectorRow = Schema.Struct({
  /** `child:<runId>` | `run:<runId>`: the selection identity across replacements. */
  id: Schema.String,
  /** The id a control write addresses (the row's own run id). */
  runId: Schema.String,
  label: Schema.String,
  lane: Schema.String,
  status: RunStatus,
  conversationId: Schema.NullOr(Schema.Number),
  /** Observation address only; never rendered. */
  taskId: Schema.NullOr(Schema.Number),
  gates: Schema.Array(Schema.String),
  tool: Schema.NullOr(Schema.String),
  slot: Schema.NullOr(SlotStatus),
  idleMs: Schema.NullOr(Schema.Number),
  diagnostic: Schema.NullOr(Schema.String),
});
export type InspectorRow = Schema.Schema.Type<typeof InspectorRow>;

export const GateRow = Schema.Struct({
  /** `gate:<runId>:<gate>`: the gate's selection identity. */
  id: Schema.String,
  runId: Schema.String,
  gate: Schema.String,
  /** Joined from the gate's run row; the projection already has it. */
  lane: Schema.String,
  tool: Schema.NullOr(Schema.String),
  /** `now - requestedAt`: the gate age, and the expansion block's only clock reading. */
  idleMs: Schema.Number,
});
export type GateRow = Schema.Schema.Type<typeof GateRow>;

/**
 * The snapshot's content, without the revision. The equivalence is derived
 * over this schema, so a revision alone is never a change: `revision` counts
 * publications, and the owner has already decided the content moved.
 */
const InspectorContent = Schema.Struct({
  rows: Schema.Array(InspectorRow),
  gates: Schema.Array(GateRow),
  lanes: Schema.Array(LaneView),
  counts: Schema.Struct({
    running: Schema.Number,
    queued: Schema.Number,
    waiting: Schema.Number,
    gates: Schema.Number,
  }),
  omitted: Schema.Number,
});

export const InspectorSnapshot = Schema.Struct({
  revision: Schema.Number,
  ...InspectorContent.fields,
});
export type InspectorSnapshot = Schema.Schema.Type<typeof InspectorSnapshot>;

/** Derived, not hand-written: the owner's only change detector. */
export const InspectorSnapshotEquivalence = Schema.toEquivalence(InspectorContent);

/** The state before the first committed read: nothing live, revision 0. */
export const emptySnapshot = (): InspectorSnapshot => ({
  revision: 0,
  rows: [],
  gates: [],
  lanes: [],
  counts: { running: 0, queued: 0, waiting: 0, gates: 0 },
  omitted: 0,
});

const idleOf = (
  activity: RunActivity | undefined,
  now: number,
): {
  readonly tool: string | null;
  readonly slot: RunActivity["slot"];
  readonly idleMs: number | null;
} =>
  activity === undefined
    ? { tool: null, slot: null, idleMs: null }
    : { tool: activity.tool, slot: activity.slot, idleMs: now - activity.at };

const rowOf = (input: {
  readonly id: string;
  readonly runId: string;
  readonly label: string;
  readonly lane: string;
  readonly status: InspectorRow["status"];
  readonly conversationId: number | null;
  readonly taskId: number | null;
  readonly gates: readonly string[];
  readonly diagnostic: string | null;
  readonly activity: RunActivity | undefined;
  readonly now: number;
}): InspectorRow => ({
  id: input.id,
  runId: input.runId,
  label: input.label,
  lane: input.lane,
  status: input.status,
  conversationId: input.conversationId,
  taskId: input.taskId,
  gates: [...input.gates],
  diagnostic: input.diagnostic,
  ...idleOf(input.activity, input.now),
});

/** One row per live child, newest run first; a run without children is its own row. */
const rowsOf = (
  view: SessionView,
  activity: ReadonlyMap<string, RunActivity>,
  now: number,
): InspectorRow[] => {
  const rows: InspectorRow[] = [];
  for (const run of [...view.runs].reverse()) {
    if (run.children.length === 0) {
      rows.push(
        rowOf({
          id: `run:${run.runId}`,
          runId: run.runId,
          label: run.definition,
          lane: run.lane,
          status: run.status,
          conversationId: run.conversationId,
          taskId: run.taskId,
          gates: run.gates,
          diagnostic: run.diagnostic,
          activity: activity.get(run.runId),
          now,
        }),
      );
      continue;
    }
    for (const child of [...run.children].reverse()) {
      rows.push(
        rowOf({
          id: `child:${child.runId}`,
          runId: child.runId,
          label: child.agent,
          lane: run.lane,
          status: child.status,
          conversationId: child.conversationId,
          taskId: child.taskId,
          gates: run.gates,
          diagnostic: run.diagnostic,
          activity: activity.get(child.runId),
          now,
        }),
      );
    }
  }
  return rows;
};

const laneOf = (gate: GateRecord, rows: readonly InspectorRow[]): string => {
  const direct = rows.find((row) => row.runId === gate.runId);
  if (direct !== undefined) return direct.lane;
  for (const childRunId of gate.childRunIds) {
    const row = rows.find((candidate) => candidate.runId === childRunId);
    if (row !== undefined) return row.lane;
  }
  return "unknown";
};

/** Pending gates, oldest first: the oldest gate blocks the most. */
const gatesOf = (view: SessionView, rows: readonly InspectorRow[], now: number): GateRow[] =>
  [...view.gates]
    .sort((left, right) => left.requestedAt - right.requestedAt)
    .map((gate) => ({
      id: `gate:${gate.runId}:${gate.gate}`,
      runId: gate.runId,
      gate: gate.gate,
      lane: laneOf(gate, rows),
      tool: gate.tool,
      idleMs: now - gate.requestedAt,
    }));

const countsOf = (
  rows: readonly InspectorRow[],
  gateCount: number,
): InspectorSnapshot["counts"] => {
  const counts = { running: 0, queued: 0, waiting: 0, gates: gateCount };
  for (const row of rows) {
    if (row.status === "running") counts.running += 1;
    else if (row.status === "queued") counts.queued += 1;
    else if (row.status === "waiting") counts.waiting += 1;
  }
  return counts;
};

export const projectSnapshot = (input: {
  readonly view: SessionView;
  readonly activity: ReadonlyMap<string, RunActivity>;
  readonly now: number;
  readonly revision: number;
}): InspectorSnapshot => {
  const rows = rowsOf(input.view, input.activity, input.now);
  return {
    revision: input.revision,
    rows,
    gates: gatesOf(input.view, rows, input.now),
    lanes: laneViews(input.view.runs),
    counts: countsOf(rows, input.view.gates.length),
    omitted: input.view.omitted ?? 0,
  };
};
