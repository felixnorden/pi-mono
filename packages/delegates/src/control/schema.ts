import { Schema } from "effect";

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

export const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    session_id TEXT,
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
  `CREATE TABLE IF NOT EXISTS run_store (
    run_id TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
    store_path TEXT NOT NULL,
    lock_path TEXT NOT NULL,
    generation TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS trace (
    run_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence, kind)
  )`,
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
