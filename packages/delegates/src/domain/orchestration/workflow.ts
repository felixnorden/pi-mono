/* oxlint-disable effecttsgo/async-function -- the two tool execute members are ToolRegistration members, and settleOutcome/settle/settleText are the promise seam they run through */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  Array as Arr,
  Context as EffectContext,
  Effect,
  Layer,
  Match,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import type { HandleAccessor } from "../../runtime/handle.ts";
import { ChildLink, type SiblingRequest } from "../../runtime/link.ts";
import { settleKey, SettleSignal, waitForSettle } from "../../child/settle.ts";
import { SessionRuntimeTag } from "../../runtime/session-tag.ts";
import type { SessionRuntime } from "../../runtime/session.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { CommitService } from "../../runtime/commit.ts";
import { type HarnessClosed, type HarnessFailure, requestId } from "../../runtime/bridge.ts";
import { DefinitionNotFound, type AgentDefinition } from "../definitions.ts";
import { RUN_TOOL_NAMES, RUNS_EXTENSION } from "../names.ts";
import {
  resolverFor,
  RunDoc,
  RunIndexDoc,
  type RunMetadata,
  type RunResult,
} from "../run-records.ts";
import { bindToolkit, ToolkitDoc } from "../toolkit.ts";
import { statusOf, viewRun, viewSession, LaneView, RunStatus } from "../view.ts";
import { taskId as toTaskId } from "../ids.ts";
import { declared, decode, type DeclaredSchema } from "../tool-schema.ts";
import { control, RunNotFound, RunNotResumable, RunNotRunning } from "./control.ts";
import { DAY_MS, decisionOf, GateDecision, GateDoc, gateKey, requestGate } from "./gates.ts";
import { HostModelMissing, claimSingle, planLaunch, WorkflowOnly, type RunPlan } from "./launch.ts";
import { resolveMaxTurns } from "../turn-budget.ts";
import { Execution } from "../failure.ts";
import { workflowSection } from "./workflow-section.ts";

/** One child of a workflow, as a script reads it: a failed child is a value, not an exception. */
export const ChildOutcome = Schema.Struct({
  run: Schema.String,
  answer: Schema.String,
  status: RunStatus,
});
export type ChildOutcome = typeof ChildOutcome.Type;

export const ChildOutcomes = Schema.Struct({ runs: Schema.Array(ChildOutcome) });

/** What one scripted launch answers: the settled child, or the park that waits for its settle. */
export type LaunchOutcome =
  | { readonly kind: "settled"; readonly outcome: ChildOutcome }
  | { readonly kind: "pending"; readonly key: string; readonly until: number };

const LAUNCH_OUTCOME = {
  settled: (outcome: ChildOutcome): LaunchOutcome => ({ kind: "settled", outcome }),
  pending: (key: string, until: number): LaunchOutcome => ({ kind: "pending", key, until }),
};

export const StatusEntry = Schema.Struct({
  run: Schema.String,
  definition: Schema.String,
  lane: Schema.String,
  status: RunStatus,
});

export const StatusProjection = Schema.Struct({ runs: Schema.Array(StatusEntry) });

export const RunRef = Schema.Struct({
  run: Schema.String,
  conversationId: Schema.NullOr(Schema.Finite),
  gateRunId: Schema.String,
});

export const GateDecisionOut = Schema.Struct({
  decision: Schema.Literals(["approved", "denied", "expired"]),
});

/** What the gate tool learns: a pending gate to park on, or the decision that closed one. */
export type GateOutcome =
  | { readonly kind: "pending"; readonly key: string; readonly until: number }
  | {
      readonly kind: "decided";
      readonly decision: (typeof GateDecisionOut.Type)["decision"];
    };

const GATE_OUTCOME = {
  pending: (key: string, until: number): GateOutcome => ({ kind: "pending", key, until }),
  decided: (decision: (typeof GateDecisionOut.Type)["decision"]): GateOutcome => ({
    kind: "decided",
    decision,
  }),
};

const LaunchArgs = Schema.Struct({
  agent: Schema.String,
  task: Schema.String,
  lane: Schema.optional(Schema.String),
  execution: Schema.optional(Execution),
  maxTurns: Schema.optional(Schema.Finite),
});

const ManyArgs = Schema.Struct({
  children: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      maxTurns: Schema.optional(Schema.Finite),
    }),
  ),
  lane: Schema.optional(Schema.String),
  execution: Schema.optional(Execution),
  maxTurns: Schema.optional(Schema.Finite),
});

const LaneArgs = Schema.Struct({ name: Schema.String });
const StatusArgs = Schema.Struct({ run: Schema.optional(Schema.String) });
const RefArgs = Schema.Struct({ run: Schema.String });
const SteerArgs = Schema.Struct({ run: Schema.String, message: Schema.String });
const StopArgs = Schema.Struct({ run: Schema.String });
const GateArgs = Schema.Struct({ name: Schema.String, note: Schema.optional(Schema.String) });

export class WorkflowRefused extends Schema.TaggedError<
  WorkflowRefused,
  { readonly brand: unique symbol }
>()("WorkflowRefused", {
  reason: Schema.Literals(["own-run", "not-running", "unknown-gate", "duplicate-gate"]),
  message: Schema.String,
}) {}

export type WorkflowError =
  | DefinitionNotFound
  | HostModelMissing
  | RunNotFound
  | RunNotResumable
  | RunNotRunning
  | WorkflowRefused;

/** The refusals a script sees as a value: an `isError` result that names why. */
const isRefusal = (error: unknown): error is WorkflowError =>
  Schema.is(WorkflowRefused)(error) ||
  Schema.is(RunNotFound)(error) ||
  Schema.is(RunNotResumable)(error) ||
  Schema.is(RunNotRunning)(error);

const step = <A>(operation: () => Promise<A>): Effect.Effect<A, WorkflowError> =>
  Effect.tryPromise({
    try: operation,
    catch: (error) => {
      if (isRefusal(error)) return error;
      // A definition, a host model or a sandbox that cannot resolve is a mistake, not a refusal.
      throw error;
    },
  });

/**
 * A converted callee refuses the way the promise form rejected: `control` throws its
 * refusals, so one becomes a value on this call's channel and a mistake stays a defect.
 */
const asRefusal = <A, R>(effect: Effect.Effect<A, never, R>): Effect.Effect<A, WorkflowError, R> =>
  effect.pipe(
    Effect.catchDefect((defect) => (isRefusal(defect) ? Effect.fail(defect) : Effect.die(defect))),
  );

/**
 * The script surface as a service. The session graph builds it once per handle:
 * it reads the runtime from context, so the methods hold no state of their own.
 */
export class WorkflowService extends EffectContext.Service<
  WorkflowService,
  {
    launch(
      args: typeof LaunchArgs.Type,
      api: ToolExecutionApi,
      context: Context,
    ): Effect.Effect<LaunchOutcome, WorkflowError>;
    launchMany(
      args: typeof ManyArgs.Type,
      api: ToolExecutionApi,
      context: Context,
    ): Effect.Effect<typeof ChildOutcomes.Type, WorkflowError>;
    lane(args: typeof LaneArgs.Type): Effect.Effect<LaneView, WorkflowError>;
    status(
      args: typeof StatusArgs.Type,
    ): Effect.Effect<typeof StatusProjection.Type, WorkflowError>;
    ref(args: typeof RefArgs.Type): Effect.Effect<typeof RunRef.Type, WorkflowError>;
    steer(
      args: typeof SteerArgs.Type,
      api: ToolExecutionApi,
      context: Context,
    ): Effect.Effect<void, WorkflowError>;
    stop(
      args: typeof StopArgs.Type,
      api: ToolExecutionApi,
      context: Context,
    ): Effect.Effect<void, WorkflowError>;
    /**
     * Commits a pending gate and hands it back: the tool parks on it and answers the
     * decision, so the service never waits. A gate of another workflow is refused.
     * The gate write keeps the harness channel, so a failed commit arrives typed.
     */
    gate(
      args: typeof GateArgs.Type,
      api: ToolExecutionApi,
      context: Context,
    ): Effect.Effect<GateOutcome, WorkflowError | HarnessClosed | HarnessFailure>;
  }
>()("@ftrdotdev/pi-delegates/domain/orchestration/workflow/WorkflowService") {}
export const WorkflowServiceLayer = Layer.effect(
  WorkflowService,
  Effect.gen(function* () {
    const runtime = yield* SessionRuntimeTag;
    // Both tags are graph nodes: the layer resolves them once and hands them to each
    // call, so the service's own type stays its purpose and not its dependencies.
    const harness = yield* DurableHarness;
    const commit = yield* CommitService;
    // A child process holds the one link to the supervisor; an in-process graph holds none.
    const link = yield* Effect.serviceOption(ChildLink);
    return WorkflowService.of(workflowMethods(runtime, { harness, commit, link }));
  }),
);

/** The two graph services a script method reads, resolved once by the layer. */
type WorkflowServices = {
  readonly harness: DurableHarness["Service"];
  readonly commit: CommitService["Service"];
  /** The supervisor link a child process holds; absent in an in-process graph. */
  readonly link: Option.Option<ChildLink["Service"]>;
};

/** One call's effect, with the two services the layer resolved for it. */
const withServices = <A, E>(
  effect: Effect.Effect<A, E, DurableHarness | CommitService>,
  services: WorkflowServices,
): Effect.Effect<A, E> =>
  effect.pipe(
    Effect.provideService(DurableHarness, services.harness),
    Effect.provideService(CommitService, services.commit),
  );

type WorkflowToolkit = {
  readonly runId: string;
  readonly runTaskId: number;
};

const toolkitOf = Effect.fnUntraced(function* (
  api: ToolExecutionApi,
  context: Context,
  reason: "not-running" | "unknown-gate" = "not-running",
): Effect.fn.Return<WorkflowToolkit, WorkflowError> {
  const toolkit = yield* Effect.promise(() =>
    api.snapshot(ToolkitDoc, api.conversationId, context),
  );
  if (toolkit === undefined || toolkit.runId === "" || toolkit.runTaskId === 0) {
    return yield* WorkflowRefused.make({
      reason,
      message:
        "This conversation is not a workflow run; the run tools need a workflow's child conversation.",
    });
  }
  return { runId: toolkit.runId, runTaskId: toolkit.runTaskId };
});

const workflowDocOf = Effect.fnUntraced(function* (
  runId: string,
): Effect.fn.Return<Readonly<RunMetadata>, WorkflowError, DurableHarness> {
  const harness = yield* DurableHarness;
  // A harness refusal stays a defect here, as the promise accessor's rejection did.
  const doc = yield* harness.snapshot(RunDoc, runId).pipe(Effect.orDie);
  if (doc === undefined) {
    return yield* RunNotFound.make({ message: `Run ${runId} not found.` });
  }
  return doc;
});

/** Resolves and binds one scripted child; a mistake here fails the call, not a value. */
const planChild = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  api: ToolExecutionApi,
  agent: string,
  task: string,
): Effect.fn.Return<RunPlan, WorkflowError> {
  const plan = yield* planLaunch(
    { kind: "single", agent, task },
    runtime.catalogue,
    runtime.host(),
  ).pipe(
    // A widened definition needs an inline one, which a script never passes: it stays
    // a defect, as the promise seam's rethrow made it.
    Effect.catchTag("DefinitionWidened", (error) => Effect.die(error)),
  );
  if (plan.definition.codemode === "runs") {
    // Not a refusal: a script cannot recover from naming a workflow-only definition.
    return yield* Effect.die(
      WorkflowOnly.make({
        message: `Definition "${agent}" runs workflows only; a script cannot start another workflow.`,
      }),
    );
  }
  yield* Effect.orDie(
    bindToolkit(
      plan.definition,
      resolverFor({
        registry: api.registry,
        skills: runtime.skills,
        presence: runtime.mcpPresence,
      }),
    ),
  );
  return plan;
});

/** One child's budget: child level, request level, definition, then the config default. */
const budgetFor = (
  runtime: SessionRuntime,
  input: {
    readonly child?: number | undefined;
    readonly request?: number | undefined;
    readonly definition: AgentDefinition;
  },
): number =>
  resolveMaxTurns({
    ...(input.child === undefined ? {} : { child: input.child }),
    ...(input.request === undefined ? {} : { request: input.request }),
    ...(input.definition.maxTurns === undefined ? {} : { definition: input.definition.maxTurns }),
    configDefault: runtime.config.maxTurns,
    ceiling: runtime.config.maxTurnsCeiling,
  });

const childOutcome = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  runId: string,
): Effect.fn.Return<ChildOutcome, never, DurableHarness> {
  const view = yield* viewRun(runId, runtime);
  return { run: runId, answer: view.answer ?? "", status: view.status };
});

/** The conversation that owns the workflow run task: a task-owned child must live in it. */
const ownerConversation = Effect.fnUntraced(function* (
  api: ToolExecutionApi,
  runTaskId: number,
  context: Context,
): Effect.fn.Return<ConversationId, WorkflowError> {
  const owner = yield* step(() => api.getTask(toTaskId(runTaskId), context));
  if (owner === undefined) {
    return yield* WorkflowRefused.make({
      reason: "not-running",
      message: "The workflow run task is not open; this script cannot start a child.",
    });
  }
  return owner.conversationId;
});

/** The run status a settled outcome reads as. */
const statusOfResult = (result: RunResult): RunStatus =>
  Match.value(result).pipe(
    Match.discriminators("status")({
      answered: () => "answered" as const,
      failed: () => "failed" as const,
      denied: () => "denied" as const,
      stopped: () => "stopped" as const,
    }),
    Match.exhaustive,
  );

/** One settled sibling, as the script's `launch` reads it: no store of its own is opened. */
const outcomeOfSettle = (runId: string, result: RunResult): ChildOutcome => ({
  run: runId,
  answer: result.status === "answered" ? result.answer : "",
  status: statusOfResult(result),
});

/** A link refusal is the script's own refusal: the sibling never started. */
const refusedSibling = (detail: string): WorkflowRefused =>
  WorkflowRefused.make({ reason: "not-running", message: detail });

/**
 * The supervisor mints the sibling, and the script waits for its settle. The
 * launch is memoised by the call, so a replay after a park never starts a second
 * child; the settle arrives as a control message the child commits as a signal.
 */
const launchUpward = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof LaunchArgs.Type,
  api: ToolExecutionApi,
  context: Context,
  toolkit: WorkflowToolkit,
  link: ChildLink["Service"],
): Effect.fn.Return<LaunchOutcome, WorkflowError, DurableHarness | CommitService> {
  const memoName = `launch.sibling.${api.callId}`;
  const known = yield* step(() => api.memo<string>(memoName, context));
  let runId = known;
  if (runId === undefined) {
    const request: SiblingRequest = {
      request: {
        kind: "single",
        agent: args.agent,
        task: args.task,
        ...(args.maxTurns === undefined ? {} : { maxTurns: args.maxTurns }),
        ...(args.execution === undefined ? {} : { execution: args.execution }),
      },
      host: runtime.host(),
    };
    const answer = yield* link
      .launchRun(request)
      .pipe(
        Effect.mapError((failure) =>
          refusedSibling(
            `Run ${toolkit.runId} could not reach the supervisor to launch a sibling (${failure._tag}).`,
          ),
        ),
      );
    if (Result.isFailure(answer)) return yield* refusedSibling(answer.failure.detail);
    // The durable winner is the id every replay reads, so one call starts one child.
    runId = yield* step(() => api.memo(memoName, answer.success, context));
  }
  // A detached launch answers the run id, the opening status and an empty answer.
  if (args.execution === "detached") {
    return LAUNCH_OUTCOME.settled({ run: runId, answer: "", status: "queued" });
  }
  const until = yield* step(() =>
    api.memo(`settle.deadline.${api.callId}`, api.now() + DAY_MS, context),
  );
  const settled = yield* waitForSettle({
    siblingRunId: runId,
    taskId: api.taskId,
  }).pipe(Effect.orDie);
  return Option.match(settled, {
    onNone: () => LAUNCH_OUTCOME.pending(settleKey(runId), until),
    onSome: (outcome) => LAUNCH_OUTCOME.settled(outcomeOfSettle(runId, outcome)),
  });
});

const launchLocal = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof LaunchArgs.Type,
  api: ToolExecutionApi,
  context: Context,
  toolkit: WorkflowToolkit,
): Effect.fn.Return<ChildOutcome, WorkflowError, DurableHarness | CommitService> {
  const parent = yield* workflowDocOf(toolkit.runId);
  const plan = yield* planChild(runtime, api, args.agent, args.task);
  const lane = args.lane ?? parent.lane;
  const owner = yield* ownerConversation(api, toolkit.runTaskId, context);
  const identity = requestId(runtime.sessionId, {
    kind: "single",
    agent: args.agent,
    task: args.task,
    workflow: toolkit.runId,
    call: api.callId,
    ...(args.execution === "detached" ? { execution: "detached" as const } : {}),
  });
  const maxTurns = budgetFor(runtime, {
    request: args.maxTurns,
    definition: plan.definition,
  });

  const claimed = yield* Effect.orDie(
    claimSingle(
      // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is released.
      (change, commitContext, commitOptions) => api.commit(change, commitContext, commitOptions),
      {
        runTask: runtime.tasks.run,
        input: {
          requestId: identity,
          definition: plan.definition,
          task: args.task,
          host: runtime.host(),
          lane,
          maxTurns,
        },
        requestedAgent: args.agent,
        conversationId: owner,
        ownership: { kind: "task", taskId: toTaskId(toolkit.runTaskId) },
        mode: "single",
        ...(args.execution === undefined ? {} : { execution: args.execution }),
        parent: {
          runId: toolkit.runId,
          definition: parent.definition,
          lane: parent.lane,
          mode: parent.mode,
        },
        index: true,
      },
    ),
  );

  // A detached launch answers the run id, the opening status and an empty answer; the
  // notice reports the end. Reading the task here would race the child's own start.
  if (args.execution === "detached") {
    return { run: claimed.runId, answer: "", status: "queued" };
  }
  yield* step(() => api.waitForTask(toTaskId(claimed.taskId), context));
  return yield* childOutcome(runtime, claimed.runId);
});

/**
 * One scripted launch. A graph that holds the supervisor link mints the sibling
 * upward and waits for its settle; a graph without one (the in-process host and
 * its fixtures) claims the child in this store and waits on its task.
 */
const launchChild = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof LaunchArgs.Type,
  api: ToolExecutionApi,
  context: Context,
  link: Option.Option<ChildLink["Service"]>,
): Effect.fn.Return<LaunchOutcome, WorkflowError, DurableHarness | CommitService> {
  const toolkit = yield* toolkitOf(api, context);
  if (Option.isSome(link)) {
    return yield* launchUpward(runtime, args, api, context, toolkit, link.value);
  }
  const outcome = yield* launchLocal(runtime, args, api, context, toolkit);
  return LAUNCH_OUTCOME.settled(outcome);
});

const laneView = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  name: string,
): Effect.fn.Return<LaneView, never, DurableHarness> {
  const view = yield* viewSession(runtime);
  return (
    Option.getOrUndefined(Arr.findFirst(view.lanes, (lane) => lane.name === name)) ?? {
      name,
      running: 0,
      queued: 0,
      answered: 0,
    }
  );
});

const statusProjection = Effect.fnUntraced(function* (
  run: string | undefined,
): Effect.fn.Return<typeof StatusProjection.Type, WorkflowError, DurableHarness> {
  const harness = yield* DurableHarness;
  const index = yield* harness.snapshot(RunIndexDoc).pipe(Effect.orDie);
  const runIds = run === undefined ? (index?.runIds ?? []) : [run];
  const runs: { run: string; definition: string; lane: string; status: RunStatus }[] = [];
  for (const runId of runIds) {
    // A named run must exist: an unknown id is a refusal, not an empty list.
    const doc =
      run === undefined
        ? yield* harness.snapshot(RunDoc, runId).pipe(Effect.orDie)
        : yield* workflowDocOf(runId);
    if (doc === undefined) continue;
    const taskNumber = doc.taskId;
    const task =
      taskNumber === null
        ? undefined
        : yield* harness.getTask(toTaskId(taskNumber)).pipe(Effect.orDie);
    runs.push({ run: runId, definition: doc.definition, lane: doc.lane, status: statusOf(task) });
  }
  return { runs };
});

const runRef = Effect.fnUntraced(function* (
  run: string,
): Effect.fn.Return<typeof RunRef.Type, WorkflowError, DurableHarness> {
  const doc = yield* workflowDocOf(run);
  return {
    run,
    conversationId: doc.childConversationId,
    gateRunId: doc.gateRunId === "" ? run : doc.gateRunId,
  };
});

const refuseOwnRun = (toolkit: WorkflowToolkit, run: string, verb: string): void => {
  if (toolkit.runId === run) {
    throw WorkflowRefused.make({
      reason: "own-run",
      message: `Run ${run} is this script's own run; a script cannot ${verb} it.`,
    });
  }
};

const scriptGateName = (name: string): string => `script:${name}`;

/**
 * Commits a pending gate for the workflow run and reports whether to park. A
 * repeated name from another call of the same run is refused. The write goes
 * through the graph's harness service, so a failed commit arrives as one typed
 * `HarnessFailure` on this call's channel instead of escaping the script unnamed.
 */
const gateOfWorkflow = Effect.fnUntraced(function* (
  args: typeof GateArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<
  GateOutcome,
  WorkflowError | HarnessClosed | HarnessFailure,
  DurableHarness | CommitService
> {
  const toolkit = yield* toolkitOf(api, context, "unknown-gate");
  const name = scriptGateName(args.name);
  const key = gateKey(toolkit.runId, name);
  const ownTaskId = api.taskId;
  const existing = yield* Effect.promise(() => api.snapshot(GateDoc, key, context));
  if (existing !== undefined && existing.status !== "expired") {
    if (!existing.taskIds.includes(ownTaskId)) {
      return yield* WorkflowRefused.make({
        reason: "duplicate-gate",
        message: `Gate ${name} already exists for run ${toolkit.runId}.`,
      });
    }
    return existing.status === "pending"
      ? GATE_OUTCOME.pending(key, existing.deadline)
      : GATE_OUTCOME.decided(decisionOf(existing));
  }

  const until = yield* Effect.promise(() =>
    api.memo(`gate.deadline.${key}`, api.now() + DAY_MS, context),
  );
  const harness = yield* DurableHarness;
  yield* requestGate(
    api,
    { key, runId: toolkit.runId, gate: name, tool: "gate", until },
    context,
    // A delegating closure over the session harness's committer, never the borrowed member.
    (change, commitContext, options) => harness.commit(change, commitContext, options),
  );
  const record = yield* Effect.promise(() => api.snapshot(GateDoc, key, context));
  if (record?.status === "pending") return GATE_OUTCOME.pending(key, until);
  return GATE_OUTCOME.decided(decisionOf(record));
});

const launchManyOf = Effect.fnUntraced(function* (
  _runtime: SessionRuntime,
  _args: typeof ManyArgs.Type,
  _api: ToolExecutionApi,
  _context: Context,
) {
  // A group is never a task in one store; the Slice 5 coordinator owns it.
  return yield* Effect.die(new Error("a group needs the coordinator"));
});

/** Steer one child of the run; a refused control action stays a value the script can read. */
const steerOf = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof SteerArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<void, WorkflowError, DurableHarness | CommitService> {
  const toolkit = yield* toolkitOf(api, context);
  refuseOwnRun(toolkit, args.run, "steer");
  yield* asRefusal(
    control(
      { action: "steer", run: args.run, message: args.message },
      { runtime, wait: { policy: "settle", waitMs: 0 } },
    ),
  );
});

/** Stop one child of the run; a script never stops or steers its own run. */
const stopOf = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof StopArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<void, WorkflowError, DurableHarness | CommitService> {
  const toolkit = yield* toolkitOf(api, context);
  refuseOwnRun(toolkit, args.run, "stop");
  yield* asRefusal(
    control({ action: "stop", run: args.run }, { runtime, wait: { policy: "settle", waitMs: 0 } }),
  );
});

/** The eight methods, each one call with the graph's two services provided for it. */
const workflowMethods = (
  runtime: SessionRuntime,
  services: WorkflowServices,
): WorkflowService["Service"] => ({
  launch: (args, api, context) =>
    withServices(launchChild(runtime, args, api, context, services.link), services),
  launchMany: (args, api, context) =>
    withServices(launchManyOf(runtime, args, api, context), services),
  lane: (args) => withServices(laneView(runtime, args.name), services),
  status: (args) => withServices(statusProjection(args.run), services),
  ref: (args) => withServices(runRef(args.run), services),
  steer: (args, api, context) => withServices(steerOf(runtime, args, api, context), services),
  stop: (args, api, context) => withServices(stopOf(runtime, args, api, context), services),
  gate: (args, api, context) => withServices(gateOfWorkflow(args, api, context), services),
});

/**
 * The service as one program inside the live handle's graph. This is the tool
 * entry point: the graph already built the layer, so a call only yields it.
 */
const call = <A, E>(
  current: Ref.Ref<HandleAccessor | undefined>,
  use: (service: WorkflowService["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E> => {
  // The same failure as before: a synchronous throw with the identical message,
  // so the tool payload stays byte-identical.
  const handle = Ref.getUnsafe(current);
  if (handle?.run === undefined) {
    throw new Error("The delegation runtime is not ready; start a session first.");
  }
  return handle.run(Effect.flatMap(WorkflowService, use));
};

/** A refusal is a value the script can branch on; a mistake throws, so code mode raises. */
const refusalResult = (error: unknown): ToolExecutionResult => {
  if (isRefusal(error)) {
    return { output: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
};

/**
 * Runs one command; a refusal comes back as a failure result, anything else throws.
 * This is the file's one `Effect.runPromise`: the tool seam, where a script's call
 * becomes a promise the released `ToolRegistration.execute` accepts.
 */
export const settleOutcome = async <A, E>(
  effect: Effect.Effect<A, E>,
): Promise<Result.Result<A, ToolExecutionResult>> => {
  try {
    return Result.succeed(await Effect.runPromise(effect));
  } catch (error) {
    return Result.fail(refusalResult(error));
  }
};

/** Bounded outputs are local values, but the tool seam requires JSON: encode, never cast. */
const jsonOf = (value: unknown): JsonValue =>
  Result.getOrThrow(Schema.encodeUnknownResult(Schema.MutableJson)(value));

const settle = async <A, E>(
  effect: Effect.Effect<A, E>,
  present: (value: A) => unknown,
): Promise<ToolExecutionResult> => {
  const settled = await settleOutcome(effect);
  if (Result.isFailure(settled)) return settled.failure;
  return { structuredOutput: jsonOf(present(settled.success)) };
};

/** A command with no structured value: answer with text, and a refusal as an error result. */
const settleText = async <E>(
  effect: Effect.Effect<void, E>,
  text: string,
): Promise<ToolExecutionResult> => {
  const settled = await settleOutcome(effect);
  return Result.isSuccess(settled) ? { output: [{ type: "text", text }] } : settled.failure;
};

const runTool = <T, J = unknown>(options: {
  readonly name: (typeof RUN_TOOL_NAMES)[number];
  readonly description: string;
  readonly parameters: DeclaredSchema<T>;
  readonly output?: DeclaredSchema<J>;
  readonly execute: (
    args: T,
    api: ToolExecutionApi,
    context: Context,
  ) => Promise<ToolExecutionResult | ToolPark>;
}): ToolRegistration =>
  defineTool({
    name: options.name,
    description: options.description,
    parameters: options.parameters.json,
    callers: ["tools"],
    replay: "safe",
    ...(options.output === undefined ? {} : { structuredOutputSchema: options.output.json }),
    execute: async (raw, api, context) =>
      options.execute(decode(options.parameters.schema, raw), api, context),
  });

/** The eight script tools over the service, each call entering the live handle. */
export const runTools = (
  current: Ref.Ref<HandleAccessor | undefined>,
): readonly ToolRegistration[] => [
  runTool({
    name: "launch",
    description:
      "Start one child run in the workflow's lane, wait for it, and return its run id, " +
      'answer and status. With execution: "detached" it answers the run id, the empty ' +
      "string and the opening status without waiting.",
    parameters: declared(LaunchArgs),
    output: declared(ChildOutcome),
    execute: async (args, api, context) => {
      const settled = await settleOutcome(
        call(current, (service) => service.launch(args, api, context)),
      );
      if (Result.isFailure(settled)) return settled.failure;
      const value = settled.success;
      // A sibling that has not settled parks the task on the run's own signal.
      return value.kind === "pending"
        ? {
            kind: "sleep",
            checkpoint: { args: jsonOf(args) },
            signals: [SettleSignal.key(value.key)],
            until: value.until,
          }
        : { structuredOutput: jsonOf(value.outcome) };
    },
  }),
  runTool({
    name: "launch_many",
    description:
      "Start a group of child runs in one lane, wait for all of them, and return one " +
      'run id, answer and status per child. With execution: "detached" each child answers ' +
      "the empty string and the opening status.",
    parameters: declared(ManyArgs),
    output: declared(ChildOutcomes),
    execute: (args, api, context) =>
      settle(
        call(current, (service) => service.launchMany(args, api, context)),
        (value) => value,
      ),
  }),
  runTool({
    name: "lane",
    description: "Read one lane's running, queued and answered counts.",
    parameters: declared(LaneArgs),
    output: declared(LaneView),
    execute: (args) =>
      settle(
        call(current, (service) => service.lane(args)),
        (value) => value,
      ),
  }),
  runTool({
    name: "status",
    description:
      "Read every run of this session, or one run, as run id, definition, lane and status.",
    parameters: declared(StatusArgs),
    output: declared(StatusProjection),
    execute: (args) =>
      settle(
        call(current, (service) => service.status(args)),
        (value) => value,
      ),
  }),
  runTool({
    name: "ref",
    description: "Read one run's id, child conversation and gate run.",
    parameters: declared(RefArgs),
    output: declared(RunRef),
    execute: (args) =>
      settle(
        call(current, (service) => service.ref(args)),
        (value) => value,
      ),
  }),
  runTool({
    name: "steer",
    description: "Send a message to a running child of this workflow.",
    parameters: declared(SteerArgs),
    execute: (args, api, context) =>
      settleText(
        call(current, (service) => service.steer(args, api, context)),
        `steered ${args.run}`,
      ),
  }),
  runTool({
    name: "stop",
    description: "Stop a child of this workflow.",
    parameters: declared(StopArgs),
    execute: (args, api, context) =>
      settleText(
        call(current, (service) => service.stop(args, api, context)),
        `stopped ${args.run}`,
      ),
  }),
  runTool({
    name: "gate",
    description: "Ask a person to approve or deny a named gate, then return the decision.",
    parameters: declared(GateArgs),
    output: declared(GateDecisionOut),
    execute: async (args, api, context) => {
      const settled = await settleOutcome(
        call(current, (service) => service.gate(args, api, context)),
      );
      if (Result.isFailure(settled)) return settled.failure;
      const outcome = settled.success;
      if (outcome.kind === "pending") {
        return {
          kind: "sleep",
          signals: [GateDecision.key(outcome.key)],
          until: outcome.until,
        };
      }
      return { structuredOutput: { decision: outcome.decision } };
    },
  }),
];

/** The `runs` extension: the namespace, the script section and, in a session runtime, the tools. */
export const createRunsExtension = (session?: Ref.Ref<HandleAccessor | undefined>): Extension =>
  defineExtension({
    name: RUNS_EXTENSION,
    namespace: {
      name: RUNS_EXTENSION,
      description: "Start and control delegation runs from a workflow script.",
      instructions:
        "Every call starts or reads a run. `launch` starts one child and waits for it; " +
        "`launch_many` starts a group. Prefer `launch_many` for parallel children: " +
        "the lane cap admits a group, not a single launch.",
    },
    ...(session === undefined ? {} : { tools: runTools(session) }),
    sections: [workflowSection()],
  });

export { refusingSandbox, RefusingSandbox, WORKFLOW_SECTION_KEY } from "./workflow-section.ts";
export { diagnosticSandbox } from "./workflow-section.ts";
