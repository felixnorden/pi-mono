import { Array as EffectArray, Schema, Option } from "effect";
import type { GateRecord } from "../domain/orchestration/gates.ts";
import { requestState, type RequestRecord } from "../domain/orchestration/requests.ts";
import {
  isTerminalStatus,
  laneViews,
  LaneView,
  RunStatus,
  type SessionView,
} from "../domain/view.ts";
import type { RunActivity } from "./activity.ts";

/** The status vocabulary of one live tool slot, as `LiveState.tools` carries it. */
const SlotStatus = Schema.Literals(["pending", "running", "sleeping", "waiting", "done"]);

export const InspectorRow = Schema.Struct({
  /** `child:<runId>` | `run:<runId>`: the selection identity across replacements. */
  id: Schema.String,
  /** The id a control write addresses (the row's own run id). */
  runId: Schema.String,
  /** `run:<parentRunId>` for a child row; null for a top-level or single run. */
  parentId: Schema.NullOr(Schema.String),
  /** Child runs under this row; 0 for an execution row. */
  childCount: Schema.Finite,
  label: Schema.String,
  lane: Schema.String,
  status: RunStatus,
  conversationId: Schema.NullOr(Schema.Finite),
  /** Observation address only; never rendered. */
  taskId: Schema.NullOr(Schema.Finite),
  gates: Schema.Array(Schema.String),
  /** Request ids the run waits on; empty unless the run waits on a request. */
  requests: Schema.Array(Schema.String),
  tool: Schema.NullOr(Schema.String),
  slot: Schema.NullOr(SlotStatus),
  idleMs: Schema.NullOr(Schema.Finite),
  /** `endedAt - startedAt` once terminal; null while live or without timestamps. */
  durationMs: Schema.NullOr(Schema.Finite),
  diagnostic: Schema.NullOr(Schema.String),
});
export type InspectorRow = typeof InspectorRow.Type;

export const GateRow = Schema.Struct({
  /** `gate:<runId>:<gate>`: the gate's selection identity. */
  id: Schema.String,
  runId: Schema.String,
  gate: Schema.String,
  /** Joined from the gate's run row; the projection already has it. */
  lane: Schema.String,
  tool: Schema.NullOr(Schema.String),
  /** Every child run whose conversation reached this gate. */
  childRunIds: Schema.Array(Schema.String),
  /** `now - requestedAt`: the gate age, and the expansion block's only clock reading. */
  idleMs: Schema.Finite,
});
export type GateRow = typeof GateRow.Type;

export const RequestRow = Schema.Struct({
  /** `request:<runId>:<requestId>`: the request's selection identity. */
  id: Schema.String,
  runId: Schema.String,
  requestId: Schema.String,
  prompt: Schema.String,
  /** The option labels, for the expansion block. */
  options: Schema.Array(Schema.String),
  /** The absolute deadline, in milliseconds. */
  deadline: Schema.Finite,
});
export type RequestRow = typeof RequestRow.Type;

/**
 * The snapshot's content, without the revision. The equivalence is derived
 * over this schema, so a revision alone is never a change: `revision` counts
 * publications, and the owner has already decided the content moved.
 */
const InspectorContent = Schema.Struct({
  rows: Schema.Array(InspectorRow),
  gates: Schema.Array(GateRow),
  requests: Schema.Array(RequestRow),
  lanes: Schema.Array(LaneView),
  counts: Schema.Struct({
    running: Schema.Finite,
    queued: Schema.Finite,
    waiting: Schema.Finite,
    gates: Schema.Finite,
    requests: Schema.Finite,
  }),
  omitted: Schema.Finite,
});

export const InspectorSnapshot = Schema.Struct({
  revision: Schema.Finite,
  ...InspectorContent.fields,
});
export type InspectorSnapshot = typeof InspectorSnapshot.Type;

/** Derived, not hand-written: the owner's only change detector. */
export const InspectorSnapshotEquivalence = Schema.toEquivalence(InspectorContent);

/** The state before the first committed read: nothing live, revision 0. */
export const emptySnapshot = (): InspectorSnapshot => ({
  revision: 0,
  rows: [],
  gates: [],
  requests: [],
  lanes: [],
  counts: { running: 0, queued: 0, waiting: 0, gates: 0, requests: 0 },
  omitted: 0,
});

const idleOf = (
  activity: RunActivity | undefined,
  now: number,
  status: InspectorRow["status"],
): {
  readonly tool: string | null;
  readonly slot: RunActivity["slot"];
  readonly idleMs: number | null;
} =>
  activity === undefined || isTerminalStatus(status)
    ? { tool: null, slot: null, idleMs: null }
    : { tool: activity.tool, slot: activity.slot, idleMs: now - activity.at };

const rowOf = (input: {
  readonly id: string;
  readonly runId: string;
  readonly parentId: string | null;
  readonly childCount: number;
  readonly label: string;
  readonly lane: string;
  readonly status: InspectorRow["status"];
  readonly conversationId: number | null;
  readonly taskId: number | null;
  readonly gates: readonly string[];
  readonly requests: readonly string[];
  readonly diagnostic: string | null;
  readonly durationMs: number | null;
  readonly activity: RunActivity | undefined;
  readonly now: number;
}): InspectorRow => ({
  id: input.id,
  runId: input.runId,
  parentId: input.parentId,
  childCount: input.childCount,
  label: input.label,
  lane: input.lane,
  status: input.status,
  conversationId: input.conversationId,
  taskId: input.taskId,
  gates: [...input.gates],
  requests: [...input.requests],
  diagnostic: input.diagnostic,
  durationMs: input.durationMs,
  ...idleOf(input.activity, input.now, input.status),
});

/** A group run is the only kind whose `children` are real child runs, not the single-run alias. */
const isGroupRun = (run: SessionView["runs"][number]): boolean =>
  EffectArray.some(run.children, (child) => child.runId !== run.runId);

/** Gate names whose record names this child, directly or through `childRunIds`. */
const gatesForChild = (gates: readonly GateRecord[], childRunId: string): string[] =>
  EffectArray.map(
    EffectArray.filter(
      gates,
      (gate) => gate.runId === childRunId || gate.childRunIds.includes(childRunId),
    ),
    (gate) => gate.gate,
  );

/** Pending request ids whose record names this child run, directly or as the owner. */
const requestsForChild = (
  requests: readonly RequestRecord[],
  childRunId: string,
  now: number,
): string[] =>
  EffectArray.map(
    EffectArray.filter(
      requests,
      (record) =>
        (record.runId === childRunId || record.childRunId === childRunId) &&
        requestState(record, now) === "pending",
    ),
    (record) => record.requestId,
  );

/** One row per run, then its child rows newest first; a single run is its own row. */
const rowsOf = (
  view: SessionView,
  activity: ReadonlyMap<string, RunActivity>,
  now: number,
): InspectorRow[] => {
  const rows: InspectorRow[] = [];
  for (const run of [...view.runs].reverse()) {
    const group = isGroupRun(run);
    rows.push(
      rowOf({
        id: `run:${run.runId}`,
        runId: run.runId,
        parentId: null,
        childCount: group ? run.children.length : 0,
        label: run.definition,
        lane: run.lane,
        status: run.status,
        conversationId: run.conversationId,
        taskId: run.taskId,
        gates: run.gates,
        requests: run.requests,
        diagnostic: run.diagnostic,
        durationMs: run.durationMs,
        activity: activity.get(run.runId),
        now,
      }),
    );
    if (!group) continue;
    for (const child of [...run.children].reverse()) {
      rows.push(
        rowOf({
          id: `child:${child.runId}`,
          runId: child.runId,
          parentId: `run:${run.runId}`,
          childCount: 0,
          label: child.agent,
          lane: run.lane,
          status: child.status,
          conversationId: child.conversationId,
          taskId: child.taskId,
          gates: gatesForChild(view.gates, child.runId),
          requests: requestsForChild(view.requests, child.runId, now),
          diagnostic: run.diagnostic,
          durationMs: child.durationMs,
          activity: activity.get(child.runId),
          now,
        }),
      );
    }
  }
  return rows;
};

const laneOf = (gate: GateRecord, rows: readonly InspectorRow[]): string => {
  const direct = Option.getOrUndefined(
    EffectArray.findFirst(rows, (row) => row.runId === gate.runId),
  );
  if (direct !== undefined) return direct.lane;
  for (const childRunId of gate.childRunIds) {
    const row = Option.getOrUndefined(
      EffectArray.findFirst(rows, (candidate) => candidate.runId === childRunId),
    );
    if (row !== undefined) return row.lane;
  }
  return "unknown";
};

/** Pending gates, oldest first: the oldest gate blocks the most. */
const gatesOf = (view: SessionView, rows: readonly InspectorRow[], now: number): GateRow[] =>
  EffectArray.map(
    [...view.gates].sort((left, right) => left.requestedAt - right.requestedAt),
    (gate) => ({
      id: `gate:${gate.runId}:${gate.gate}`,
      runId: gate.runId,
      gate: gate.gate,
      lane: laneOf(gate, rows),
      tool: gate.tool,
      childRunIds: [...gate.childRunIds],
      idleMs: now - gate.requestedAt,
    }),
  );

const countsOf = (
  rows: readonly InspectorRow[],
  gateCount: number,
  requestCount: number,
): InspectorSnapshot["counts"] => {
  const counts = { running: 0, queued: 0, waiting: 0, gates: gateCount, requests: requestCount };
  for (const row of rows) {
    // A parent row is a container; its children carry the execution status.
    if (row.childCount > 0) continue;
    if (row.status === "running") counts.running += 1;
    else if (row.status === "queued") counts.queued += 1;
    else if (row.status === "waiting") counts.waiting += 1;
  }
  return counts;
};

/** Pending requests, oldest first: the oldest blocks the most. */
const requestsOf = (view: SessionView, now: number): RequestRow[] =>
  EffectArray.map(
    EffectArray.filter(
      [...view.requests],
      (record) => requestState(record, now) === "pending",
    ).sort((left, right) => left.requestedAt - right.requestedAt),
    (record) => ({
      id: `request:${record.runId}:${record.requestId}`,
      runId: record.runId,
      requestId: record.requestId,
      prompt: record.prompt,
      options: EffectArray.map(record.options, (option) => option.label),
      deadline: record.deadline,
    }),
  );

export const projectSnapshot = (input: {
  readonly view: SessionView;
  readonly activity: ReadonlyMap<string, RunActivity>;
  readonly now: number;
  readonly revision: number;
}): InspectorSnapshot => {
  const rows = rowsOf(input.view, input.activity, input.now);
  const requests = requestsOf(input.view, input.now);
  return {
    revision: input.revision,
    rows,
    gates: gatesOf(input.view, rows, input.now),
    requests,
    lanes: laneViews(input.view.runs),
    counts: countsOf(rows, input.view.gates.length, requests.length),
    omitted: input.view.omitted ?? 0,
  };
};
