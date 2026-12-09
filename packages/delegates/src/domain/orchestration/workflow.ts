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
  Array as EffectArray,
  Context as EffectContext,
  Effect,
  Layer,
  Ref,
  Result,
  Schema,
  Option,
} from "effect";
import type { HandleAccessor } from "../../runtime/handle.ts";
import { SessionRuntimeTag } from "../../runtime/session-tag.ts";
import type { SessionRuntime } from "../../runtime/session.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { CommitService } from "../../runtime/commit.ts";
import { type HarnessClosed, type HarnessFailure, requestId } from "../../runtime/bridge.ts";
import { DefinitionNotFound, type AgentDefinition } from "../definitions.ts";
import { RUN_TOOL_NAMES, RUNS_EXTENSION } from "../names.ts";
import {
  claimLaunch,
  resolverFor,
  RunDoc,
  RunIndexDoc,
  type LaunchClaim,
  type RunMetadata,
} from "../run-records.ts";
import { bindToolkit, ToolkitDoc } from "../toolkit.ts";
import { statusOf, viewRun, viewSession, LaneView, RunStatus } from "../view.ts";
import { taskId as toTaskId } from "../ids.ts";
import { declared, decode, type DeclaredSchema } from "../tool-schema.ts";
import { control, RunNotFound, RunNotResumable, RunNotRunning } from "./control.ts";
import type { FanoutInput } from "./fanout.ts";
import { DAY_MS, decisionOf, GateDecision, GateDoc, gateKey, requestGate } from "./gates.ts";
import {
  awaitChildren,
  HostModelMissing,
  claimSingle,
  planLaunch,
  WorkflowOnly,
  type RunPlan,
} from "./launch.ts";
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
    ): Effect.Effect<ChildOutcome, WorkflowError>;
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
>()("@ftrdotdev/pi-delegates/domain/orchestration/workflow/WorkflowService") {
  static layer = Layer.effect(
    WorkflowService,
    Effect.gen(function* () {
      const runtime = yield* SessionRuntimeTag;
      // Both tags are graph nodes: the layer resolves them once and hands them to each
      // call, so the service's own type stays its purpose and not its dependencies.
      const harness = yield* DurableHarness;
      const commit = yield* CommitService;
      return WorkflowService.of(workflowMethods(runtime, { harness, commit }));
    }),
  );
}

/** The two graph services a script method reads, resolved once by the layer. */
type WorkflowServices = {
  readonly harness: DurableHarness["Service"];
  readonly commit: CommitService["Service"];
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
  runtime: SessionRuntime,
  runId: string,
): Effect.fn.Return<Readonly<RunMetadata>, WorkflowError> {
  const doc = yield* Effect.promise(() => runtime.snapshot(RunDoc, runId));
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

const launchChild = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof LaunchArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<ChildOutcome, WorkflowError, DurableHarness | CommitService> {
  const toolkit = yield* toolkitOf(api, context);
  const parent = yield* workflowDocOf(runtime, toolkit.runId);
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

type ClaimedChild = LaunchClaim & { readonly createdTaskId?: number };

const launchGroup = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof ManyArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<
  { readonly childRunIds: readonly string[] },
  WorkflowError,
  DurableHarness | CommitService
> {
  const toolkit = yield* toolkitOf(api, context);
  const parent = yield* workflowDocOf(runtime, toolkit.runId);
  const lane = args.lane ?? parent.lane;
  const owner = yield* ownerConversation(api, toolkit.runTaskId, context);
  const commit = yield* CommitService;
  const children: {
    agent: string;
    task: string;
    definition: AgentDefinition;
    maxTurns: number;
  }[] = [];
  for (const child of args.children) {
    const plan = yield* planChild(runtime, api, child.agent, child.task);
    children.push({
      agent: child.agent,
      task: child.task,
      definition: plan.definition,
      maxTurns: budgetFor(runtime, {
        ...(child.maxTurns === undefined ? {} : { child: child.maxTurns }),
        request: args.maxTurns,
        definition: plan.definition,
      }),
    });
  }
  const identity = requestId(runtime.sessionId, {
    kind: "fanout",
    workflow: toolkit.runId,
    call: api.callId,
    agents: args.children,
    ...(args.execution === "detached" ? { execution: "detached" as const } : {}),
  });

  const claimed: ClaimedChild = yield* Effect.orDie(
    commit.commit(
      // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is released.
      (change, commitContext, commitOptions) => api.commit(change, commitContext, commitOptions),
      context,
      Effect.fnUntraced(function* (tx) {
        const seed = {
          definition: "fanout",
          lane,
          mode: "fanout" as const,
          ...(args.execution === undefined ? {} : { execution: args.execution }),
          parentRunId: toolkit.runId,
        };
        // The claim stays promise-shaped until it converts; it reads the released transaction.
        const claim = yield* step(() =>
          claimLaunch(tx.released, {
            requestId: identity,
            definition: "fanout",
            lane,
            seed,
          }),
        );
        if (claim.reuseTaskId !== undefined) return claim;

        const input: FanoutInput = {
          runId: claim.runId,
          lane,
          children,
          host: runtime.host(),
          maxTurns: runtime.config.maxTurns,
          ...(args.execution === undefined ? {} : { execution: args.execution }),
          policy: "allSettled",
          review: false,
          parentRunId: toolkit.runId,
          parentDefinition: parent.definition,
        };
        const taskId = yield* tx.createTask(runtime.tasks.fanout, input, {
          ownership: { kind: "task", taskId: toTaskId(toolkit.runTaskId) },
          conversationId: owner,
        });
        const doc = yield* tx.doc(RunDoc, claim.runId, seed);
        doc.requestedAgent = "fanout";
        doc.task = `fanout: ${children.length} children`;
        doc.requestId = identity;
        doc.attempt = claim.attempt;
        doc.taskId = taskId;
        doc.gateRunId = toolkit.runId;
        doc.parentRunId = toolkit.runId;
        const index = yield* tx.doc(RunIndexDoc);
        if (!index.runIds.includes(claim.runId)) index.runIds.push(claim.runId);
        return { ...claim, createdTaskId: taskId };
      }),
    ),
  );

  const taskId = claimed.reuseTaskId ?? claimed.createdTaskId;
  if (taskId === undefined) throw new Error("The workflow group task was not created.");
  // A detached group answers its children's run ids: the notice reports their ends.
  if (args.execution === "detached") {
    yield* awaitChildren(runtime, claimed.runId, children.length);
  } else {
    yield* step(() => api.waitForTask(toTaskId(taskId), context));
  }
  const group = yield* workflowDocOf(runtime, claimed.runId);
  const childRunIds = [...group.childRunIds];
  // The workflow nests the group's children: one list the stop path and the view read.
  yield* Effect.orDie(
    commit.commit(
      // A delegating closure, never the borrowed member: `ToolExecutionApi.commit` is released.
      (change, commitContext, commitOptions) => api.commit(change, commitContext, commitOptions),
      context,
      Effect.fnUntraced(function* (tx) {
        const doc = yield* tx.doc(RunDoc, toolkit.runId, {
          definition: parent.definition,
          lane: parent.lane,
          mode: parent.mode,
        });
        for (const runId of childRunIds) {
          if (!doc.childRunIds.includes(runId)) doc.childRunIds.push(runId);
        }
      }),
    ),
  );
  return { childRunIds };
});

const laneView = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  name: string,
): Effect.fn.Return<LaneView, never, DurableHarness> {
  const view = yield* viewSession(runtime);
  return (
    Option.getOrUndefined(EffectArray.findFirst(view.lanes, (lane) => lane.name === name)) ?? {
      name,
      running: 0,
      queued: 0,
      answered: 0,
    }
  );
});

const statusProjection = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  run: string | undefined,
): Effect.fn.Return<typeof StatusProjection.Type, WorkflowError, DurableHarness> {
  const index = yield* Effect.promise(() => runtime.snapshot(RunIndexDoc));
  const runIds = run === undefined ? (index?.runIds ?? []) : [run];
  const runs: { run: string; definition: string; lane: string; status: RunStatus }[] = [];
  for (const runId of runIds) {
    // A named run must exist: an unknown id is a refusal, not an empty list.
    const doc =
      run === undefined
        ? yield* Effect.promise(() => runtime.snapshot(RunDoc, runId))
        : yield* workflowDocOf(runtime, runId);
    if (doc === undefined) continue;
    const taskNumber = doc.taskId;
    const task =
      taskNumber === null
        ? undefined
        : yield* Effect.promise(() =>
            runtime.run((context) => runtime.harness.getTask(toTaskId(taskNumber), context)),
          );
    runs.push({ run: runId, definition: doc.definition, lane: doc.lane, status: statusOf(task) });
  }
  return { runs };
});

const runRef = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  run: string,
): Effect.fn.Return<typeof RunRef.Type, WorkflowError> {
  const doc = yield* workflowDocOf(runtime, run);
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
      ? { kind: "pending", key, until: existing.deadline }
      : { kind: "decided", decision: decisionOf(existing) };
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
  if (record?.status === "pending") return { kind: "pending", key, until };
  return { kind: "decided", decision: decisionOf(record) };
});

const launchManyOf = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  args: typeof ManyArgs.Type,
  api: ToolExecutionApi,
  context: Context,
): Effect.fn.Return<typeof ChildOutcomes.Type, WorkflowError, DurableHarness | CommitService> {
  const started = yield* launchGroup(runtime, args, api, context);
  // A detached group answers one opening entry per child without reading a task.
  if (args.execution === "detached") {
    return {
      runs: EffectArray.map(started.childRunIds, (runId) => ({
        run: runId,
        answer: "",
        status: "queued" as const,
      })),
    };
  }
  const runs = yield* Effect.forEach(started.childRunIds, (runId) => childOutcome(runtime, runId), {
    concurrency: "unbounded",
  });
  return { runs };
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
  launch: (args, api, context) => withServices(launchChild(runtime, args, api, context), services),
  launchMany: (args, api, context) =>
    withServices(launchManyOf(runtime, args, api, context), services),
  lane: (args) => withServices(laneView(runtime, args.name), services),
  status: (args) => withServices(statusProjection(runtime, args.run), services),
  ref: (args) => withServices(runRef(runtime, args.run), services),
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
    execute: (args, api, context) =>
      settle(
        call(current, (service) => service.launch(args, api, context)),
        (value) => value,
      ),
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
