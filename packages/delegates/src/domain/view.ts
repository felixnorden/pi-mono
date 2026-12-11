import type { Registry } from "@earendil-works/pi-durable";
import { AgentDoc, type TaskRecord } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Match, Option, Schema } from "effect";
import {
  answerText,
  resolverFor,
  RunMode,
  RunDoc,
  RunIndexDoc,
  runResultOf,
  type RunResult,
} from "./run-records.ts";
import type { SkillsCatalogue } from "./skills.ts";
import type { GroupMemberRow, RunLifecycle, RunRow } from "../control/schema.ts";
import { resolveStoredToolkit, ToolkitDoc, type ToolkitResolver } from "./toolkit.ts";
import { GateDecision, GateRecord, pendingGates } from "./orchestration/gates.ts";
import {
  pendingRequests,
  requestRecords,
  RequestDecided,
  RequestRecord,
} from "./orchestration/requests.ts";
import { ReviewDoc, ReviewRecord, reviewRecord, reviewRow } from "./orchestration/review.ts";

export type { ReviewRecord } from "./orchestration/review.ts";
import { DurableHarness } from "../runtime/harness.ts";
import type { McpPresence } from "../runtime/mcp.ts";
import { conversationId as toConversationId, taskId as toTaskId } from "./ids.ts";
import { Execution, FailureFact } from "./failure.ts";

/**
 * Everything a listing reads as a value. A live session and the read-only
 * viewer both satisfy it, so one listing path serves both. The harness arrives
 * as a service, so the port holds only values and one clock.
 */
export interface ViewPort {
  readonly registry: Registry;
  readonly skills: SkillsCatalogue["Service"];
  /** The live runtime's MCP presence; absent in a viewer, which connects to nothing. */
  readonly mcpPresence?: McpPresence;
  /** The clock a derived deadline reads; a viewer without one falls back to the wall clock. */
  readonly now?: () => number;
}

export const RunStatus = Schema.Literals([
  "queued",
  "running",
  "waiting",
  "answered",
  "failed",
  "stopped",
  "denied",
]);
export type RunStatus = typeof RunStatus.Type;

export const ChildView = Schema.Struct({
  child: Schema.Finite,
  /** The child run id, so control can address one child of a fanout. */
  runId: Schema.String,
  /** The child's own conversation, for a per-child activity watch. */
  conversationId: Schema.NullOr(Schema.Finite),
  /** The child's task, for a task-document observation that pushes status. */
  taskId: Schema.NullOr(Schema.Finite),
  agent: Schema.String,
  status: RunStatus,
  answer: Schema.NullOr(Schema.String),
  /** `endedAt - startedAt` once terminal; null while live or without timestamps. */
  durationMs: Schema.NullOr(Schema.Finite),
  /** The budget the child ran with; null while no claim resolved one. */
  maxTurns: Schema.NullOr(Schema.Finite),
  /** The recorded failure fact; null unless the run failed. */
  failure: Schema.NullOr(FailureFact),
});
export type ChildView = typeof ChildView.Type;

export const LaneView = Schema.Struct({
  name: Schema.String,
  running: Schema.Finite,
  queued: Schema.Finite,
  answered: Schema.Finite,
});
export type LaneView = typeof LaneView.Type;

export const RunView = Schema.Struct({
  runId: Schema.String,
  definition: Schema.String,
  mode: RunMode,
  lane: Schema.String,
  /** The parent's conversation; `null` for a fanout parent or a run that has not started one. */
  conversationId: Schema.NullOr(Schema.Finite),
  /** The run's task, when it has one: the address whose document pushes status transitions. */
  taskId: Schema.NullOr(Schema.Finite),
  status: RunStatus,
  answer: Schema.NullOr(Schema.String),
  /** `endedAt - startedAt` once terminal; null while live or without timestamps. */
  durationMs: Schema.NullOr(Schema.Finite),
  children: Schema.Array(ChildView),
  missing: Schema.Array(Schema.String),
  /** Gate names the run waits on; empty unless `status` is `waiting`. */
  gates: Schema.Array(Schema.String),
  /** Request ids the run waits on, oldest first; empty unless `status` is `waiting`. */
  requests: Schema.Array(Schema.String),
  diagnostic: Schema.NullOr(Schema.String),
  /** The launch kind; `wait` for a document written before version 3. */
  execution: Execution,
  /** The budget the run's child ran with; null while no claim resolved one. */
  maxTurns: Schema.NullOr(Schema.Finite),
  /** The recorded failure fact; null unless the run failed. */
  failure: Schema.NullOr(FailureFact),
});
export type RunView = typeof RunView.Type;

export const SessionView = Schema.Struct({
  runs: Schema.Array(RunView),
  lanes: Schema.Array(LaneView),
  gates: Schema.Array(GateRecord),
  /** Every request record in the store; a reader derives the state from the deadline. */
  requests: Schema.Array(RequestRecord),
  reviews: Schema.Array(ReviewRecord),
  /** Runs a session view left out; absent means none. */
  omitted: Schema.optional(Schema.Finite),
});
export type SessionView = typeof SessionView.Type;

const resultOf = (
  task: TaskRecord<unknown, unknown, unknown> | undefined,
): RunResult | undefined => {
  if (task?.state.status !== "terminal") return undefined;
  return task.state.outcome.status === "completed" || task.state.outcome.status === "aborted"
    ? runResultOf(task.state.outcome.result)
    : undefined;
};

type TaskState = TaskRecord<unknown, unknown, unknown>["state"];
type TerminalOutcome = Extract<TaskState, { readonly status: "terminal" }>["outcome"];

/** A sleeping task's signals decide between queued, waiting and running. */
const sleepingStatus = (signals: readonly { readonly signal: string }[]): RunStatus => {
  if (signals.length === 0) return "queued";
  return EffectArray.some(
    signals,
    (signal) => signal.signal === GateDecision.name || signal.signal === RequestDecided.name,
  )
    ? "waiting"
    : "running";
};

/** A terminal outcome: an abort stopped the run; a fault or an orphan failed it. */
const terminalStatus = (outcome: TerminalOutcome): RunStatus => {
  if (outcome.status === "aborted") return "stopped";
  if (
    outcome.status === "failed" ||
    outcome.status === "faulted" ||
    outcome.status === "orphaned"
  ) {
    return "failed";
  }
  return runResultOf(outcome.result)?.status ?? "failed";
};

/** Durable task state → the one status a person reads. */
export const statusOf = (task: TaskRecord<unknown, unknown, unknown> | undefined): RunStatus => {
  if (task === undefined) return "queued";
  return Match.value(task.state).pipe(
    Match.discriminators("status")({
      pending: () => "queued" as const,
      running: () => "running" as const,
      completing: () => "running" as const,
      waiting: () => "waiting" as const,
      sleeping: (state) => sleepingStatus(state.signals ?? []),
      terminal: (state) => terminalStatus(state.outcome),
    }),
    Match.exhaustive,
  );
};

/** The plane's lifecycle as the status a person reads. */
export const statusOfRow = (status: RunLifecycle): RunStatus => {
  switch (status) {
    case "claimed":
      return "queued";
    case "running":
      return "running";
    case "parked":
      return "waiting";
    case "answered":
    case "failed":
    case "stopped":
    case "denied":
      return status;
  }
};

export const modeOfRow = (mode: string | undefined): RunMode =>
  mode === "fanout" || mode === "review" || mode === "workflow" ? mode : "single";

export const executionOfRow = (execution: string | undefined): Execution =>
  execution === "detached" ? "detached" : "wait";

/** A member's own lifecycle as the status a person reads; a claim reads as queued. */
export const memberStatusOf = (status: GroupMemberRow["status"]): RunStatus => {
  if (status === "queued") return "queued";
  // A claimed member has a child that has not reported yet, so it reads as queued.
  if (status === "claimed") return "queued";
  return statusOfRow(status);
};

/** One group member as a child line: the store view's shape, from rows only. */
export const childViewOf = (member: GroupMemberRow): ChildView => ({
  child: member.position - 1,
  runId: member.childRunId ?? "",
  conversationId: null,
  taskId: null,
  agent: member.agent,
  status: memberStatusOf(member.status),
  answer: member.answer ?? null,
  durationMs: null,
  maxTurns: member.maxTurns ?? null,
  failure: null,
});

/**
 * A projected run row as the unchanged `RunView`; no store is opened. The
 * fields the store view reads from documents stay empty until the feed carries
 * the records that fill them. A group's children come from its member rows.
 */
export const viewOfRow = (row: RunRow, members: readonly GroupMemberRow[] = []): RunView => ({
  runId: row.runId,
  definition: row.definition ?? "",
  mode: modeOfRow(row.mode),
  lane: row.lane ?? "default",
  conversationId: null,
  taskId: null,
  status: statusOfRow(row.status),
  answer: row.answer ?? null,
  durationMs: row.terminalAt === undefined ? null : Math.max(0, row.terminalAt - row.createdAt),
  children: EffectArray.map(
    EffectArray.filter(members, (member) => member.childRunId !== undefined),
    childViewOf,
  ),
  missing: [],
  gates: [],
  requests: [],
  diagnostic: row.diagnostic ?? null,
  execution: executionOfRow(row.execution),
  maxTurns: null,
  failure: null,
});

/** One review run's aggregate and reviewer rows, from its member rows. */
export const reviewOfMembers = (
  runId: string,
  members: readonly GroupMemberRow[],
): ReviewRecord | undefined => {
  if (members.length === 0) return undefined;
  return reviewRecord(
    runId,
    EffectArray.map(members, (member) =>
      reviewRow({
        child: member.position - 1,
        runId: member.childRunId ?? `child-${member.position}`,
        answer: member.status === "answered" ? (member.answer ?? null) : null,
        ...(member.status === "failed" ? { failure: member.diagnostic ?? "no answer" } : {}),
      }),
    ),
  );
};

/**
 * A session listing from the plane's rows, newest last as the store view
 * ordered them. A group's members are its children, not runs of their own, so
 * they are folded under the group row and the lane counts follow the children.
 */
export const sessionViewOf = (
  rows: readonly RunRow[],
  members: readonly GroupMemberRow[] = [],
  limit: number = STATUS_RUN_LIMIT,
): SessionView => {
  const childRunIds = new Set(
    EffectArray.getSomes(
      EffectArray.map(members, (member) =>
        member.childRunId === undefined ? Option.none<string>() : Option.some(member.childRunId),
      ),
    ),
  );
  const selected = rows.slice(-limit);
  const withMembers = (row: RunRow): RunView =>
    viewOfRow(
      row,
      EffectArray.filter(members, (member) => member.groupRunId === row.runId),
    );
  const runs = EffectArray.map(
    EffectArray.filter(selected, (row) => !childRunIds.has(row.runId)),
    withMembers,
  );
  const reviews = EffectArray.getSomes(
    EffectArray.map(
      EffectArray.filter(runs, (run) => run.mode === "review"),
      (run) =>
        Option.fromUndefinedOr(
          reviewOfMembers(
            run.runId,
            EffectArray.filter(members, (member) => member.groupRunId === run.runId),
          ),
        ),
    ),
  );
  return {
    runs,
    lanes: laneViews(runs),
    gates: [],
    requests: [],
    reviews,
    ...(rows.length > selected.length ? { omitted: rows.length - selected.length } : {}),
  };
};

export const isTerminalStatus = (status: RunStatus): boolean =>
  status === "answered" || status === "failed" || status === "stopped" || status === "denied";

/** `endedAt - startedAt` once the task is terminal; absent timestamps stay null. */
const durationOf = (task: TaskRecord<unknown, unknown, unknown> | undefined): number | null => {
  if (task?.state.status !== "terminal") return null;
  const { startedAt, endedAt } = task;
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return null;
  return Math.max(0, endedAt - startedAt);
};

const diagnosticOf = (task: TaskRecord<unknown, unknown, unknown> | undefined): string | null => {
  if (task === undefined) return null;
  const state = task.state;
  if (state.status !== "terminal") return null;
  if (state.outcome.status === "failed" || state.outcome.status === "faulted") {
    return state.outcome.error.message;
  }
  if (state.outcome.status === "orphaned") return state.outcome.reason;
  const result = runResultOf(state.outcome.result);
  return result?.status === "failed" || result?.status === "denied"
    ? (result.diagnostic ?? null)
    : null;
};

export const viewOf = (input: {
  readonly runId: string;
  readonly definition: string;
  readonly mode: RunMode;
  readonly lane: string;
  readonly requestedAgent: string;
  readonly conversationId: number | null;
  readonly taskId: number | null;
  readonly task: TaskRecord<unknown, unknown, unknown> | undefined;
  readonly missing: readonly string[];
  readonly children?: readonly ChildView[];
  readonly gates?: readonly string[];
  readonly requests?: readonly string[];
  readonly execution: Execution;
  readonly maxTurns: number | null;
  readonly failure: FailureFact | null;
}): RunView => {
  const recordedStatus = statusOf(input.task);
  const waiting = (input.gates?.length ?? 0) > 0 || (input.requests?.length ?? 0) > 0;
  const status: RunStatus = waiting && recordedStatus === "running" ? "waiting" : recordedStatus;
  const result = resultOf(input.task);
  const answer = result?.status === "answered" ? result.answer : null;
  return {
    runId: input.runId,
    definition: input.definition,
    mode: input.mode,
    lane: input.lane,
    conversationId: input.conversationId,
    taskId: input.taskId,
    status,
    answer,
    durationMs: durationOf(input.task),
    children: input.children ?? [
      {
        child: 0,
        runId: input.runId,
        conversationId: input.conversationId,
        taskId: input.taskId,
        agent: input.requestedAgent || input.definition,
        status,
        answer,
        durationMs: durationOf(input.task),
        maxTurns: input.maxTurns,
        failure: input.failure,
      },
    ],
    missing: input.missing,
    gates: input.gates ?? [],
    requests: input.requests ?? [],
    diagnostic: diagnosticOf(input.task),
    execution: input.execution,
    maxTurns: input.maxTurns,
    failure: input.failure,
  };
};

/** The declared skill names of a child's toolkit document. */
export const declaredSkills = Effect.fn("declaredSkills")(function* (
  childId: number | null | undefined,
): Effect.fn.Return<readonly string[], never, DurableHarness> {
  if (childId === null || childId === undefined) return [];
  const harness = yield* DurableHarness;
  const toolkit = yield* Effect.orDie(harness.snapshot(ToolkitDoc, toConversationId(childId)));
  return toolkit?.skills ?? [];
});

const childView = Effect.fnUntraced(function* (
  runId: string,
  index: number,
  gateNames: readonly string[],
  resolver: ToolkitResolver,
): Effect.fn.Return<
  { readonly child: ChildView; readonly missing: readonly string[] },
  never,
  DurableHarness
> {
  const harness = yield* DurableHarness;
  const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
  const taskNumber = doc?.taskId;
  const task =
    taskNumber === null || taskNumber === undefined
      ? undefined
      : yield* Effect.orDie(harness.getTask(toTaskId(taskNumber)));
  const childNumber = doc?.childConversationId;
  const agent =
    childNumber === null || childNumber === undefined
      ? undefined
      : yield* Effect.orDie(harness.snapshot(AgentDoc, toConversationId(childNumber)));
  const declared = yield* declaredSkills(doc?.childConversationId);
  const missing = resolveStoredToolkit(agent, resolver, declared).missing;
  const recorded = statusOf(task);
  const status: RunStatus = gateNames.length > 0 && recorded === "running" ? "waiting" : recorded;
  const result = resultOf(task);
  return {
    child: {
      child: index,
      runId,
      conversationId: doc?.childConversationId ?? null,
      taskId: doc?.taskId ?? null,
      agent: doc?.requestedAgent || doc?.definition || "unknown",
      status,
      answer: result?.status === "answered" ? result.answer : null,
      durationMs: durationOf(task),
      maxTurns: doc?.maxTurns ?? null,
      failure: doc?.failure ?? null,
    },
    missing,
  };
});

/** Gate names by owner run and by each child run, read once per view. */
export const gateNamesFor = (
  gates: readonly GateRecord[],
): ReadonlyMap<string, readonly string[]> => {
  const byRun = new Map<string, string[]>();
  const add = (runId: string, gate: string): void => {
    const names = byRun.get(runId) ?? [];
    if (!names.includes(gate)) names.push(gate);
    byRun.set(runId, names);
  };
  for (const gate of gates) {
    add(gate.runId, gate.gate);
    for (const childRunId of gate.childRunIds) add(childRunId, gate.gate);
  }
  return byRun;
};

export interface ViewShared {
  readonly gateNamesByRun: ReadonlyMap<string, readonly string[]>;
  readonly resolver: ToolkitResolver;
}

export const viewRun = Effect.fn("viewRun")(function* (
  runId: string,
  runtime: ViewPort,
  shared?: ViewShared,
): Effect.fn.Return<RunView, never, DurableHarness> {
  const harness = yield* DurableHarness;
  const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
  if (doc === undefined) throw new Error(`Run ${runId} not found.`);
  const taskNumber = doc.taskId;
  const task =
    taskNumber === null ? undefined : yield* Effect.orDie(harness.getTask(toTaskId(taskNumber)));
  const gateRunId = doc.gateRunId === undefined || doc.gateRunId === "" ? runId : doc.gateRunId;
  let sharedData: ViewShared;
  if (shared !== undefined) {
    sharedData = shared;
  } else {
    const pending = yield* pendingGates(gateRunId);
    sharedData = {
      gateNamesByRun: gateNamesFor(pending),
      resolver: resolverFor({
        registry: runtime.registry.snapshot(),
        skills: runtime.skills,
        ...(runtime.mcpPresence === undefined ? {} : { presence: runtime.mcpPresence }),
      }),
    };
  }
  const gates = sharedData.gateNamesByRun.get(gateRunId) ?? [];
  const now = (runtime.now ?? Date.now)();
  const pending = yield* pendingRequests(now, gateRunId);
  const requests = EffectArray.map(pending, (record) => record.requestId);

  if (doc.childRunIds.length > 0) {
    const children: ChildView[] = [];
    const missing: string[] = [];
    for (const [index, childRunId] of doc.childRunIds.entries()) {
      const child = yield* childView(
        childRunId,
        index,
        sharedData.gateNamesByRun.get(childRunId) ?? [],
        sharedData.resolver,
      );
      children.push(child.child);
      missing.push(...child.missing);
    }
    return viewOf({
      runId,
      definition: doc.definition,
      mode: doc.mode,
      lane: doc.lane,
      requestedAgent: doc.requestedAgent,
      conversationId: doc.childConversationId,
      taskId: doc.taskId,
      task,
      missing,
      children,
      gates,
      requests,
      execution: doc.execution,
      maxTurns: doc.maxTurns,
      failure: doc.failure,
    });
  }

  const childNumber = doc.childConversationId;
  const agent =
    childNumber === null
      ? undefined
      : yield* Effect.orDie(harness.snapshot(AgentDoc, toConversationId(childNumber)));
  const declared = yield* declaredSkills(doc.childConversationId);
  const missing = resolveStoredToolkit(agent, sharedData.resolver, declared).missing;
  return viewOf({
    runId,
    definition: doc.definition,
    mode: doc.mode,
    lane: doc.lane,
    requestedAgent: doc.requestedAgent,
    conversationId: doc.childConversationId,
    taskId: doc.taskId,
    task,
    missing,
    gates,
    requests,
    execution: doc.execution,
    maxTurns: doc.maxTurns,
    failure: doc.failure,
  });
});

export const laneViews = (runs: readonly RunView[]): readonly LaneView[] => {
  const lanes = new Map<string, { running: number; queued: number; answered: number }>();
  for (const run of runs) {
    const lane = lanes.get(run.lane) ?? { running: 0, queued: 0, answered: 0 };
    // A fanout reports one lane row per child; a single run has one synthetic row.
    const rows = run.children.length > 0 ? run.children : [{ status: run.status }];
    for (const row of rows) {
      if (row.status === "running" || row.status === "waiting") lane.running += 1;
      else if (row.status === "queued") lane.queued += 1;
      else if (row.status === "answered") lane.answered += 1;
    }
    lanes.set(run.lane, lane);
  }
  return EffectArray.map([...lanes], ([name, counts]) => ({ name, ...counts }));
};

/** A session view lists the newest runs; the count of the rest is `omitted`. */
export const STATUS_RUN_LIMIT = 50;

export const viewSession = Effect.fn("viewSession")(function* (
  runtime: ViewPort,
): Effect.fn.Return<SessionView, never, DurableHarness> {
  const harness = yield* DurableHarness;
  const index = yield* Effect.orDie(harness.snapshot(RunIndexDoc));
  const runIds = index?.runIds ?? [];
  // The index is in creation order, so the tail is the newest.
  const selected = runIds.slice(-STATUS_RUN_LIMIT);
  const omitted = runIds.length - selected.length;
  // The view resolver is one `registry.snapshot()`; `run-records.ts` keeps the live
  // registry for launch-time binding only, where a task needs the phase's own view.
  const resolver = resolverFor({
    registry: runtime.registry.snapshot(),
    skills: runtime.skills,
    ...(runtime.mcpPresence === undefined ? {} : { presence: runtime.mcpPresence }),
  });
  const pending = yield* pendingGates();
  const shared: ViewShared = { gateNamesByRun: gateNamesFor(pending), resolver };
  const runs: RunView[] = [];
  const reviews: ReviewRecord[] = [];
  for (const runId of selected) {
    // A scripted child or a scripted group is nested under its parent run, not listed beside it.
    const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
    if (doc === undefined || doc.parentRunId !== null) continue;
    const row = yield* viewRun(runId, runtime, shared);
    runs.push(row);
    const review = yield* Effect.orDie(harness.snapshot(ReviewDoc, runId));
    if (review !== undefined) reviews.push(review);
  }
  const requests = yield* requestRecords();
  return {
    runs,
    lanes: laneViews(runs),
    gates: pending,
    requests,
    reviews,
    omitted,
  };
});

/** The text of a child's answer, for callers that read the transcript directly. */
export { answerText };
