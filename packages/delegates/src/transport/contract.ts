import { Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { AgentDefinition } from "../domain/definitions.ts";
import { POLICY_ENV_MODES } from "../domain/policy.ts";
import { HostDefaultsSchema, RunResultSchema } from "../domain/run-records.ts";
import { LaunchRequestSchema } from "../domain/orchestration/launch.ts";
import { ToolkitRecord } from "../domain/toolkit.ts";
import { SkillRecord } from "../domain/skills.ts";
import { RunLifecycle } from "../control/schema.ts";

/**
 * The wire between the supervisor and one child. One group, four members:
 * three calls upward (`bootstrap`, `publish`, `launchRun`) and one server
 * stream downward (`control`). Both graphs compile against this module, so a
 * procedure's payload exists here and nowhere else.
 */

export const CONTRACT_VERSION = 1 as const;

/**
 * The policy a run was claimed under, resolved by the supervisor: the mode the
 * child's environment renders in and the roots a delegated tool call is compared
 * against. Both lists are absolute and lexically expanded when the frame is built
 * (D2, D31).
 */
export const ResolvedPolicy = Schema.Struct({
  env: Schema.Literals(POLICY_ENV_MODES),
  paths: Schema.Struct({
    deny: Schema.Array(Schema.String),
    allow: Schema.Array(Schema.String),
  }),
});
export type ResolvedPolicy = typeof ResolvedPolicy.Type;

/** The provider configuration the frame carries once: memory only, never a store or a log. */
export const ProviderConfiguration = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  baseUrl: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The one crossing. It is `Redacted` so a frame value never stringifies the secret. */
  apiKey: Schema.Redacted(Schema.String),
});
export type ProviderConfiguration = typeof ProviderConfiguration.Type;

/** Everything the child needs to commit a run's opening records itself (D2, Q4). */
export const LaunchPlan = Schema.Struct({
  request: LaunchRequestSchema,
  definition: AgentDefinition,
  toolkit: ToolkitRecord,
  maxTurns: Schema.Finite,
  prompt: Schema.String,
  /** The policy resolved at claim; the durable copy is the control plane's plan row (D24). */
  policy: ResolvedPolicy,
});
export type LaunchPlan = typeof LaunchPlan.Type;

/** What the child dials in with. It carries no credential; plan and provider arrive on the answer. */
export const SpawnIdentity = Schema.Struct({
  version: Schema.Literal(CONTRACT_VERSION),
  runId: Schema.String,
  sessionId: Schema.String,
  token: Schema.String,
  cwd: Schema.String,
  storePath: Schema.String,
  lockPath: Schema.String,
});
export type SpawnIdentity = typeof SpawnIdentity.Type;

/** The spawn frame the supervisor answers with, including both resume cursors. */
export const BootstrapFrame = Schema.Struct({
  plan: LaunchPlan,
  provider: ProviderConfiguration,
  /**
   * The policy in force for this run, read by the child and never by a config file
   * (D18). Required: an absent value would decode as "nothing denied" (D27).
   */
  policy: ResolvedPolicy,
  /**
   * The metadata for the skills this run declares. Only metadata crosses: a body
   * stays on disk and the child reads it with its read tool.
   */
  skills: Schema.Array(SkillRecord),
  /** The supervisor's per-run feed cursor: the child replays records after it. */
  resumeFrom: Schema.Finite,
  /** The child subscribes to control after this id. */
  lastAppliedControl: Schema.Finite,
});
export type BootstrapFrame = typeof BootstrapFrame.Type;

const recordFields = {
  runId: Schema.String,
  /** The child store's committed sequence: the fold's cursor and the trace identity. */
  sequence: Schema.Finite,
  at: Schema.Finite,
};

export const StateRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("state"),
  status: RunLifecycle,
  /** The terminal result a completed run produced; absent while live or after a fault. */
  outcome: Schema.optional(RunResultSchema),
  /** The failure text a failed or orphaned run recorded; absent otherwise. */
  diagnostic: Schema.optional(Schema.String),
});
export type StateRecord = typeof StateRecord.Type;

/** Liveness only; the fold writes `last_seen_at`, never a trace row. */
export const HeartbeatRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("heartbeat"),
});
export type HeartbeatRecord = typeof HeartbeatRecord.Type;

export const LogRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("log"),
  level: Schema.Literals(["debug", "info", "warn", "error"]),
  code: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type LogRecord = typeof LogRecord.Type;

export const UsageRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("usage"),
  input: Schema.Finite,
  output: Schema.Finite,
  cost: Schema.Finite,
});
export type UsageRecord = typeof UsageRecord.Type;

export const GatePendingRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("gate"),
  gate: Schema.String,
  /** The gate document's own clock; the supervisor refuses a decision past it. */
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
  /** Every child run whose conversation reached this gate; empty for a single launch. */
  childRunIds: Schema.Array(Schema.String),
});
export type GatePendingRecord = typeof GatePendingRecord.Type;

export const RequestPendingRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("request"),
  requestId: Schema.String,
  /** The questions as the request document holds them. */
  questions: Schema.String,
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
});
export type RequestPendingRecord = typeof RequestPendingRecord.Type;

export const ControlAppliedRecord = Schema.Struct({
  ...recordFields,
  kind: Schema.Literal("controlApplied"),
  controlId: Schema.Finite,
  /** The control message's own idempotency key. */
  requestId: Schema.String,
});
export type ControlAppliedRecord = typeof ControlAppliedRecord.Type;

/** Every record a child publishes, in one closed union: the seven kinds. */
export const PublishedRecord = Schema.Union([
  StateRecord,
  HeartbeatRecord,
  LogRecord,
  UsageRecord,
  GatePendingRecord,
  RequestPendingRecord,
  ControlAppliedRecord,
]);
export type PublishedRecord = typeof PublishedRecord.Type;

/** One upward batch; the run id and token are on every call, never on one record. */
export const PublishBatch = Schema.Struct({
  runId: Schema.String,
  token: Schema.String,
  records: Schema.Array(PublishedRecord),
});
export type PublishBatch = typeof PublishBatch.Type;

export const PublishAck = Schema.Struct({
  runId: Schema.String,
  /** The plane's feed cursor after the fold. */
  applied: Schema.Finite,
});
export type PublishAck = typeof PublishAck.Type;

const controlFields = {
  /** The control-outbox row id the child reports applied. */
  id: Schema.Finite,
  runId: Schema.String,
  /** The action's idempotency key; a repeated message carries the same value. */
  requestId: Schema.String,
};

export const SteerMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("steer"),
  message: Schema.String,
});
export const PauseMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("pause"),
});
export const StopMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("stop"),
});
export const GateDecisionMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("gate"),
  gate: Schema.String,
  decision: Schema.Literals(["approve", "deny"]),
});
export const DeclineMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("decline"),
  /** The parked `ask` whose dialog was cancelled. */
  askId: Schema.String,
});
export const AnswerMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("answer"),
  /** The parked `ask` this answer resolves. */
  askId: Schema.String,
  answer: Schema.String,
});
export const SettleMessage = Schema.Struct({
  ...controlFields,
  kind: Schema.Literal("settle"),
  settledRunId: Schema.String,
  sequence: Schema.Finite,
  outcome: RunResultSchema,
});

/** The closed downward union: steer, pause, stop, gate decision, answer, decline, settle. */
export const ControlMessage = Schema.Union([
  SteerMessage,
  PauseMessage,
  StopMessage,
  GateDecisionMessage,
  AnswerMessage,
  DeclineMessage,
  SettleMessage,
]);
export type ControlMessage = typeof ControlMessage.Type;

/** A refusal crosses as a value; the transport itself succeeded. */
export const Refusal = Schema.Struct({
  code: Schema.String,
  detail: Schema.String,
});
export type Refusal = typeof Refusal.Type;

/** A workflow child asking the supervisor to mint a sibling; no nested process. */
export const SiblingLaunch = Schema.Struct({
  runId: Schema.String,
  token: Schema.String,
  request: LaunchRequestSchema,
  host: HostDefaultsSchema,
});
export type SiblingLaunch = typeof SiblingLaunch.Type;

/** A control subscription: serve after the child's applied cursor. */
export const ResumeControls = Schema.Struct({
  runId: Schema.String,
  token: Schema.String,
  from: Schema.Finite,
});
export type ResumeControls = typeof ResumeControls.Type;

/**
 * The one group. Calls go up, one stream comes down, and no run has an
 * address of its own (T1).
 */
export const SessionRpc = RpcGroup.make(
  Rpc.make("bootstrap", {
    payload: SpawnIdentity,
    success: Schema.Result(BootstrapFrame, Refusal),
  }),
  Rpc.make("publish", {
    payload: PublishBatch,
    success: Schema.Result(PublishAck, Refusal),
  }),
  Rpc.make("launchRun", {
    payload: SiblingLaunch,
    success: Schema.Result(Schema.String, Refusal),
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("control", {
    payload: ResumeControls,
    success: ControlMessage,
    stream: true,
  }),
);

/** The client-side call surface, as the child link reads it. */
export type SessionClient = RpcClient.FromGroup<typeof SessionRpc>;
