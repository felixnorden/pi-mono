/* oxlint-disable effecttsgo/async-function -- the gate tool's execute and cancel are ToolRegistration members */
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  defineSignal,
  type JsonObject,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  Array as EffectArray,
  Effect,
  Predicate,
  Schema,
  String as EffectString,
  Option,
} from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import type { SessionAccess } from "../../runtime/access.ts";
import { CommitService, type Committer } from "../../runtime/commit.ts";
import { operationContext } from "../../runtime/context.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import type { HarnessClosed, HarnessFailure } from "../../runtime/bridge.ts";
import { ToolkitDoc, type ApprovalRule } from "../toolkit.ts";
import { taskId as toTaskId } from "../ids.ts";
import type { ResolvedPolicy } from "../../transport/contract.ts";
import {
  decide,
  hostPlatform,
  inspectedPath,
  isEmptyPolicy,
  UNRESOLVED_DECISION,
  type RefusalCause,
} from "../policy.ts";
import type { LogSink } from "../../runtime/log.ts";

export class GateNotFound extends Schema.TaggedError<
  GateNotFound,
  { readonly brand: unique symbol }
>()("GateNotFound", {
  message: Schema.String,
}) {}
export class GateAlreadyDecided extends Schema.TaggedError<
  GateAlreadyDecided,
  { readonly brand: unique symbol }
>()("GateAlreadyDecided", { message: Schema.String }) {}

export const DAY_MS = 24 * 60 * 60 * 1000;

export const GateDecision = defineSignal({
  name: "delegates.gate-decision",
  version: 1,
  schema: obj({
    decision: oneOf(["approve", "deny"]),
    note: opt(str()),
    sessionId: str(),
  }),
});

export const GateRecord = Schema.Struct({
  runId: Schema.String,
  gate: Schema.String,
  status: Schema.Literals(["pending", "approved", "denied", "expired"]),
  tool: Schema.NullOr(Schema.String),
  /** The first parked task; kept for compatibility and status displays. */
  taskId: Schema.NullOr(Schema.Finite),
  /** Every task parked on this gate. */
  taskIds: Schema.Array(Schema.Finite),
  /** Every child run whose conversation reached this gate. */
  childRunIds: Schema.Array(Schema.String),
  requestedAt: Schema.Finite,
  deadline: Schema.Finite,
  decision: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(Schema.Struct({ sessionId: Schema.String })),
  reason: Schema.NullOr(Schema.String),
});
export type GateRecord = typeof GateRecord.Type;

export const GateDoc = defineDocFamily<
  GateRecord & JsonObject,
  { runId: string; gate: string } & JsonObject
>({
  kind: "delegates.gate",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    runId: seed.runId,
    gate: seed.gate,
    status: "pending",
    tool: null,
    taskId: null,
    taskIds: [],
    childRunIds: [],
    requestedAt: 0,
    deadline: 0,
    decision: null,
    decidedBy: null,
    reason: null,
  }),
  checkpointWhen: () => true,
});

/** Every gate key the session ever wrote; the only enumeration a viewer needs. */
export const GateIndexDoc = defineDoc<{ keys: string[] } & JsonObject>({
  kind: "delegates.gate-index",
  version: 1,
  scope: "session",
  initial: () => ({ keys: [] }),
  checkpointWhen: () => true,
});

export const gateKey = (runId: string, gate: string): string => `${runId}:${gate}`;

/**
 * The rule that gates this call, or `undefined`. `match` is a case-sensitive
 * substring of the raw bash command; it applies to `bash` only.
 */
export const matchRule = (
  rules: readonly ApprovalRule[],
  tool: string,
  args: unknown,
): ApprovalRule | undefined => {
  const record = Predicate.isObject(args) ? args : {};
  const command = typeof record.command === "string" ? record.command : undefined;
  return Option.getOrUndefined(
    EffectArray.findFirst(rules, (rule) => {
      if (!rule.tools.includes(tool)) return false;
      if (rule.match === undefined) return true;
      return tool === "bash" && command !== undefined && EffectString.includes(command, rule.match);
    }),
  );
};

/** The one blocking result: an `isError` whose text names the reason. */
export const blockedResult = (text: string): ToolExecutionResult => ({
  output: [{ type: "text", text }],
  isError: true,
});

export interface GateRequest {
  readonly key: string;
  readonly runId: string;
  readonly gate: string;
  /** The tool that asked, for the status display. */
  readonly tool: string;
  readonly until: number;
  /** The child run whose conversation reached the gate, when a gated tool is the caller. */
  readonly childRunId?: string;
}

/**
 * One commit writes the pending gate, its parked task and its index key. The
 * committer defaults to the calling tool's own commit; a script's gate passes the
 * session harness's, so its write is the one the graph's harness service owns.
 */
export const requestGate = Effect.fn("requestGate")(function* (
  api: ToolExecutionApi,
  request: GateRequest,
  context: Context,
  write: Committer = (change, commitContext, options) =>
    // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is a
    // released method, so its reference is unbound as far as the type checker sees.
    api.commit(change, commitContext, options),
): Effect.fn.Return<void, HarnessClosed | HarnessFailure, CommitService> {
  const commit = yield* CommitService;
  yield* commit.commit(
    write,
    context,
    Effect.fnUntraced(function* (tx) {
      const doc = yield* tx.doc(GateDoc, request.key, {
        runId: request.runId,
        gate: request.gate,
      });
      if (doc.status !== "pending") return;
      const taskId = api.taskId;
      if (doc.taskId === null) {
        doc.tool = request.tool;
        doc.taskId = taskId;
        doc.requestedAt = api.now();
        doc.deadline = request.until;
      }
      const taskIds = doc.taskIds ?? [];
      if (!taskIds.includes(taskId)) taskIds.push(taskId);
      doc.taskIds = taskIds;
      const childRunId = request.childRunId ?? "";
      const childRunIds = doc.childRunIds ?? [];
      if (childRunId.length > 0 && !childRunIds.includes(childRunId)) {
        childRunIds.push(childRunId);
      }
      doc.childRunIds = childRunIds;
      const index = yield* tx.doc(GateIndexDoc);
      if (!index.keys.includes(request.key)) index.keys.push(request.key);
    }),
  );
});

/** The decision a decided record carries; a missing or pending record reads as expired. */
export const decisionOf = (
  record: Pick<GateRecord, "status"> | undefined,
): "approved" | "denied" | "expired" => {
  if (record?.status === "approved") return "approved";
  if (record?.status === "denied") return "denied";
  return "expired";
};

/**
 * A same-name override: it commits `GateDoc`, then parks on `GateDecision`.
 * Only a tool can commit and park; a wrapper and a hook each have one power.
 */
export const gatedTool = (
  base: ToolRegistration,
  access: SessionAccess["Service"],
): ToolRegistration => ({
  ...base,
  execute: async (
    args: JsonObject,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult | ToolPark> => {
    const toolkit = await api.snapshot(ToolkitDoc, api.conversationId, context);
    if (toolkit === undefined) return base.execute(args, api, context);
    const rule = matchRule(toolkit.approval.gates ?? [], base.name, args);
    if (rule === undefined) return base.execute(args, api, context);

    const key = gateKey(toolkit.runId, rule.name);
    const record = await api.snapshot(GateDoc, key, context);
    if (record?.status === "approved") return base.execute(args, api, context);
    if (record?.status === "denied") {
      return blockedResult(`Gate ${rule.name} was denied; ${base.name} did not run.`);
    }
    if (record?.status === "expired") {
      return blockedResult(`Gate ${rule.name} expired; ${base.name} did not run.`);
    }

    const until = await api.memo(`gate.deadline.${key}`, api.now() + DAY_MS, context);
    if (record !== undefined && record.status === "pending" && api.now() >= until) {
      await Effect.runPromise(
        access.run(
          Effect.flatMap(CommitService, (commit) =>
            commit.commit(
              (change, commitContext, options) => api.commit(change, commitContext, options),
              context,
              Effect.fnUntraced(function* (tx) {
                const doc = yield* tx.doc(GateDoc, key, {
                  runId: toolkit.runId,
                  gate: rule.name,
                });
                doc.status = "expired";
                doc.reason = "deadline";
              }),
            ),
          ),
        ),
      );
      return blockedResult(`Gate ${rule.name} expired; ${base.name} did not run.`);
    }

    await Effect.runPromise(
      access.run(
        requestGate(
          api,
          {
            key,
            runId: toolkit.runId,
            gate: rule.name,
            tool: base.name,
            until,
            childRunId: toolkit.childRunId,
          },
          context,
        ),
      ),
    );

    return {
      kind: "sleep",
      checkpoint: { args },
      signals: [GateDecision.key(key)],
      until,
    };
  },
});

/** What the one policy-then-gate wrapper needs: the session, the policy in force and the sink. */
export interface ToolGuard {
  readonly access: SessionAccess["Service"];
  /** The resolved policy this conversation runs under; an empty one refuses nothing (D18). */
  readonly policy: ResolvedPolicy;
  readonly log: LogSink;
  /**
   * The refusal sentence a refused call returns. The caller supplies it, so this
   * domain module never imports a presentation module (D19).
   */
  readonly refusalText: (rule: string, cause: RefusalCause) => string;
}

/**
 * The one wrapper the delegated tools pass through (D1). The policy is checked
 * first: a refused call returns a blocked result and never parks, because no
 * decision can make a denied path acceptable. An allowed call runs today's
 * `gatedTool` unchanged.
 */
export const guardedTool = (base: ToolRegistration, guard: ToolGuard): ToolRegistration => {
  const gated = gatedTool(base, guard.access);
  return {
    ...gated,
    execute: async (
      args: JsonObject,
      api: ToolExecutionApi,
      context: Context,
    ): Promise<ToolExecutionResult | ToolPark> => {
      const path = inspectedPath(base.name, args);
      // The policy is the captured value, never a snapshot, and an empty one is
      // skipped whole: the host session's own tools are never refused (D18).
      if (Option.isSome(path) && !isEmptyPolicy(guard.policy)) {
        const cwd = api.env?.cwd;
        // A call with no execution env cannot be resolved, and an unresolved path is
        // refused rather than allowed: the process's own directory need not be the
        // base the tool would have opened (D11).
        const decision =
          cwd === undefined
            ? UNRESOLVED_DECISION
            : await Effect.runPromise(
                guard.access.run(
                  decide({ tool: base.name, path: path.value }, guard.policy, cwd, hostPlatform()),
                ),
              );
        if (!decision.allowed) {
          // One line with the rule and the tool, never the file's contents (D5, D20).
          const toolkit = await api.snapshot(ToolkitDoc, api.conversationId, context);
          guard.log.write("warn", "policy.refused", {
            // A snapshot that names no run omits the field rather than writing an empty
            // one: the launch refusal already reads that way (D20).
            ...(toolkit === undefined ? {} : { runId: toolkit.runId }),
            tool: base.name,
            rule: decision.rule,
            reason: "path",
          });
          return blockedResult(guard.refusalText(decision.rule, decision.cause));
        }
      }
      return gated.execute(args, api, context);
    },
  };
};

export interface GateDecisionInput {
  readonly decision: "approve" | "deny";
  readonly note?: string;
  readonly sessionId: string;
}

export interface GateDecisionOutcome {
  readonly record: GateRecord;
  readonly deliveredTaskIds: readonly number[];
  readonly endedTaskIds: readonly number[];
}

/** One commit writes the decision; the delivery wakes the parked call. */
export const decideGate = Effect.fn("decideGate")(function* (
  request: {
    readonly run: string;
    readonly gate: string;
    readonly decision: "approve" | "deny";
    readonly note?: string;
  },
  runtime: SessionRuntime,
): Effect.fn.Return<
  GateDecisionOutcome,
  HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const key = gateKey(request.run, request.gate);
  const current = yield* Effect.orDie(harness.snapshot(GateDoc, key));
  if (current === undefined) {
    throw GateNotFound.make({
      message: `Gate ${request.gate} of run ${request.run} not found.`,
    });
  }
  // One scope owns the caller's signal for both commits and the delivery loop, so
  // the decision is cancelled with the effect that asked for it.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      if (
        current.status === "pending" &&
        current.deadline > 0 &&
        runtime.now() >= current.deadline
      ) {
        yield* commit.commit(
          harness.commit,
          context,
          Effect.fnUntraced(function* (tx) {
            const doc = yield* tx.doc(GateDoc, key, { runId: request.run, gate: request.gate });
            if (doc.status === "pending") {
              doc.status = "expired";
              doc.reason = "deadline";
            }
            return doc;
          }),
        );
        throw GateAlreadyDecided.make({
          message: `Gate ${request.gate} of run ${request.run} expired before a decision.`,
        });
      }

      const committed = yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(GateDoc, key, { runId: request.run, gate: request.gate });
          const won = doc.status === "pending";
          if (won) {
            doc.status = request.decision === "approve" ? "approved" : "denied";
            doc.decision = request.decision;
            doc.decidedBy = { sessionId: runtime.sessionId };
            doc.reason = request.note ?? null;
          }
          const record: GateRecord = {
            runId: doc.runId,
            gate: doc.gate,
            status: doc.status,
            tool: doc.tool,
            taskId: doc.taskId,
            taskIds: [...doc.taskIds],
            childRunIds: [...doc.childRunIds],
            requestedAt: doc.requestedAt,
            deadline: doc.deadline,
            decision: doc.decision,
            decidedBy: doc.decidedBy === null ? null : { sessionId: doc.decidedBy.sessionId },
            reason: doc.reason,
          };
          return { won, status: doc.status, record };
        }),
      );

      if (!committed.won) {
        throw GateAlreadyDecided.make({
          message: `Gate ${request.gate} of run ${request.run} is already ${committed.status}.`,
        });
      }

      const record = committed.record;
      const taskIds = [
        ...new Set([...(record.taskIds ?? []), ...(record.taskId === null ? [] : [record.taskId])]),
      ];
      const deliveredTaskIds: number[] = [];
      const endedTaskIds: number[] = [];
      for (const taskId of taskIds) {
        const delivery = yield* Effect.promise(() =>
          runtime.run((context) =>
            runtime.harness.signal(
              toTaskId(taskId),
              GateDecision,
              key,
              {
                decision: request.decision,
                ...(request.note === undefined ? {} : { note: request.note }),
                sessionId: runtime.sessionId,
              },
              context,
            ),
          ),
        );
        if (delivery === "closed" || delivery === "not_found") endedTaskIds.push(taskId);
        else deliveredTaskIds.push(taskId);
      }
      return { record, deliveredTaskIds, endedTaskIds };
    }),
  );
});

/** Every gate record of one run, or of the whole session. */
export const gateRecords = Effect.fn("gateRecords")(function* (
  runId?: string,
): Effect.fn.Return<readonly GateRecord[], never, DurableHarness> {
  const harness = yield* DurableHarness;
  const index = yield* Effect.orDie(harness.snapshot(GateIndexDoc));
  const prefix = runId === undefined ? undefined : `${runId}:`;
  const keys = EffectArray.filter(
    index?.keys ?? [],
    (key) => prefix === undefined || EffectString.startsWith(key, prefix),
  );
  const gates: GateRecord[] = [];
  for (const key of keys) {
    const record = yield* Effect.orDie(harness.snapshot(GateDoc, key));
    if (record === undefined) continue;
    gates.push(record);
  }
  return gates;
});

/** Pending gates of one run, or of the whole session. */
export const pendingGates = Effect.fn("pendingGates")(function* (
  runId?: string,
): Effect.fn.Return<readonly GateRecord[], never, DurableHarness> {
  const records = yield* gateRecords(runId);
  return EffectArray.filter(records, (record) => record.status === "pending");
});
