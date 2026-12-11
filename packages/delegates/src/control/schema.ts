import { Option, Schema, String as EffectString } from "effect";

/**
 * The control plane's relational shape, as plain SQL and the row types the
 * plane maps. Pure: no connection, no Effect service, no time.
 */

export const SCHEMA_VERSION = 1 as const;

/** The three non-terminal states and the four terminal ones (T9). */
export const RunLifecycle = Schema.Literals([
  "claimed",
  "running",
  "parked",
  "answered",
  "failed",
  "stopped",
  "denied",
]);
export type RunLifecycle = typeof RunLifecycle.Type;

const TERMINAL: ReadonlySet<RunLifecycle> = new Set(["answered", "failed", "stopped", "denied"]);

export const isTerminalLifecycle = (state: RunLifecycle): boolean => TERMINAL.has(state);

/** The four kinds a trace row is identified by, alongside run and sequence. */
export const TraceKind = Schema.Literals([
  "state",
  "log",
  "usage",
  "gate",
  "request",
  "controlApplied",
]);
export type TraceKind = typeof TraceKind.Type;

export interface RunRow {
  readonly runId: string;
  readonly sessionId?: string | undefined;
  readonly lane?: string | undefined;
  /** The definition the claim resolved; empty on a row written before the claim recorded it. */
  readonly definition?: string | undefined;
  /** The launch mode (`wait`, `detached`, `workflow`); absent on an old row. */
  readonly mode?: string | undefined;
  /** The launch kind (`wait`, `workflow`); absent means `wait`. */
  readonly execution?: string | undefined;
  readonly status: RunLifecycle;
  readonly generation?: string | undefined;
  readonly feedCursor: number;
  readonly appliedControl: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly terminalAt?: number | undefined;
  /** The answer a completed run produced, folded from its terminal state record. */
  readonly answer?: string | undefined;
  /** The failure text a terminal record carried, when no result held one. */
  readonly diagnostic?: string | undefined;
  readonly lastSeenAt?: number | undefined;
  readonly reapReason?: string | undefined;
  /** The run that launched this one; absent on a root run and on a row written before the column.
   * Stored as the empty string, so the column is never null. */
  readonly parentRunId?: string | undefined;
}

/** Why a settle row needed no control message, or how it earned its delivery. */
export type DeliveryReason = "applied" | "terminal_recipient" | "projection_only";

/**
 * One settle fact owed to a child of the settled run: the run's terminal outcome,
 * written by the fold, delivered as a control message, and marked when the
 * recipient answers or when the plane itself is the backstop.
 */
export interface SettleRow {
  readonly settledRunId: string;
  readonly finishedSequence: number;
  readonly recipientRunId: string;
  /** The settled run's outcome as JSON: a `RunResult`, or the diagnostic that replaced it. */
  readonly outcome: string;
  readonly announcedAt: number;
  readonly deliveredAt?: number | undefined;
  readonly deliveryReason?: DeliveryReason | undefined;
}

/** A gate's life at the supervisor: the child's document decides, the plane records. */
export type GateStatus = "pending" | "approved" | "denied" | "expired";

/** One parked gate, folded from the child's pending record and the supervisor's decision. */
export interface GateRow {
  readonly runId: string;
  readonly gate: string;
  readonly status: GateStatus;
  readonly requestedAt: number;
  readonly deadline: number;
  /** Every child run whose conversation reached this gate; absent when none. */
  readonly childRunIds?: readonly string[] | undefined;
  /** When the supervisor decided it, or null while pending. */
  readonly decidedAt?: number | undefined;
  /** When the supervisor found it past its deadline. */
  readonly expiredAt?: number | undefined;
}

/** A request's life at the supervisor. */
export type RequestStatus = "pending" | "answered" | "expired" | "cancelled";

/** One parked request, folded from the child's pending record and the supervisor's answer. */
export interface RequestRow {
  readonly runId: string;
  readonly requestId: string;
  readonly status: RequestStatus;
  /** The questions as the request document held them, one JSON string. */
  readonly questions: string;
  readonly requestedAt: number;
  readonly deadline: number;
  readonly decidedAt?: number | undefined;
  readonly expiredAt?: number | undefined;
  readonly answer?: string | undefined;
}

/** A group's life at the supervisor: opened, then one terminal state. */
export const GroupStatus = Schema.Literals(["open", "answered", "failed"]);
export type GroupStatus = typeof GroupStatus.Type;

/** How a group treats its first failing member. */
export const GroupPolicy = Schema.Literals(["allSettled", "failFast"]);
export type GroupPolicy = typeof GroupPolicy.Type;

/** A member is `queued` before the supervisor claims a child for it, then follows the run. */
export const GroupMemberStatus = Schema.Literals([
  "queued",
  "claimed",
  "running",
  "parked",
  "answered",
  "failed",
  "stopped",
  "denied",
]);
export type GroupMemberStatus = typeof GroupMemberStatus.Type;

const TERMINAL_MEMBER: ReadonlySet<GroupMemberStatus> = new Set([
  "answered",
  "failed",
  "stopped",
  "denied",
]);

export const isTerminalMemberStatus = (status: GroupMemberStatus): boolean =>
  TERMINAL_MEMBER.has(status);

/** One group: the run it speaks for, its lane, its policy and its terminal rollup. */
export interface GroupRow {
  readonly groupId: string;
  /** The group's own run row; a member's `parent_run_id` names it. */
  readonly runId: string;
  /** `fanout` or `review`: the launch kind the group was opened for. */
  readonly mode: string;
  readonly lane: string;
  readonly policy: GroupPolicy;
  readonly status: GroupStatus;
  readonly answer?: string | undefined;
  readonly diagnostic?: string | undefined;
  readonly openedAt: number;
  readonly terminalAt?: number | undefined;
}

/**
 * One member of a group, in the order the group names it. `childRunId` is absent
 * until the supervisor claims a child, so `position` is the row's identity.
 */
export interface GroupMemberRow {
  readonly groupId: string;
  /** The group's own run id; filled by the session-wide read, absent in a per-group one. */
  readonly groupRunId?: string | undefined;
  /** One-based, so `child <position> failed` names the member a person sees. */
  readonly position: number;
  readonly childRunId?: string | undefined;
  readonly agent: string;
  readonly task: string;
  readonly maxTurns?: number | undefined;
  readonly status: GroupMemberStatus;
  readonly answer?: string | undefined;
  readonly diagnostic?: string | undefined;
}

/** The ledger of which store belongs to which run; it survives a restart. */
export interface RunStoreRow {
  readonly runId: string;
  readonly storePath: string;
  readonly lockPath: string;
  readonly generation: string;
}

export interface TraceRow {
  readonly runId: string;
  readonly sequence: number;
  readonly kind: TraceKind;
  readonly at: number;
  readonly payload: string;
}

/** One durable control message: the row exists before the stream can carry it. */
export interface ControlRow {
  readonly id: number;
  readonly runId: string;
  readonly kind: string;
  /** The message without its id; the row id is the message id. */
  readonly payload: string;
  readonly requestId: string;
  readonly createdAt: number;
  readonly appliedAt?: number | undefined;
}

/** One trace row's identity: a replay of the same record is the same row. */
export const traceKey = (runId: string, sequence: number, kind: TraceKind): string =>
  `${runId}\u0000${sequence}\u0000${kind}`;

/** The settle a control row names, when its request id names one. */
export interface SettleRef {
  readonly settledRunId: string;
  readonly finishedSequence: number;
}

/**
 * The one request id a settle delivery carries: the settled run and its sequence.
 * A redelivery is therefore the same outbox row, and the child's applied record
 * names the settle row it closes.
 */
export const settleRequestId = (settledRunId: string, finishedSequence: number): string =>
  `settle:${settledRunId}:${finishedSequence}`;

/** A settle's tail: the sequence as the writer writes it, and nothing else. */
const DIGITS = /^\d+$/;

export const settleRefOf = (requestId: string): SettleRef | undefined => {
  const prefix = "settle:";
  if (!EffectString.startsWith(requestId, prefix)) return undefined;
  const rest = EffectString.slice(requestId, prefix.length);
  // A run id may itself hold colons, so the last one separates the sequence.
  const colon = Option.getOrUndefined(EffectString.lastIndexOf(rest, ":"));
  if (colon === undefined) return undefined;
  const settledRunId = EffectString.slice(rest, 0, colon);
  // The writer only ever writes a plain non-negative integer, so a tail that is not
  // digits names no settle rather than a sequence no row could match.
  const tail = EffectString.slice(rest, colon + 1);
  if (settledRunId.length === 0 || !DIGITS.test(tail)) return undefined;
  const finishedSequence = Number(tail);
  if (!Number.isSafeInteger(finishedSequence)) return undefined;
  return { settledRunId, finishedSequence };
};

export const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    session_id TEXT,
    parent_run_id TEXT NOT NULL DEFAULT '',
    lane TEXT,
    definition TEXT,
    mode TEXT,
    execution TEXT,
    status TEXT NOT NULL,
    generation TEXT,
    feed_cursor INTEGER NOT NULL DEFAULT 0,
    applied_control INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    terminal_at INTEGER,
    answer TEXT,
    diagnostic TEXT,
    last_seen_at INTEGER,
    reap_reason TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS groups (
    group_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    lane TEXT NOT NULL,
    policy TEXT NOT NULL,
    status TEXT NOT NULL,
    answer TEXT,
    diagnostic TEXT,
    opened_at INTEGER NOT NULL,
    terminal_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS groups_by_run ON groups(run_id)`,
  `CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    child_run_id TEXT,
    agent TEXT NOT NULL,
    task TEXT NOT NULL,
    max_turns INTEGER,
    status TEXT NOT NULL,
    answer TEXT,
    diagnostic TEXT,
    PRIMARY KEY (group_id, position)
  )`,
  `CREATE VIEW IF NOT EXISTS group_children AS
    SELECT m.group_id, m.position, m.agent, m.status AS member_status, m.child_run_id,
      r.run_id, r.lane, r.definition, r.status AS run_status, r.created_at, r.updated_at,
      r.terminal_at, r.answer AS run_answer, r.diagnostic AS run_diagnostic
    FROM group_members m LEFT JOIN runs r ON r.run_id = m.child_run_id`,
  `CREATE TABLE IF NOT EXISTS run_store (
    run_id TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
    store_path TEXT NOT NULL,
    lock_path TEXT NOT NULL,
    generation TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plans (
    run_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS trace (
    run_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS gates (
    run_id TEXT NOT NULL,
    gate TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    child_run_ids TEXT NOT NULL DEFAULT '[]',
    decided_at INTEGER,
    expired_at INTEGER,
    PRIMARY KEY (run_id, gate)
  )`,
  `CREATE TABLE IF NOT EXISTS requests (
    run_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    status TEXT NOT NULL,
    questions TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    decided_at INTEGER,
    expired_at INTEGER,
    answer TEXT,
    PRIMARY KEY (run_id, request_id)
  )`,
  `CREATE VIEW IF NOT EXISTS pending_gate AS
    SELECT run_id, gate, status, requested_at, deadline FROM gates WHERE status = 'pending'`,
  `CREATE VIEW IF NOT EXISTS pending_request AS
    SELECT run_id, request_id, status, questions, requested_at, deadline
    FROM requests WHERE status = 'pending'`,
  `CREATE TABLE IF NOT EXISTS settles (
    settled_run_id TEXT NOT NULL,
    finished_sequence INTEGER NOT NULL,
    recipient_run_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    announced_at INTEGER NOT NULL,
    delivered_at INTEGER,
    delivery_reason TEXT,
    PRIMARY KEY (settled_run_id, finished_sequence, recipient_run_id)
  )`,
  `CREATE VIEW IF NOT EXISTS undelivered_settles AS
    SELECT settled_run_id, finished_sequence, recipient_run_id, outcome, announced_at
    FROM settles WHERE delivered_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS control_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    applied_at INTEGER
  )`,
];

export const SCHEMA_VERSION_KEY = "schema_version";
