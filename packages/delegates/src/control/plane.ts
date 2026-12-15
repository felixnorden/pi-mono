/* oxlint-disable effecttsgo/async-function, effecttsgo/lazy-effect, effecttsgo/prefer-effect-array, effecttsgo/unnecessary-effect-gen -- the chord sqlite facade is promise-based, and close must stay a callable member for the layer finalizer */
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { Context, Effect, Layer, Option, Schema } from "effect";
import {
  DDL,
  SCHEMA_VERSION,
  SCHEMA_VERSION_KEY,
  type ControlRow,
  type DeliveryReason,
  type GateRow,
  type GroupMemberRow,
  type GroupRow,
  type RequestRow,
  type RunLifecycle,
  type RunRow,
  type RunStoreRow,
  type SettleRow,
  type TraceKind,
  type TraceRow,
} from "./schema.ts";

/**
 * The supervisor's only read-write SQLite handle. One member per write and read
 * family, and one transaction per fold. The child never opens this file; a
 * second reader opens it read-only.
 */

/** One lane's count of one status; a status with no rows has no line. */
export interface LaneCount {
  readonly lane: string;
  readonly status: RunLifecycle;
  readonly count: number;
}

/** The usage a run's trace rows add up to. */
export interface RunSpend {
  readonly runId: string;
  readonly input: number;
  readonly output: number;
  readonly cost: number;
}

/** How many error records a run's trace holds. */
export interface RunFailures {
  readonly runId: string;
  readonly count: number;
}

/** A plane operation failed; the transaction rolled back. */
export class ControlPlaneFailed extends Schema.TaggedError<
  ControlPlaneFailed,
  { readonly brand: unique symbol }
>()("ControlPlaneFailed", { cause: Schema.Defect() }) {}

/** The plane could not be opened; the layer refuses the build. */
export class ControlPlaneOpenFailed extends Schema.TaggedError<
  ControlPlaneOpenFailed,
  { readonly brand: unique symbol }
>()("ControlPlaneOpenFailed", { cause: Schema.Defect() }) {}

/** The writes and reads a fold performs inside its one transaction. */
export interface PlaneTransaction {
  readonly upsertRun: (row: RunRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly upsertStore: (row: RunStoreRow) => Effect.Effect<void, ControlPlaneFailed>;
  /** The launch plan JSON, written in the same transaction as the run row at claim. */
  readonly upsertPlan: (
    runId: string,
    plan: string,
    createdAt: number,
  ) => Effect.Effect<void, ControlPlaneFailed>;
  /** `false` when the trace row already exists: the record is a replay. */
  readonly insertTrace: (row: TraceRow) => Effect.Effect<boolean, ControlPlaneFailed>;
  readonly setCursor: (
    runId: string,
    sequence: number,
    at: number,
  ) => Effect.Effect<void, ControlPlaneFailed>;
  readonly readCursor: (runId: string) => Effect.Effect<number, ControlPlaneFailed>;
  readonly readRun: (runId: string) => Effect.Effect<Option.Option<RunRow>, ControlPlaneFailed>;
  /** `true` when this fold is the one that marked the control applied. */
  readonly markControlApplied: (
    id: number,
    at: number,
  ) => Effect.Effect<boolean, ControlPlaneFailed>;
  readonly upsertGate: (row: GateRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly upsertGroup: (row: GroupRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly upsertGroupMember: (row: GroupMemberRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly upsertRequest: (row: RequestRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly readGate: (
    runId: string,
    gate: string,
  ) => Effect.Effect<Option.Option<GateRow>, ControlPlaneFailed>;
  readonly readRequest: (
    runId: string,
    requestId: string,
  ) => Effect.Effect<Option.Option<RequestRow>, ControlPlaneFailed>;
  /** One settle row per recipient; a replay of the same fold is the same row. */
  readonly upsertSettle: (row: SettleRow) => Effect.Effect<void, ControlPlaneFailed>;
  readonly undeliveredSettles: () => Effect.Effect<readonly SettleRow[], ControlPlaneFailed>;
  /** `true` when this call is the one that marked the settle delivered. */
  readonly markSettleDelivered: (
    settledRunId: string,
    finishedSequence: number,
    recipientRunId: string,
    reason: DeliveryReason,
    at: number,
  ) => Effect.Effect<boolean, ControlPlaneFailed>;
  /** The runs a run launched: a settle row is owed to each of them. */
  readonly readChildRuns: (
    parentRunId: string,
  ) => Effect.Effect<readonly RunRow[], ControlPlaneFailed>;
  /** Every run, oldest first: a read-only reader lists them in one snapshot. */
  readonly allRuns: () => Effect.Effect<readonly RunRow[], ControlPlaneFailed>;
  /** Every gate row, oldest first: a park watcher reads them in one snapshot. */
  readonly allGates: () => Effect.Effect<readonly GateRow[], ControlPlaneFailed>;
  /** Every request row, oldest first: a park watcher reads them in one snapshot. */
  readonly allRequests: () => Effect.Effect<readonly RequestRow[], ControlPlaneFailed>;
}

interface RunRecord {
  readonly run_id: string;
  readonly session_id: string | null;
  readonly parent_run_id?: string | null;
  readonly lane: string | null;
  readonly definition: string | null;
  readonly mode: string | null;
  readonly execution: string | null;
  readonly status: RunRow["status"];
  readonly generation: string | null;
  readonly feed_cursor: number;
  readonly applied_control: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly terminal_at: number | null;
  readonly answer: string | null;
  readonly diagnostic: string | null;
  readonly last_seen_at: number | null;
  readonly reap_reason: string | null;
}

interface RunStoreRecord {
  readonly run_id: string;
  readonly store_path: string;
  readonly lock_path: string;
  readonly generation: string;
}

interface TraceRecord {
  readonly run_id: string;
  readonly sequence: number;
  readonly kind: TraceKind;
  readonly at: number;
  readonly payload: string;
}

interface ControlRecord {
  readonly id: number;
  readonly run_id: string;
  readonly kind: string;
  readonly payload: string;
  readonly request_id: string;
  readonly created_at: number;
  readonly applied_at: number | null;
}

interface GateRecord {
  readonly run_id: string;
  readonly gate: string;
  readonly status: GateRow["status"];
  readonly requested_at: number;
  readonly deadline: number;
  readonly child_run_ids: string;
  readonly decided_at: number | null;
  readonly expired_at: number | null;
}

interface GroupRecord {
  readonly group_id: string;
  readonly run_id: string;
  readonly mode: string;
  readonly lane: string;
  readonly policy: GroupRow["policy"];
  readonly status: GroupRow["status"];
  readonly answer: string | null;
  readonly diagnostic: string | null;
  readonly opened_at: number;
  readonly terminal_at: number | null;
}

interface GroupMemberRecord {
  readonly group_id: string;
  /** Present only in the session-wide join. */
  readonly group_run_id?: string | null;
  readonly position: number;
  readonly child_run_id: string | null;
  readonly agent: string;
  readonly task: string;
  readonly max_turns: number | null;
  readonly status: GroupMemberRow["status"];
  readonly answer: string | null;
  readonly diagnostic: string | null;
}

interface RequestRecord {
  readonly run_id: string;
  readonly request_id: string;
  readonly status: RequestRow["status"];
  readonly questions: string;
  readonly requested_at: number;
  readonly deadline: number;
  readonly decided_at: number | null;
  readonly expired_at: number | null;
  readonly answer: string | null;
}

interface SpendRecord {
  readonly run_id: string;
  readonly input: number;
  readonly output: number;
  readonly cost: number;
}

interface FailuresRecord {
  readonly run_id: string;
  readonly count: number;
}

const controlOf = (row: ControlRecord): ControlRow => ({
  id: row.id,
  runId: row.run_id,
  kind: row.kind,
  payload: row.payload,
  requestId: row.request_id,
  createdAt: row.created_at,
  ...(row.applied_at === null ? {} : { appliedAt: row.applied_at }),
});

/** The gate's child ids, stored as one JSON array. */
const ChildIds = Schema.Array(Schema.String).pipe(Schema.fromJsonString);

/** A row written before the column existed reads as empty. */
const childIdsOf = (raw: string): readonly string[] => {
  const decoded = Schema.decodeOption(ChildIds)(raw);
  return Option.isSome(decoded) ? decoded.value : [];
};

const encodeChildIds = (ids: readonly string[]): Effect.Effect<string, Schema.SchemaError> =>
  Schema.encodeEffect(ChildIds)(ids);

const gateRowOf = (row: GateRecord): GateRow => ({
  runId: row.run_id,
  gate: row.gate,
  status: row.status,
  requestedAt: row.requested_at,
  deadline: row.deadline,
  ...(row.child_run_ids === undefined ? {} : { childRunIds: childIdsOf(row.child_run_ids) }),
  ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  ...(row.expired_at === null ? {} : { expiredAt: row.expired_at }),
});

const groupRowOf = (row: GroupRecord): GroupRow => ({
  groupId: row.group_id,
  runId: row.run_id,
  mode: row.mode,
  lane: row.lane,
  policy: row.policy,
  status: row.status,
  ...(row.answer === null ? {} : { answer: row.answer }),
  ...(row.diagnostic === null ? {} : { diagnostic: row.diagnostic }),
  openedAt: row.opened_at,
  ...(row.terminal_at === null ? {} : { terminalAt: row.terminal_at }),
});

const groupMemberOf = (row: GroupMemberRecord): GroupMemberRow => ({
  groupId: row.group_id,
  ...(row.group_run_id === null || row.group_run_id === undefined
    ? {}
    : { groupRunId: row.group_run_id }),
  position: Number(row.position),
  ...(row.child_run_id === null ? {} : { childRunId: row.child_run_id }),
  agent: row.agent,
  task: row.task,
  ...(row.max_turns === null ? {} : { maxTurns: Number(row.max_turns) }),
  status: row.status,
  ...(row.answer === null ? {} : { answer: row.answer }),
  ...(row.diagnostic === null ? {} : { diagnostic: row.diagnostic }),
});

const requestRowOf = (row: RequestRecord): RequestRow => ({
  runId: row.run_id,
  requestId: row.request_id,
  status: row.status,
  questions: row.questions,
  requestedAt: row.requested_at,
  deadline: row.deadline,
  ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  ...(row.expired_at === null ? {} : { expiredAt: row.expired_at }),
  ...(row.answer === null ? {} : { answer: row.answer }),
});

const runOf = (row: RunRecord): RunRow => ({
  runId: row.run_id,
  ...(row.session_id === null ? {} : { sessionId: row.session_id }),
  ...(row.parent_run_id === undefined || row.parent_run_id === null || row.parent_run_id === ""
    ? {}
    : { parentRunId: row.parent_run_id }),
  ...(row.lane === null ? {} : { lane: row.lane }),
  ...(row.definition === null ? {} : { definition: row.definition }),
  ...(row.mode === null ? {} : { mode: row.mode }),
  ...(row.execution === null ? {} : { execution: row.execution }),
  status: row.status,
  ...(row.generation === null ? {} : { generation: row.generation }),
  feedCursor: row.feed_cursor,
  appliedControl: row.applied_control,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.terminal_at === null ? {} : { terminalAt: row.terminal_at }),
  ...(row.answer === null ? {} : { answer: row.answer }),
  ...(row.diagnostic === null ? {} : { diagnostic: row.diagnostic }),
  ...(row.last_seen_at === null ? {} : { lastSeenAt: row.last_seen_at }),
  ...(row.reap_reason === null ? {} : { reapReason: row.reap_reason }),
});

const storeOf = (row: RunStoreRecord): RunStoreRow => ({
  runId: row.run_id,
  storePath: row.store_path,
  lockPath: row.lock_path,
  generation: row.generation,
});

interface SettleRecord {
  readonly settled_run_id: string;
  readonly finished_sequence: number;
  readonly recipient_run_id: string;
  readonly outcome: string;
  readonly announced_at: number;
  readonly delivered_at: number | null;
  readonly delivery_reason: DeliveryReason | null;
}

const settleOf = (row: SettleRecord): SettleRow => ({
  settledRunId: row.settled_run_id,
  finishedSequence: row.finished_sequence,
  recipientRunId: row.recipient_run_id,
  outcome: row.outcome,
  announcedAt: row.announced_at,
  ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
  ...(row.delivery_reason === null ? {} : { deliveryReason: row.delivery_reason }),
});

const traceOf = (row: TraceRecord): TraceRow => ({
  runId: row.run_id,
  sequence: row.sequence,
  kind: row.kind,
  at: row.at,
  payload: row.payload,
});

const failed = (cause: unknown): ControlPlaneFailed => ControlPlaneFailed.make({ cause });

const upsertRunSql = `INSERT INTO runs (
  run_id, session_id, lane, definition, mode, execution, status, generation, feed_cursor,
  applied_control, created_at, updated_at, terminal_at, answer, diagnostic, last_seen_at,
  reap_reason, parent_run_id
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(run_id) DO UPDATE SET
  session_id = COALESCE(excluded.session_id, runs.session_id),
  parent_run_id = COALESCE(NULLIF(excluded.parent_run_id, ''), runs.parent_run_id),
  lane = COALESCE(excluded.lane, runs.lane),
  definition = COALESCE(excluded.definition, runs.definition),
  mode = COALESCE(excluded.mode, runs.mode),
  execution = COALESCE(excluded.execution, runs.execution),
  status = excluded.status,
  generation = COALESCE(excluded.generation, runs.generation),
  feed_cursor = MAX(runs.feed_cursor, excluded.feed_cursor),
  applied_control = MAX(runs.applied_control, excluded.applied_control),
  updated_at = excluded.updated_at,
  terminal_at = COALESCE(runs.terminal_at, excluded.terminal_at),
  answer = COALESCE(excluded.answer, runs.answer),
  diagnostic = COALESCE(excluded.diagnostic, runs.diagnostic),
  last_seen_at = COALESCE(excluded.last_seen_at, runs.last_seen_at),
  reap_reason = COALESCE(excluded.reap_reason, runs.reap_reason)`;

const runParams = (row: RunRow): readonly (string | number | null)[] => [
  row.runId,
  row.sessionId ?? null,
  row.lane ?? null,
  row.definition ?? null,
  row.mode ?? null,
  row.execution ?? null,
  row.status,
  row.generation ?? null,
  row.feedCursor,
  row.appliedControl,
  row.createdAt,
  row.updatedAt,
  row.terminalAt ?? null,
  row.answer ?? null,
  row.diagnostic ?? null,
  row.lastSeenAt ?? null,
  row.reapReason ?? null,
  row.parentRunId ?? "",
];

const upsertStoreSql = `INSERT INTO run_store (run_id, store_path, lock_path, generation)
VALUES (?, ?, ?, ?)
ON CONFLICT(run_id) DO UPDATE SET
  store_path = excluded.store_path,
  lock_path = excluded.lock_path,
  generation = excluded.generation`;

const upsertPlanSql = `INSERT INTO plans (run_id, plan, created_at) VALUES (?, ?, ?)
ON CONFLICT(run_id) DO UPDATE SET plan = excluded.plan`;

const readPlanSql = `SELECT plan FROM plans WHERE run_id = ?`;

const deletePlanSql = `DELETE FROM plans WHERE run_id = ?`;

// Expiry is the supervisor's: a row past its deadline is marked at the sweep's own
// clock, in the same transaction as the other table's. `deadline = 0` is no deadline.
const sweepExpiredGatesSql = `UPDATE gates SET status = 'expired', expired_at = ?
WHERE status = 'pending' AND deadline > 0 AND deadline <= ?`;

const sweepExpiredRequestsSql = `UPDATE requests SET status = 'expired', expired_at = ?
WHERE status = 'pending' AND deadline > 0 AND deadline <= ?`;

const upsertGateSql = `INSERT INTO gates (
  run_id, gate, status, requested_at, deadline, child_run_ids, decided_at, expired_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(run_id, gate) DO UPDATE SET
  status = CASE WHEN excluded.status = 'pending' THEN gates.status ELSE excluded.status END,
  requested_at = MIN(gates.requested_at, excluded.requested_at),
  deadline = excluded.deadline,
  child_run_ids = excluded.child_run_ids,
  decided_at = COALESCE(excluded.decided_at, gates.decided_at),
  expired_at = COALESCE(excluded.expired_at, gates.expired_at)`;

const upsertRequestSql = `INSERT INTO requests (
  run_id, request_id, status, questions, requested_at, deadline, decided_at, expired_at, answer
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(run_id, request_id) DO UPDATE SET
  status = CASE WHEN excluded.status = 'pending' THEN requests.status ELSE excluded.status END,
  questions = excluded.questions,
  requested_at = MIN(requests.requested_at, excluded.requested_at),
  deadline = excluded.deadline,
  decided_at = COALESCE(excluded.decided_at, requests.decided_at),
  expired_at = COALESCE(excluded.expired_at, requests.expired_at),
  answer = COALESCE(excluded.answer, requests.answer)`;

const allGatesSql = `SELECT * FROM gates ORDER BY requested_at ASC, run_id ASC, gate ASC`;

const upsertGroupSql = `INSERT INTO groups (
  group_id, run_id, mode, lane, policy, status, answer, diagnostic, opened_at, terminal_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(group_id) DO UPDATE SET
  run_id = excluded.run_id,
  mode = excluded.mode,
  lane = excluded.lane,
  policy = excluded.policy,
  status = CASE WHEN excluded.status = 'open' THEN groups.status ELSE excluded.status END,
  answer = COALESCE(excluded.answer, groups.answer),
  diagnostic = COALESCE(excluded.diagnostic, groups.diagnostic),
  opened_at = MIN(groups.opened_at, excluded.opened_at),
  terminal_at = COALESCE(groups.terminal_at, excluded.terminal_at)`;

const upsertGroupMemberSql = `INSERT INTO group_members (
  group_id, position, child_run_id, agent, task, max_turns, status, answer, diagnostic
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(group_id, position) DO UPDATE SET
  child_run_id = COALESCE(excluded.child_run_id, group_members.child_run_id),
  agent = excluded.agent,
  task = excluded.task,
  max_turns = COALESCE(excluded.max_turns, group_members.max_turns),
  status = excluded.status,
  answer = COALESCE(excluded.answer, group_members.answer),
  diagnostic = COALESCE(excluded.diagnostic, group_members.diagnostic)`;

const groupByIdSql = `SELECT * FROM groups WHERE group_id = ?`;

const groupByRunSql = `SELECT * FROM groups WHERE run_id = ?`;

const membersOfSql = `SELECT * FROM group_members WHERE group_id = ? ORDER BY position ASC`;

const allGroupsSql = `SELECT * FROM groups ORDER BY opened_at ASC, group_id ASC`;

const allGroupMembersSql = `SELECT m.*, g.run_id AS group_run_id FROM group_members m JOIN groups g ON g.group_id = m.group_id ORDER BY m.group_id ASC, m.position ASC`;

const groupParams = (row: GroupRow): readonly (string | number | null)[] => [
  row.groupId,
  row.runId,
  row.mode,
  row.lane,
  row.policy,
  row.status,
  row.answer ?? null,
  row.diagnostic ?? null,
  row.openedAt,
  row.terminalAt ?? null,
];

const groupMemberParams = (row: GroupMemberRow): readonly (string | number | null)[] => [
  row.groupId,
  row.position,
  row.childRunId ?? null,
  row.agent,
  row.task,
  row.maxTurns ?? null,
  row.status,
  row.answer ?? null,
  row.diagnostic ?? null,
];

const upsertSettleSql = `INSERT INTO settles (
  settled_run_id, finished_sequence, recipient_run_id, outcome, announced_at, delivered_at,
  delivery_reason
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(settled_run_id, finished_sequence, recipient_run_id) DO UPDATE SET
  outcome = excluded.outcome,
  announced_at = MIN(settles.announced_at, excluded.announced_at),
  delivered_at = COALESCE(settles.delivered_at, excluded.delivered_at),
  delivery_reason = COALESCE(excluded.delivery_reason, settles.delivery_reason)`;

const allSettlesSql = `SELECT settled_run_id, finished_sequence, recipient_run_id, outcome,
  announced_at, delivered_at, delivery_reason
FROM settles ORDER BY announced_at ASC, settled_run_id ASC, finished_sequence ASC, recipient_run_id ASC`;

const undeliveredSettlesSql = `SELECT settled_run_id, finished_sequence, recipient_run_id, outcome,
  announced_at, delivered_at, delivery_reason
FROM settles WHERE delivered_at IS NULL
ORDER BY announced_at ASC, settled_run_id ASC, finished_sequence ASC, recipient_run_id ASC`;

const markSettleDeliveredSql = `UPDATE settles SET delivered_at = ?, delivery_reason = ?
WHERE settled_run_id = ? AND finished_sequence = ? AND recipient_run_id = ? AND delivered_at IS NULL`;

const childRunsSql = `SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC, run_id ASC`;

const allRequestsSql = `SELECT * FROM requests ORDER BY requested_at ASC, run_id ASC, request_id ASC`;

const insertTraceSql = `INSERT OR IGNORE INTO trace (run_id, sequence, kind, at, payload)
VALUES (?, ?, ?, ?, ?)`;

const setCursorSql = `UPDATE runs SET feed_cursor = MAX(feed_cursor, ?), updated_at = ? WHERE run_id = ?`;

const readCursorSql = `SELECT feed_cursor AS cursor FROM runs WHERE run_id = ?`;

const allRunsSql = `SELECT * FROM runs ORDER BY created_at ASC, run_id ASC`;

const allStoresSql = `SELECT * FROM run_store ORDER BY run_id ASC`;

// A retired run keeps its row and loses what only its child needed: its trace rows
// and the row that names the store the pass removed with them.
const deleteTraceSql = `DELETE FROM trace WHERE run_id = ?`;

const deleteStoreSql = `DELETE FROM run_store WHERE run_id = ?`;

// A purged run's parks go too: a gate row for a run whose store is gone has no
// surface that can act on it. A settle the run is still owed is left for the
// delivery pass to close, so the fact is recorded rather than dropped.
const deleteGatesSql = `DELETE FROM gates WHERE run_id = ?`;

const deleteRequestsSql = `DELETE FROM requests WHERE run_id = ?`;

const deleteSettlesSql = `DELETE FROM settles WHERE delivered_at IS NOT NULL AND (settled_run_id = ? OR recipient_run_id = ?)`;

// A group is never a process, so its own row takes no lane slot; its members do.
const laneCountsSql = `SELECT lane, status, COUNT(*) AS count
FROM runs
WHERE lane IS NOT NULL AND COALESCE(mode, 'single') NOT IN ('fanout', 'review')
GROUP BY lane, status
ORDER BY lane ASC, status ASC`;

const spendByRunSql = `SELECT run_id,
  COALESCE(SUM(json_extract(payload, '$.input')), 0) AS input,
  COALESCE(SUM(json_extract(payload, '$.output')), 0) AS output,
  COALESCE(SUM(json_extract(payload, '$.cost')), 0) AS cost
FROM trace
WHERE kind = 'usage'
GROUP BY run_id
ORDER BY run_id ASC`;

const failuresByRunSql = `SELECT run_id, COUNT(*) AS count
FROM trace
WHERE kind = 'log' AND json_extract(payload, '$.level') = 'error'
GROUP BY run_id
ORDER BY run_id ASC`;

const transactionHandle = (raw: SqliteExecutor): PlaneTransaction => ({
  upsertRun: (row) =>
    Effect.tryPromise({
      try: () => raw.run(upsertRunSql, ...runParams(row)),
      catch: failed,
    }),
  upsertStore: (row) =>
    Effect.tryPromise({
      try: () => raw.run(upsertStoreSql, row.runId, row.storePath, row.lockPath, row.generation),
      catch: failed,
    }),
  upsertPlan: (runId, plan, createdAt) =>
    Effect.tryPromise({
      try: () => raw.run(upsertPlanSql, runId, plan, createdAt),
      catch: failed,
    }),
  insertTrace: (row) =>
    Effect.tryPromise({
      try: () =>
        raw.runCounted(insertTraceSql, row.runId, row.sequence, row.kind, row.at, row.payload),
      catch: failed,
    }).pipe(Effect.map((changes) => changes > 0)),
  setCursor: (runId, sequence, at) =>
    Effect.tryPromise({
      try: () => raw.run(setCursorSql, sequence, at, runId),
      catch: failed,
    }),
  readCursor: (runId) =>
    Effect.tryPromise({
      try: () => raw.get<{ cursor: number }>(readCursorSql, runId),
      catch: failed,
    }).pipe(Effect.map((row) => row?.cursor ?? 0)),
  readRun: (runId) =>
    Effect.tryPromise({
      try: () => raw.get<RunRecord>(`SELECT * FROM runs WHERE run_id = ?`, runId),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(runOf(row))))),
  markControlApplied: (id, at) =>
    Effect.tryPromise({
      try: () =>
        raw.runCounted(
          `UPDATE control_outbox SET applied_at = ? WHERE id = ? AND applied_at IS NULL`,
          at,
          id,
        ),
      catch: failed,
    }).pipe(Effect.map((changes) => changes > 0)),
  upsertGate: Effect.fnUntraced(function* (row: GateRow) {
    const children = yield* encodeChildIds(row.childRunIds ?? []).pipe(Effect.orDie);
    yield* Effect.tryPromise({
      try: () =>
        raw.run(
          upsertGateSql,
          row.runId,
          row.gate,
          row.status,
          row.requestedAt,
          row.deadline,
          children,
          row.decidedAt ?? null,
          row.expiredAt ?? null,
        ),
      catch: failed,
    });
  }),
  upsertRequest: (row) =>
    Effect.tryPromise({
      try: () =>
        raw.run(
          upsertRequestSql,
          row.runId,
          row.requestId,
          row.status,
          row.questions,
          row.requestedAt,
          row.deadline,
          row.decidedAt ?? null,
          row.expiredAt ?? null,
          row.answer ?? null,
        ),
      catch: failed,
    }),
  upsertGroup: (row) =>
    Effect.tryPromise({
      try: () => raw.run(upsertGroupSql, ...groupParams(row)),
      catch: failed,
    }),
  upsertGroupMember: (row) =>
    Effect.tryPromise({
      try: () => raw.run(upsertGroupMemberSql, ...groupMemberParams(row)),
      catch: failed,
    }),
  readGate: (runId, gate) =>
    Effect.tryPromise({
      try: () =>
        raw.get<GateRecord>(`SELECT * FROM gates WHERE run_id = ? AND gate = ?`, runId, gate),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(gateRowOf(row))))),
  readRequest: (runId, requestId) =>
    Effect.tryPromise({
      try: () =>
        raw.get<RequestRecord>(
          `SELECT * FROM requests WHERE run_id = ? AND request_id = ?`,
          runId,
          requestId,
        ),
      catch: failed,
    }).pipe(
      Effect.map((row) => (row === undefined ? Option.none() : Option.some(requestRowOf(row)))),
    ),
  upsertSettle: (row) =>
    Effect.tryPromise({
      try: () =>
        raw.run(
          upsertSettleSql,
          row.settledRunId,
          row.finishedSequence,
          row.recipientRunId,
          row.outcome,
          row.announcedAt,
          row.deliveredAt ?? null,
          row.deliveryReason ?? null,
        ),
      catch: failed,
    }),
  undeliveredSettles: () =>
    Effect.tryPromise({
      try: () => raw.all<SettleRecord>(undeliveredSettlesSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(settleOf))),
  markSettleDelivered: (settledRunId, finishedSequence, recipientRunId, reason, at) =>
    Effect.tryPromise({
      try: () =>
        raw.runCounted(
          markSettleDeliveredSql,
          at,
          reason,
          settledRunId,
          finishedSequence,
          recipientRunId,
        ),
      catch: failed,
    }).pipe(Effect.map((changes) => changes > 0)),
  readChildRuns: (parentRunId) =>
    Effect.tryPromise({
      try: () => raw.all<RunRecord>(childRunsSql, parentRunId),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(runOf))),
  allRuns: () =>
    Effect.tryPromise({
      try: () => raw.all<RunRecord>(allRunsSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(runOf))),
  allGates: () =>
    Effect.tryPromise({
      try: () => raw.all<GateRecord>(allGatesSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(gateRowOf))),
  allRequests: () =>
    Effect.tryPromise({
      try: () => raw.all<RequestRecord>(allRequestsSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(requestRowOf))),
});

const make = (db: NodeSqliteDatabase) => {
  const close = (): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({ try: () => db.close(), catch: failed });

  const transaction = <A>(
    use: (tx: PlaneTransaction) => Effect.Effect<A, ControlPlaneFailed>,
  ): Effect.Effect<A, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.transaction((raw) => Effect.runPromise(use(transactionHandle(raw)))),
      catch: (cause) => (Schema.is(ControlPlaneFailed)(cause) ? cause : failed(cause)),
    });

  const run = (runId: string): Effect.Effect<Option.Option<RunRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<RunRecord>(`SELECT * FROM runs WHERE run_id = ?`, runId),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(runOf(row)))));

  const store = (runId: string): Effect.Effect<Option.Option<RunStoreRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<RunStoreRecord>(`SELECT * FROM run_store WHERE run_id = ?`, runId),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(storeOf(row)))));

  const gateOf = (
    runId: string,
    gate: string,
  ): Effect.Effect<Option.Option<GateRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.get<GateRecord>(`SELECT * FROM gates WHERE run_id = ? AND gate = ?`, runId, gate),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(gateRowOf(row)))));

  const requestOf = (
    runId: string,
    requestId: string,
  ): Effect.Effect<Option.Option<RequestRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.get<RequestRecord>(
          `SELECT * FROM requests WHERE run_id = ? AND request_id = ?`,
          runId,
          requestId,
        ),
      catch: failed,
    }).pipe(
      Effect.map((row) => (row === undefined ? Option.none() : Option.some(requestRowOf(row)))),
    );

  const allGates = (): Effect.Effect<readonly GateRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<GateRecord>(allGatesSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(gateRowOf)));

  const allRequests = (): Effect.Effect<readonly RequestRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<RequestRecord>(allRequestsSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(requestRowOf)));

  const groupOf = (groupId: string): Effect.Effect<Option.Option<GroupRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<GroupRecord>(groupByIdSql, groupId),
      catch: failed,
    }).pipe(
      Effect.map((row) => (row === undefined ? Option.none() : Option.some(groupRowOf(row)))),
    );

  const groupByRun = (runId: string): Effect.Effect<Option.Option<GroupRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<GroupRecord>(groupByRunSql, runId),
      catch: failed,
    }).pipe(
      Effect.map((row) => (row === undefined ? Option.none() : Option.some(groupRowOf(row)))),
    );

  const membersOf = (
    groupId: string,
  ): Effect.Effect<readonly GroupMemberRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<GroupMemberRecord>(membersOfSql, groupId),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(groupMemberOf)));

  const allGroupMembers = (): Effect.Effect<readonly GroupMemberRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<GroupMemberRecord>(allGroupMembersSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(groupMemberOf)));

  const allGroups = (): Effect.Effect<readonly GroupRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<GroupRecord>(allGroupsSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(groupRowOf)));

  const upsertGroup = (row: GroupRow): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({ try: () => db.run(upsertGroupSql, ...groupParams(row)), catch: failed });

  const upsertGroupMember = (row: GroupMemberRow): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.run(upsertGroupMemberSql, ...groupMemberParams(row)),
      catch: failed,
    });

  const allRuns = (): Effect.Effect<readonly RunRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<RunRecord>(allRunsSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(runOf)));

  const allStores = (): Effect.Effect<readonly RunStoreRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<RunStoreRecord>(allStoresSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(storeOf)));

  const purgeRun = (runId: string): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.transaction(async (raw) => {
          await raw.run(deleteTraceSql, runId);
          await raw.run(deleteStoreSql, runId);
          // The plan names the run's task and prompt: it goes with the run's rows.
          await raw.run(deletePlanSql, runId);
          await raw.run(deleteGatesSql, runId);
          await raw.run(deleteRequestsSql, runId);
          await raw.run(deleteSettlesSql, runId, runId);
        }),
      catch: failed,
    });

  const laneCounts = (): Effect.Effect<readonly LaneCount[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<LaneCount>(laneCountsSql),
      catch: failed,
    }).pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ lane: row.lane, status: row.status, count: Number(row.count) })),
      ),
    );

  const spendByRun = (): Effect.Effect<readonly RunSpend[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<SpendRecord>(spendByRunSql),
      catch: failed,
    }).pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          runId: row.run_id,
          input: Number(row.input),
          output: Number(row.output),
          cost: Number(row.cost),
        })),
      ),
    );

  const failuresByRun = (): Effect.Effect<readonly RunFailures[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<FailuresRecord>(failuresByRunSql),
      catch: failed,
    }).pipe(
      Effect.map((rows) => rows.map((row) => ({ runId: row.run_id, count: Number(row.count) }))),
    );

  const upsertRun = (row: RunRow): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({ try: () => db.run(upsertRunSql, ...runParams(row)), catch: failed });

  const upsertStore = (row: RunStoreRow): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.run(upsertStoreSql, row.runId, row.storePath, row.lockPath, row.generation),
      catch: failed,
    });

  const upsertPlan = (
    runId: string,
    plan: string,
    createdAt: number,
  ): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.run(upsertPlanSql, runId, plan, createdAt),
      catch: failed,
    });

  const readPlan = (runId: string): Effect.Effect<Option.Option<string>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<{ plan: string }>(readPlanSql, runId),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(row.plan))));

  const deletePlan = (runId: string): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.run(deletePlanSql, runId),
      catch: failed,
    });

  const sweepExpired = (now: number): Effect.Effect<number, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          const gates = await tx.runCounted(sweepExpiredGatesSql, now, now);
          const requests = await tx.runCounted(sweepExpiredRequestsSql, now, now);
          return gates + requests;
        }),
      catch: failed,
    });

  const traceRows = (runId: string): Effect.Effect<readonly TraceRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.all<TraceRecord>(
          `SELECT * FROM trace WHERE run_id = ? ORDER BY sequence ASC, kind ASC`,
          runId,
        ),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(traceOf)));

  const traceCount = (runId: string): Effect.Effect<number, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM trace WHERE run_id = ?`, runId),
      catch: failed,
    }).pipe(Effect.map((row) => row?.count ?? 0));

  const enqueueControl = (row: {
    readonly runId: string;
    readonly kind: string;
    readonly payload: string;
    readonly requestId: string;
    readonly createdAt: number;
  }): Effect.Effect<number, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          await tx.run(
            `INSERT OR IGNORE INTO control_outbox (run_id, kind, payload, request_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            row.runId,
            row.kind,
            row.payload,
            row.requestId,
            row.createdAt,
          );
          const found = await tx.get<{ id: number }>(
            `SELECT id FROM control_outbox WHERE request_id = ?`,
            row.requestId,
          );
          if (found === undefined) throw new Error("the control row did not insert");
          return found.id;
        }),
      catch: failed,
    });

  const pendingControls = (
    runId: string,
    from: number,
  ): Effect.Effect<readonly ControlRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.all<ControlRecord>(
          `SELECT * FROM control_outbox WHERE run_id = ? AND id > ? ORDER BY id ASC`,
          runId,
          from,
        ),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(controlOf)));

  const allPendingControls = (): Effect.Effect<readonly ControlRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.all<ControlRecord>(
          `SELECT * FROM control_outbox WHERE applied_at IS NULL ORDER BY id ASC`,
        ),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(controlOf)));

  const countPendingControls = (runId: string): Effect.Effect<number, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM control_outbox WHERE run_id = ? AND applied_at IS NULL`,
          runId,
        ),
      catch: failed,
    }).pipe(Effect.map((row) => row?.count ?? 0));

  const upsertSettle = (row: SettleRow): Effect.Effect<void, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.run(
          upsertSettleSql,
          row.settledRunId,
          row.finishedSequence,
          row.recipientRunId,
          row.outcome,
          row.announcedAt,
          row.deliveredAt ?? null,
          row.deliveryReason ?? null,
        ),
      catch: failed,
    });

  const undeliveredSettles = (): Effect.Effect<readonly SettleRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<SettleRecord>(undeliveredSettlesSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(settleOf)));

  const allSettles = (): Effect.Effect<readonly SettleRow[], ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.all<SettleRecord>(allSettlesSql),
      catch: failed,
    }).pipe(Effect.map((rows) => rows.map(settleOf)));

  const markSettleDelivered = (
    settledRunId: string,
    finishedSequence: number,
    recipientRunId: string,
    reason: DeliveryReason,
    at: number,
  ): Effect.Effect<boolean, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.runCounted(
          markSettleDeliveredSql,
          at,
          reason,
          settledRunId,
          finishedSequence,
          recipientRunId,
        ),
      catch: failed,
    }).pipe(Effect.map((changes) => changes > 0));

  const controlRow = (id: number): Effect.Effect<Option.Option<ControlRow>, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () => db.get<ControlRecord>(`SELECT * FROM control_outbox WHERE id = ?`, id),
      catch: failed,
    }).pipe(Effect.map((row) => (row === undefined ? Option.none() : Option.some(controlOf(row)))));

  const markControlApplied = (id: number, at: number): Effect.Effect<boolean, ControlPlaneFailed> =>
    Effect.tryPromise({
      try: () =>
        db.runCounted(
          `UPDATE control_outbox SET applied_at = ? WHERE id = ? AND applied_at IS NULL`,
          at,
          id,
        ),
      catch: failed,
    }).pipe(Effect.map((changes) => changes > 0));

  return {
    transaction,
    run,
    store,
    gateOf,
    requestOf,
    allGates,
    allRequests,
    groupOf,
    groupByRun,
    membersOf,
    allGroups,
    allGroupMembers,
    allRuns,
    laneCounts,
    spendByRun,
    failuresByRun,
    upsertRun,
    upsertStore,
    upsertPlan,
    readPlan,
    deletePlan,
    sweepExpired,
    upsertGate: Effect.fnUntraced(function* (row: GateRow) {
      const children = yield* encodeChildIds(row.childRunIds ?? []).pipe(Effect.orDie);
      yield* Effect.tryPromise({
        try: () =>
          db.run(
            upsertGateSql,
            row.runId,
            row.gate,
            row.status,
            row.requestedAt,
            row.deadline,
            children,
            row.decidedAt ?? null,
            row.expiredAt ?? null,
          ),
        catch: failed,
      });
    }),
    upsertRequest: (row: RequestRow): Effect.Effect<void, ControlPlaneFailed> =>
      Effect.tryPromise({
        try: () =>
          db.run(
            upsertRequestSql,
            row.runId,
            row.requestId,
            row.status,
            row.questions,
            row.requestedAt,
            row.deadline,
            row.decidedAt ?? null,
            row.expiredAt ?? null,
            row.answer ?? null,
          ),
        catch: failed,
      }),
    upsertGroup,
    upsertGroupMember,
    allStores,
    purgeRun,
    traceRows,
    traceCount,
    enqueueControl,
    pendingControls,
    allPendingControls,
    countPendingControls,
    controlRow,
    markControlApplied,
    upsertSettle,
    undeliveredSettles,
    allSettles,
    markSettleDelivered,
    close,
  };
};

/**
 * The service over one connection the caller opened: the read-only reader owns
 * its own open, so it takes the plane's maps and SQL without the read-write layer.
 */
export const controlPlaneOf = (db: NodeSqliteDatabase): ControlPlane["Service"] => make(db);

const ControlPlaneFromPathLayer = (
  path: string,
): Layer.Layer<ControlPlane, ControlPlaneOpenFailed> =>
  Layer.effect(
    ControlPlane,
    Effect.gen(function* () {
      return yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const db = await openNodeSqliteDatabase(path, { busyTimeoutMs: 5_000 });
            for (const statement of DDL) await db.exec(statement);
            await db.run(
              `INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`,
              SCHEMA_VERSION_KEY,
              String(SCHEMA_VERSION),
            );
            return ControlPlane.of(make(db));
          },
          catch: (cause) => ControlPlaneOpenFailed.make({ cause }),
        }),
        (plane) => plane.close().pipe(Effect.orDie),
      );
    }),
  );

export class ControlPlane extends Context.Service<
  ControlPlane,
  {
    readonly transaction: <A>(
      use: (tx: PlaneTransaction) => Effect.Effect<A, ControlPlaneFailed>,
    ) => Effect.Effect<A, ControlPlaneFailed>;
    readonly run: (runId: string) => Effect.Effect<Option.Option<RunRow>, ControlPlaneFailed>;
    readonly store: (
      runId: string,
    ) => Effect.Effect<Option.Option<RunStoreRow>, ControlPlaneFailed>;
    readonly allRuns: () => Effect.Effect<readonly RunRow[], ControlPlaneFailed>;
    /** Every run-to-store row: one read, so a pass over the runs costs one query. */
    readonly allStores: () => Effect.Effect<readonly RunStoreRow[], ControlPlaneFailed>;
    /** Drop a run's trace rows and its run-to-store row in one transaction; the run row stays. */
    readonly purgeRun: (runId: string) => Effect.Effect<void, ControlPlaneFailed>;
    readonly gateOf: (
      runId: string,
      gate: string,
    ) => Effect.Effect<Option.Option<GateRow>, ControlPlaneFailed>;
    readonly requestOf: (
      runId: string,
      requestId: string,
    ) => Effect.Effect<Option.Option<RequestRow>, ControlPlaneFailed>;
    readonly allGates: () => Effect.Effect<readonly GateRow[], ControlPlaneFailed>;
    readonly allRequests: () => Effect.Effect<readonly RequestRow[], ControlPlaneFailed>;
    readonly laneCounts: () => Effect.Effect<readonly LaneCount[], ControlPlaneFailed>;
    readonly spendByRun: () => Effect.Effect<readonly RunSpend[], ControlPlaneFailed>;
    readonly failuresByRun: () => Effect.Effect<readonly RunFailures[], ControlPlaneFailed>;
    readonly upsertRun: (row: RunRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly upsertStore: (row: RunStoreRow) => Effect.Effect<void, ControlPlaneFailed>;
    /** The launch plan JSON a restart replays, never the provider configuration. */
    readonly upsertPlan: (
      runId: string,
      plan: string,
      createdAt: number,
    ) => Effect.Effect<void, ControlPlaneFailed>;
    readonly readPlan: (runId: string) => Effect.Effect<Option.Option<string>, ControlPlaneFailed>;
    readonly deletePlan: (runId: string) => Effect.Effect<void, ControlPlaneFailed>;
    /** Mark every pending gate and request past its deadline expired; the rows changed. */
    readonly sweepExpired: (now: number) => Effect.Effect<number, ControlPlaneFailed>;
    readonly upsertGate: (row: GateRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly upsertGroup: (row: GroupRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly upsertGroupMember: (row: GroupMemberRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly upsertRequest: (row: RequestRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly groupOf: (
      groupId: string,
    ) => Effect.Effect<Option.Option<GroupRow>, ControlPlaneFailed>;
    /** The group whose own run row is `runId`; a member's parent names it. */
    readonly groupByRun: (
      runId: string,
    ) => Effect.Effect<Option.Option<GroupRow>, ControlPlaneFailed>;
    readonly membersOf: (
      groupId: string,
    ) => Effect.Effect<readonly GroupMemberRow[], ControlPlaneFailed>;
    readonly allGroups: () => Effect.Effect<readonly GroupRow[], ControlPlaneFailed>;
    /** Every member, with its group's run id: the session listing folds them under the group. */
    readonly allGroupMembers: () => Effect.Effect<readonly GroupMemberRow[], ControlPlaneFailed>;
    readonly traceRows: (runId: string) => Effect.Effect<readonly TraceRow[], ControlPlaneFailed>;
    readonly traceCount: (runId: string) => Effect.Effect<number, ControlPlaneFailed>;
    readonly enqueueControl: (row: {
      readonly runId: string;
      readonly kind: string;
      readonly payload: string;
      readonly requestId: string;
      readonly createdAt: number;
    }) => Effect.Effect<number, ControlPlaneFailed>;
    readonly pendingControls: (
      runId: string,
      from: number,
    ) => Effect.Effect<readonly ControlRow[], ControlPlaneFailed>;
    readonly allPendingControls: () => Effect.Effect<readonly ControlRow[], ControlPlaneFailed>;
    readonly countPendingControls: (runId: string) => Effect.Effect<number, ControlPlaneFailed>;
    readonly controlRow: (
      id: number,
    ) => Effect.Effect<Option.Option<ControlRow>, ControlPlaneFailed>;
    readonly markControlApplied: (
      id: number,
      at: number,
    ) => Effect.Effect<boolean, ControlPlaneFailed>;
    readonly upsertSettle: (row: SettleRow) => Effect.Effect<void, ControlPlaneFailed>;
    readonly undeliveredSettles: () => Effect.Effect<readonly SettleRow[], ControlPlaneFailed>;
    /** Every settle row, delivered or not: one row per finished run and recipient. */
    readonly allSettles: () => Effect.Effect<readonly SettleRow[], ControlPlaneFailed>;
    readonly markSettleDelivered: (
      settledRunId: string,
      finishedSequence: number,
      recipientRunId: string,
      reason: DeliveryReason,
      at: number,
    ) => Effect.Effect<boolean, ControlPlaneFailed>;
    readonly close: () => Effect.Effect<void, ControlPlaneFailed>;
  }
>()("@ftrdotdev/pi-delegates/control/plane/ControlPlane") {}
/** The supervisor's one read-write handle, opened once per build and closed by the layer's scope. */
export const ControlPlaneLayer = (
  path: string,
): Layer.Layer<ControlPlane, ControlPlaneOpenFailed> => ControlPlaneFromPathLayer(path);
/** An in-memory plane for a row-behaviour test; the rows are the subject. */
export const ControlPlaneTestLayer = (
  path = ":memory:",
): Layer.Layer<ControlPlane, ControlPlaneOpenFailed> => ControlPlaneFromPathLayer(path);
