import type { JsonValue } from "@earendil-works/chord/json";
import { Array as EffectArray, Effect, Match, Option, Predicate, Result, Schema } from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { CommitService, type TxService } from "../../runtime/commit.ts";
import { operationContext } from "../../runtime/context.ts";
import {
  announceOrLog,
  RunDoc,
  RunInputSchema,
  recordNoticePending,
  type RunInput,
  type RunMetadata,
} from "../run-records.ts";
import { FanoutInputSchema, type FanoutInput } from "./fanout.ts";
import { isTerminalStatus, statusOf, viewRun, declaredSkills, type RunView } from "../view.ts";
import { resolverFor } from "../run-records.ts";
import { resolveStoredToolkit } from "../toolkit.ts";
import {
  AgentDoc,
  configure,
  type JsonObject,
  type TaskId,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { decideGate } from "./gates.ts";
import { answerRequest, cancelRequests, declineRequest } from "./requests.ts";
import { waitForRun, waitForTask } from "./run-wait.ts";
import { conversationId, taskId } from "../ids.ts";
import { resolveMaxTurns } from "../turn-budget.ts";

export class RunNotFound extends Schema.TaggedError<
  RunNotFound,
  { readonly brand: unique symbol }
>()("RunNotFound", {
  message: Schema.String,
}) {}
export class RunNotRunning extends Schema.TaggedError<
  RunNotRunning,
  { readonly brand: unique symbol }
>()("RunNotRunning", {
  message: Schema.String,
}) {}
export class RunNotResumable extends Schema.TaggedError<
  RunNotResumable,
  { readonly brand: unique symbol }
>()("RunNotResumable", {
  message: Schema.String,
}) {}
export class InvalidControlRequest extends Schema.TaggedError<
  InvalidControlRequest,
  { readonly brand: unique symbol }
>()("InvalidControlRequest", { message: Schema.String }) {}

export const ControlRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("steer"),
    run: Schema.String,
    message: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("stop"), run: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("resume"),
    run: Schema.String,
    maxTurns: Schema.optional(Schema.Finite),
  }),
  Schema.Struct({
    action: Schema.Literals(["approve", "deny"]),
    run: Schema.String,
    gate: Schema.String,
    note: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("answer"),
    run: Schema.String,
    request: Schema.String,
    answer: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("decline"),
    run: Schema.String,
    request: Schema.String,
  }),
]);
export type ControlRequest = typeof ControlRequest.Type;

const missingFieldFor = (input: unknown): string | undefined => {
  const record = Predicate.isObject(input) ? input : {};
  if (record.action === "steer" && typeof record.message !== "string") return "message";
  if (
    (record.action === "approve" || record.action === "deny") &&
    typeof record.gate !== "string"
  ) {
    return "gate";
  }
  if (
    (record.action === "answer" || record.action === "decline") &&
    typeof record.request !== "string"
  ) {
    return "request";
  }
  if (record.action === "answer" && typeof record.answer !== "string") return "answer";
  if (typeof record.run !== "string") return "run";
  return undefined;
};

/** Decode at the boundary: a bad request names its action and the field it misses. */
export const decodeControl = (input: unknown): ControlRequest => {
  const decoded = Schema.decodeUnknownResult(ControlRequest)(input);
  if (Result.isSuccess(decoded)) return decoded.success;
  const record = Predicate.isObject(input) ? input : {};
  const action = typeof record.action === "string" ? record.action : "unknown";
  const missing = missingFieldFor(input);
  throw InvalidControlRequest.make({
    message:
      `Control action "${action}" is invalid: ` +
      (missing === undefined ? "check its fields." : `${missing} is required.`),
  });
};

/**
 * `settle`: wait for the run to settle, as the tools do.
 * `commit`: return at the write — no settlement race, no settlement log, no post-write view read.
 */
export type ControlWait =
  | { readonly policy: "settle"; readonly waitMs: number }
  | { readonly policy: "commit" };

export interface ControlDeps {
  readonly runtime: SessionRuntime;
  readonly wait: ControlWait;
  readonly signal?: AbortSignal;
}

export interface GateOutcome {
  readonly gate: string;
  readonly decision: "approve" | "deny";
  readonly deliveredTaskIds: readonly number[];
  readonly endedTaskIds: readonly number[];
}

export interface ControlResult {
  /** Absent under the `commit` policy, which performs no post-write read. */
  readonly view?: RunView;
  readonly gate?: GateOutcome;
  /** The line a surface prints; absent means the caller builds it from the view. */
  readonly text?: string;
}

/** The run's document and its task; a missing run is a refusal naming the run. */
const load = Effect.fnUntraced(function* (request: ControlRequest): Effect.fn.Return<
  {
    readonly doc: Readonly<RunMetadata & JsonObject>;
    readonly task: TaskRecord<JsonValue, JsonValue, unknown> | undefined;
  },
  never,
  DurableHarness
> {
  const harness = yield* DurableHarness;
  const doc = yield* Effect.orDie(harness.snapshot(RunDoc, request.run));
  if (doc === undefined) {
    throw RunNotFound.make({ message: `Run ${request.run} not found.` });
  }
  const taskNumber = doc.taskId;
  const task =
    taskNumber === null ? undefined : yield* Effect.orDie(harness.getTask(taskId(taskNumber)));
  return { doc, task };
});

/** The settlement wait the policy asked for: one crossing into the promise wait loop. */
const awaitSettled = Effect.fnUntraced(function* (
  runId: string,
  taskId: number,
  deps: ControlDeps,
): Effect.fn.Return<void> {
  const wait = deps.wait;
  if (wait.policy !== "settle") return;
  const waitMs = wait.waitMs;
  const outcome = yield* Effect.promise(() =>
    waitForTask(
      { runtime: deps.runtime, timers: deps.runtime.timers },
      {
        taskId,
        waitMs,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
    ),
  );
  if (outcome !== "settled") {
    deps.runtime.log.write("info", `wait.${outcome}`, { runId });
  }
});

/** The answer line: the run's status, or its next request when one waits. */
export const answerText = (
  run: string,
  status: RunView["status"],
  requests: readonly string[],
): string =>
  requests.length === 0
    ? `answer ${run}: ${status}`
    : `answer ${run}: waits for request ${EffectArray.join(requests, ", ")}`;

/** The settle policy's view; the commit policy performs no post-write read. */
const resultOf = Effect.fnUntraced(function* (
  runId: string,
  deps: ControlDeps,
  gate?: GateOutcome,
): Effect.fn.Return<ControlResult, never, DurableHarness> {
  const result: { view?: RunView; gate?: GateOutcome } = {};
  if (deps.wait.policy === "settle") {
    const view = yield* viewRun(runId, deps.runtime);
    result.view = view;
    if (isTerminalStatus(view.status)) {
      const harness = yield* DurableHarness;
      // This result already carries the outcome, so the settlement needs no notice.
      const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
      const settledTaskId = doc?.taskId ?? null;
      if (settledTaskId !== null) {
        yield* Effect.promise(() => announceOrLog(deps.runtime, runId, settledTaskId));
      }
      // A group result lists every child's outcome, so their rows need no notice either.
      for (const child of view.children) {
        if (child.runId === runId) continue;
        const childTaskId = child.taskId;
        if (childTaskId === null || !isTerminalStatus(child.status)) continue;
        yield* Effect.promise(() => announceOrLog(deps.runtime, child.runId, childTaskId));
      }
    } else {
      // A run that is still unfinished when the action returns keeps its notice.
      yield* Effect.promise(() => recordNoticePending(deps.runtime, runId));
    }
  }
  if (gate !== undefined) result.gate = gate;
  return result;
});

const missingFor = Effect.fnUntraced(function* (
  runId: string,
  runtime: SessionRuntime,
): Effect.fn.Return<
  { readonly missing: readonly string[]; readonly available: string },
  never,
  DurableHarness
> {
  const harness = yield* DurableHarness;
  const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
  const childNumber = doc?.childConversationId;
  const agent =
    childNumber === null || childNumber === undefined
      ? undefined
      : yield* Effect.orDie(harness.snapshot(AgentDoc, conversationId(childNumber)));
  const declared = yield* declaredSkills(doc?.childConversationId);
  const resolved = resolveStoredToolkit(
    agent,
    resolverFor({
      registry: runtime.registry.snapshot(),
      skills: runtime.skills,
      presence: runtime.mcpPresence,
    }),
    declared,
  );
  return {
    missing: resolved.missing,
    available:
      `extensions: ${EffectArray.join(resolved.available.extensions, ", ") || "(none)"}; ` +
      `tools: ${EffectArray.join(resolved.available.tools, ", ") || "(none)"}`,
  };
});

/** A refusal writes what no longer resolves; the list is append-only and never duplicated. */
const recordMissing = Effect.fnUntraced(function* (
  runId: string,
  doc: { readonly definition: string; readonly lane: string },
  missing: readonly string[],
  runtime: SessionRuntime,
): Effect.fn.Return<void, never, DurableHarness | CommitService> {
  if (missing.length === 0) return;
  const harness = yield* DurableHarness;
  const commit = yield* CommitService;
  const seed = { definition: doc.definition, lane: doc.lane };
  yield* Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      yield* commit.commit(
        harness.commit,
        context,
        Effect.fnUntraced(function* (tx) {
          const record = yield* tx.doc(RunDoc, runId, seed);
          for (const name of missing) {
            if (!record.diagnostics.includes(name)) record.diagnostics.push(name);
          }
        }),
      );
    }),
  ).pipe(Effect.orDie);
  runtime.log.write("warn", "control.missing_names", {
    runId,
    missing: EffectArray.join(missing, ", "),
  });
});

/** Three user verbs over durable primitives. */
const unresumable = (run: string): RunNotResumable =>
  RunNotResumable.make({ message: `Run ${run} has a stored input this version cannot resume.` });

/** Decode at the resume boundary: a stored input the current build cannot read is a refusal. */
export const decodeStoredInput = <A>(
  schema: Schema.ConstraintDecoder<A>,
  input: unknown,
  run: string,
): A => {
  const decoded = Schema.decodeUnknownOption(schema)(input);
  if (Option.isNone(decoded)) throw unresumable(run);
  return decoded.value;
};

/** The seven action literals, narrowed, so each branch receives only its own fields. */
type SteerRequest = Extract<ControlRequest, { readonly action: "steer" }>;
type StopRequest = Extract<ControlRequest, { readonly action: "stop" }>;
type GateRequest = Extract<ControlRequest, { readonly action: "approve" | "deny" }>;
type AnswerRequest = Extract<ControlRequest, { readonly action: "answer" }>;
type DeclineRequest = Extract<ControlRequest, { readonly action: "decline" }>;
type ResumeRequest = Extract<ControlRequest, { readonly action: "resume" }>;

/**
 * One control action as an Effect. Refusals stay `throw`s of the domain's tagged
 * errors, so no caller gains a handler; every read and commit carries the
 * harness service's channel and dies here, exactly as the promise form rejected.
 */
export const control = Effect.fn("control")(function* (
  input: unknown,
  deps: ControlDeps,
): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
  const decoded = decodeControl(input);
  const { runtime } = deps;
  const { doc, task } = yield* load(decoded);
  const status = statusOf(task);

  const steerBranch = Effect.fnUntraced(function* (
    request: SteerRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    const harness = yield* DurableHarness;
    const missing = yield* missingFor(request.run, runtime);
    if (missing.missing.length > 0) {
      yield* recordMissing(request.run, doc, missing.missing, runtime);
      throw RunNotRunning.make({
        message: `Run ${request.run} is missing ${EffectArray.join(missing.missing, ", ")}; ${missing.available}.`,
      });
    }
    if (status !== "running" && status !== "waiting") {
      throw RunNotRunning.make({
        message: `Run ${request.run} is ${status}, not running; nothing to steer.`,
      });
    }
    if (doc.childConversationId === null) {
      throw RunNotRunning.make({
        message: `Run ${request.run} has no child conversation to steer.`,
      });
    }
    const childNumber = doc.childConversationId;
    const conversation = yield* Effect.orDie(harness.conversation(conversationId(childNumber)));
    if (conversation === undefined) {
      throw RunNotRunning.make({
        message: `Run ${request.run}: child conversation is missing.`,
      });
    }
    // The released submit keeps its own context: one crossing, as the wait loop crosses.
    yield* Effect.promise(() =>
      runtime.run((context) =>
        conversation.submit(
          { type: "input", content: request.message, whenBusy: "steer" },
          context,
        ),
      ),
    );
    return yield* resultOf(request.run, deps);
  });

  const stopBranch = Effect.fnUntraced(function* (
    request: StopRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    const harness = yield* DurableHarness;
    const ownTaskId = doc.taskId;
    if (ownTaskId !== null) {
      yield* Effect.orDie(harness.abortTask(taskId(ownTaskId)));
    }
    // The cancel hook and the sweep are idempotent; cancel before the settling read so no
    // request stays pending after the abort.
    yield* Effect.orDie(cancelRequests(request.run, runtime));
    if (ownTaskId !== null) yield* awaitSettled(request.run, ownTaskId, deps);
    return yield* resultOf(request.run, deps);
  });

  const gateBranch = Effect.fnUntraced(function* (
    request: GateRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    const decided = yield* Effect.orDie(
      decideGate(
        {
          run: request.run,
          gate: request.gate,
          decision: request.action,
          ...(request.note === undefined ? {} : { note: request.note }),
        },
        runtime,
      ),
    );
    if (doc.taskId !== null) {
      yield* awaitSettled(request.run, doc.taskId, deps);
    }
    return yield* resultOf(request.run, deps, {
      gate: request.gate,
      decision: request.action,
      deliveredTaskIds: decided.deliveredTaskIds,
      endedTaskIds: decided.endedTaskIds,
    });
  });

  const answerBranch = Effect.fnUntraced(function* (
    request: AnswerRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    const decided = yield* Effect.orDie(
      answerRequest(
        {
          run: request.run,
          request: request.request,
          answer: request.answer,
          sessionId: runtime.sessionId,
        },
        runtime,
      ),
    );
    // The commit policy performs no post-write read; the caller builds its own text.
    const wait = deps.wait;
    if (wait.policy === "commit") return {};
    const waitMs = wait.waitMs;
    const ownTaskId = doc.taskId;
    if (ownTaskId === null) {
      const view = yield* viewRun(request.run, runtime);
      return { view, text: `answer ${request.run}: ${view.status}` };
    }
    // A request records the run that owns its gates; a child id addresses the child, so the
    // attention watch reads the owner while the settling watch keeps the addressed task.
    const outcome = yield* Effect.promise(() =>
      waitForRun(
        { runtime, timers: runtime.timers },
        {
          runId: decided.record.runId,
          taskId: ownTaskId,
          waitMs,
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        },
      ),
    );
    if (outcome !== "settled") runtime.log.write("info", `wait.${outcome}`, { runId: request.run });
    const view = yield* viewRun(request.run, runtime);
    return { view, text: answerText(request.run, view.status, view.requests) };
  });

  const declineBranch = Effect.fnUntraced(function* (
    request: DeclineRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    yield* Effect.orDie(
      declineRequest(
        { run: request.run, request: request.request, sessionId: runtime.sessionId },
        runtime,
      ),
    );
    return { text: `decline ${request.run}: cancelled` };
  });

  const resumeBranch = Effect.fnUntraced(function* (
    request: ResumeRequest,
  ): Effect.fn.Return<ControlResult, never, DurableHarness | CommitService> {
    const harness = yield* DurableHarness;
    if (doc.mode === "workflow") {
      throw RunNotResumable.make({
        message:
          `Run ${request.run} is a workflow; a script cannot resume. ` +
          `Launch a new workflow to run it again.`,
      });
    }

    if (status !== "failed" && status !== "stopped") {
      throw RunNotResumable.make({
        message: `Run ${request.run} is ${status}; only a failed or stopped run can resume.`,
      });
    }

    const missing = yield* missingFor(request.run, runtime);
    if (missing.missing.length > 0) {
      yield* recordMissing(request.run, doc, missing.missing, runtime);
      throw RunNotResumable.make({
        message: `Run ${request.run} is missing ${EffectArray.join(missing.missing, ", ")}; ${missing.available}.`,
      });
    }
    const previousTask = task;
    if (previousTask === undefined) {
      throw RunNotResumable.make({
        message: `Run ${request.run} has no recorded input to resume.`,
      });
    }
    const requested = request.maxTurns;
    // A group records a resolved budget per child; one request-level number cannot say which
    // child it applies to. The refusal precedes every write.
    if (requested !== undefined && previousTask.kind === "delegates.fanout") {
      throw RunNotResumable.make({
        message: `Run ${request.run} is a group; resume with a larger maxTurns is not supported yet.`,
      });
    }
    const previousTaskId = previousTask.id;
    const seed = { definition: doc.definition, lane: doc.lane };
    /** One commit creates the resumed task, points the run document at it, and — only when a
     *  budget was requested — records the budget and re-configures the reused child. */
    const commitResumed = Effect.fnUntraced(function* (
      create: (tx: TxService["Service"]) => Effect.Effect<TaskId>,
      maxTurns: number | undefined,
    ): Effect.fn.Return<TaskId, never, CommitService> {
      const commit = yield* CommitService;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const signal = yield* Effect.abortSignal;
          const context = operationContext(signal);
          return yield* commit.commit(
            harness.commit,
            context,
            Effect.fnUntraced(function* (tx) {
              const created = yield* create(tx);
              const run = yield* tx.doc(RunDoc, request.run, seed);
              run.taskId = created;
              // The previous task's outcome no longer describes this run while the new task runs.
              run.resolution = null;
              run.failure = null;
              if (maxTurns !== undefined) {
                const budget = maxTurns;
                run.maxTurns = budget;
                // The child id is read inside this transaction, not from the pre-commit `doc`.
                const childConversation = run.childConversationId;
                if (childConversation !== null) {
                  yield* Effect.promise(() =>
                    configure(tx.released, conversationId(childConversation), {
                      maxTurns: budget,
                    }),
                  );
                }
              }
              return created;
            }),
          );
        }),
      ).pipe(Effect.orDie);
    });

    /**
     * Raise-only resolution for a single resume: exactly one resolution, and the resolved
     * number is the only one that is stored or forwarded.
     */
    const resolvedFor = (previous: RunInput): number | undefined => {
      if (requested === undefined) return undefined;
      const resolved = resolveMaxTurns({
        child: requested,
        request: previous.maxTurns,
        definition: previous.definition.maxTurns,
        configDefault: runtime.config.maxTurns,
        ceiling: runtime.config.maxTurnsCeiling,
      });
      // The baseline is what the run recorded, falling back to the stored input when a migrated
      // document records none. The comparison uses the resolved value, so a request the ceiling
      // would swallow is refused rather than accepted as a no-op.
      const baseline = doc.maxTurns ?? previous.maxTurns;
      if (resolved <= baseline) {
        throw RunNotResumable.make({
          message:
            baseline >= runtime.config.maxTurnsCeiling
              ? `Run ${request.run} is at the ceiling (${runtime.config.maxTurnsCeiling}); ` +
                `resume cannot add rounds. Split the task.`
              : `Run ${request.run} ran with maxTurns ${baseline}; resume needs a larger maxTurns.`,
        });
      }
      return resolved;
    };
    let resumedTaskId: number;

    if (previousTask.kind === "delegates.fanout") {
      const previous = decodeStoredInput(FanoutInputSchema, previousTask.input, request.run);
      const answeredChildren: { child: number; taskId: number }[] = [];
      for (const [child, childRunId] of doc.childRunIds.entries()) {
        const childDoc = yield* Effect.orDie(harness.snapshot(RunDoc, childRunId));
        const childTaskNumber = childDoc?.taskId;
        if (childTaskNumber === null || childTaskNumber === undefined) continue;
        const childTask = yield* Effect.orDie(harness.getTask(taskId(childTaskNumber)));
        if (statusOf(childTask) === "answered") {
          answeredChildren.push({ child, taskId: childTaskNumber });
        }
      }
      const resumed: FanoutInput = {
        ...previous,
        submissionKeyPrefix: `${request.run}:resume:${previousTaskId}`,
        ...(answeredChildren.length === 0 ? {} : { answeredChildren }),
      };
      resumedTaskId = yield* commitResumed(
        (tx) =>
          tx.createTask(runtime.tasks.fanout, resumed, {
            ownership: { kind: "conversation" },
            conversationId: runtime.root.id,
          }),
        // The guard chain never reaches this branch with a budget, so no child is touched.
        undefined,
      );
    } else {
      const previous = decodeStoredInput(RunInputSchema, previousTask.input, request.run);
      const resolved = resolvedFor(previous);
      const resumed: RunInput = {
        ...previous,
        submissionKey: `${request.run}:resume:${previousTaskId}`,
        ...(resolved === undefined ? {} : { maxTurns: resolved }),
      };
      resumedTaskId = yield* commitResumed(
        (tx) =>
          tx.createTask(runtime.tasks.run, resumed, {
            ownership: { kind: "conversation" },
            conversationId: runtime.root.id,
          }),
        resolved,
      );
    }

    yield* awaitSettled(request.run, resumedTaskId, deps);
    return yield* resultOf(request.run, deps);
  });

  // Every action literal has one branch; `Match.exhaustive` refuses a missing one.
  return yield* Match.value(decoded).pipe(
    Match.when({ action: "steer" }, steerBranch),
    Match.when({ action: "stop" }, stopBranch),
    Match.whenOr({ action: "approve" }, { action: "deny" }, gateBranch),
    Match.when({ action: "answer" }, answerBranch),
    Match.when({ action: "decline" }, declineBranch),
    Match.when({ action: "resume" }, resumeBranch),
    Match.exhaustive,
  );
});
