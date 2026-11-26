import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Context as EffectContext, Effect, Layer, Schema } from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import { requestId } from "../../runtime/bridge.ts";
import { DefinitionNotFound, type AgentDefinition } from "../definitions.ts";
import { RUN_TOOL_NAMES, RUNS_EXTENSION } from "../names.ts";
import { claimLaunch, resolverFor, RunDoc, RunIndexDoc, type LaunchClaim } from "../run-records.ts";
import { bindToolkit, ToolkitDoc } from "../toolkit.ts";
import { statusOf, viewRun, viewSession, LaneView, RunStatus } from "../view.ts";
import { taskId as toTaskId } from "../ids.ts";
import { declared, decode, type DeclaredSchema } from "../tool-schema.ts";
import { control, RunNotFound, RunNotResumable, RunNotRunning } from "./control.ts";
import type { FanoutInput } from "./fanout.ts";
import { DAY_MS, decisionOf, GateDecision, GateDoc, gateKey, requestGate } from "./gates.ts";
import { HostModelMissing, claimSingle, planLaunch, WorkflowOnly } from "./launch.ts";
import { workflowSection } from "./workflow-section.ts";

/** One child of a workflow, as a script reads it: a failed child is a value, not an exception. */
export const ChildOutcome = Schema.Struct({
  run: Schema.String,
  answer: Schema.String,
  status: RunStatus,
});
export type ChildOutcome = Schema.Schema.Type<typeof ChildOutcome>;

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
      readonly decision: Schema.Schema.Type<typeof GateDecisionOut>["decision"];
    };

const LaunchArgs = Schema.Struct({
  agent: Schema.String,
  task: Schema.String,
  lane: Schema.optional(Schema.String),
});

const ManyArgs = Schema.Struct({
  children: Schema.Array(Schema.Struct({ agent: Schema.String, task: Schema.String })),
  lane: Schema.optional(Schema.String),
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
  error instanceof WorkflowRefused ||
  error instanceof RunNotFound ||
  error instanceof RunNotResumable ||
  error instanceof RunNotRunning;

const step = <A>(operation: () => Promise<A>): Effect.Effect<A, WorkflowError> =>
  Effect.tryPromise({
    try: operation,
    catch: (error) => {
      if (isRefusal(error)) return error;
      // A definition, a host model or a sandbox that cannot resolve is a mistake, not a refusal.
      throw error;
    },
  });

export interface WorkflowDeps {
  /** The session runtime, resolved per tool execute: the registry predates the harness. */
  readonly runtime: () => SessionRuntime;
}

export interface WorkflowServiceShape {
  launch(
    args: Schema.Schema.Type<typeof LaunchArgs>,
    api: ToolExecutionApi,
    context: Context,
  ): Effect.Effect<ChildOutcome, WorkflowError>;
  launchMany(
    args: Schema.Schema.Type<typeof ManyArgs>,
    api: ToolExecutionApi,
    context: Context,
  ): Effect.Effect<Schema.Schema.Type<typeof ChildOutcomes>, WorkflowError>;
  lane(
    args: Schema.Schema.Type<typeof LaneArgs>,
  ): Effect.Effect<Schema.Schema.Type<typeof LaneView>, WorkflowError>;
  status(
    args: Schema.Schema.Type<typeof StatusArgs>,
  ): Effect.Effect<Schema.Schema.Type<typeof StatusProjection>, WorkflowError>;
  ref(
    args: Schema.Schema.Type<typeof RefArgs>,
  ): Effect.Effect<Schema.Schema.Type<typeof RunRef>, WorkflowError>;
  steer(
    args: Schema.Schema.Type<typeof SteerArgs>,
    api: ToolExecutionApi,
    context: Context,
  ): Effect.Effect<void, WorkflowError>;
  stop(
    args: Schema.Schema.Type<typeof StopArgs>,
    api: ToolExecutionApi,
    context: Context,
  ): Effect.Effect<void, WorkflowError>;
  /**
   * Commits a pending gate and hands it back: the tool parks on it and answers the
   * decision, so the service never waits. A gate of another workflow is refused.
   */
  gate(
    args: Schema.Schema.Type<typeof GateArgs>,
    api: ToolExecutionApi,
    context: Context,
  ): Effect.Effect<GateOutcome, WorkflowError>;
}

/**
 * The script surface as a service. Each tool execute builds its own layer: the
 * layer captures only the lazy runtime getter, so it holds no state.
 */
export class WorkflowService extends EffectContext.Service<WorkflowService, WorkflowServiceShape>()(
  "pi-delegates/orchestration/WorkflowService",
) {
  static layer = (deps: WorkflowDeps) =>
    Layer.sync(WorkflowService, () => WorkflowService.of(workflowMethods(deps)));
}

type WorkflowToolkit = {
  readonly runId: string;
  readonly runTaskId: number;
};

const toolkitOf = async (
  api: ToolExecutionApi,
  context: Context,
  reason: "not-running" | "unknown-gate" = "not-running",
): Promise<WorkflowToolkit> => {
  const toolkit = await api.snapshot(ToolkitDoc, api.conversationId, context);
  if (toolkit === undefined || toolkit.runId === "" || toolkit.runTaskId === 0) {
    throw new WorkflowRefused({
      reason,
      message:
        "This conversation is not a workflow run; the run tools need a workflow's child conversation.",
    });
  }
  return { runId: toolkit.runId, runTaskId: toolkit.runTaskId };
};

const workflowDocOf = async (runtime: SessionRuntime, runId: string) => {
  const doc = await runtime.snapshot(RunDoc, runId);
  if (doc === undefined) {
    throw new RunNotFound({ message: `Run ${runId} not found.` });
  }
  return doc;
};

/** Resolves and binds one scripted child; a mistake here fails the call, not a value. */
const planChild = async (
  runtime: SessionRuntime,
  api: ToolExecutionApi,
  agent: string,
  task: string,
) => {
  const plan = await Effect.runPromise(
    planLaunch({ kind: "single", agent, task }, runtime.catalogue, runtime.host()),
  );
  if (plan.definition.codemode === "runs") {
    throw new WorkflowOnly({
      message: `Definition "${agent}" runs workflows only; a script cannot start another workflow.`,
    });
  }
  await Effect.runPromise(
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
};

const childOutcome = async (runtime: SessionRuntime, runId: string): Promise<ChildOutcome> => {
  const view = await viewRun(runId, runtime);
  return { run: runId, answer: view.answer ?? "", status: view.status };
};

/** The conversation that owns the workflow run task: a task-owned child must live in it. */
const ownerConversation = async (api: ToolExecutionApi, runTaskId: number, context: Context) => {
  const owner = await api.getTask(toTaskId(runTaskId), context);
  if (owner === undefined) {
    throw new WorkflowRefused({
      reason: "not-running",
      message: "The workflow run task is not open; this script cannot start a child.",
    });
  }
  return owner.conversationId;
};

const launchChild = async (
  deps: WorkflowDeps,
  args: Schema.Schema.Type<typeof LaunchArgs>,
  api: ToolExecutionApi,
  context: Context,
): Promise<ChildOutcome> => {
  const runtime = deps.runtime();
  const toolkit = await toolkitOf(api, context);
  const parent = await workflowDocOf(runtime, toolkit.runId);
  const plan = await planChild(runtime, api, args.agent, args.task);
  const lane = args.lane ?? parent.lane;
  const owner = await ownerConversation(api, toolkit.runTaskId, context);
  const identity = requestId(runtime.sessionId, {
    kind: "single",
    agent: args.agent,
    task: args.task,
    workflow: toolkit.runId,
    call: api.callId,
  });

  const claimed = await claimSingle((change) => api.commit(change, context), {
    runTask: runtime.tasks.run,
    input: {
      requestId: identity,
      definition: plan.definition,
      task: args.task,
      host: runtime.host(),
      lane,
      maxTurns: runtime.config.maxTurns,
    },
    requestedAgent: args.agent,
    conversationId: owner,
    ownership: { kind: "task", taskId: toTaskId(toolkit.runTaskId) },
    mode: "single",
    parent: {
      runId: toolkit.runId,
      definition: parent.definition,
      lane: parent.lane,
      mode: parent.mode,
    },
    index: true,
  });

  await api.waitForTask(toTaskId(claimed.taskId), context);
  return childOutcome(runtime, claimed.runId);
};

type ClaimedChild = LaunchClaim & { readonly createdTaskId?: number };

const launchGroup = async (
  deps: WorkflowDeps,
  args: Schema.Schema.Type<typeof ManyArgs>,
  api: ToolExecutionApi,
  context: Context,
): Promise<{ readonly childRunIds: readonly string[] }> => {
  const runtime = deps.runtime();
  const toolkit = await toolkitOf(api, context);
  const parent = await workflowDocOf(runtime, toolkit.runId);
  const lane = args.lane ?? parent.lane;
  const owner = await ownerConversation(api, toolkit.runTaskId, context);
  const children: { agent: string; task: string; definition: AgentDefinition }[] = [];
  for (const child of args.children) {
    const plan = await planChild(runtime, api, child.agent, child.task);
    children.push({ agent: child.agent, task: child.task, definition: plan.definition });
  }
  const identity = requestId(runtime.sessionId, {
    kind: "fanout",
    workflow: toolkit.runId,
    call: api.callId,
    agents: args.children,
  });

  const claimed: ClaimedChild = await api.commit(async (tx) => {
    const seed = {
      definition: "fanout",
      lane,
      mode: "fanout" as const,
      parentRunId: toolkit.runId,
    };
    const claim = await claimLaunch(tx, {
      requestId: identity,
      definition: "fanout",
      lane,
      seed,
    });
    if (claim.reuseTaskId !== undefined) return claim;

    const input: FanoutInput = {
      runId: claim.runId,
      lane,
      children,
      host: runtime.host(),
      maxTurns: runtime.config.maxTurns,
      policy: "allSettled",
      review: false,
      parentRunId: toolkit.runId,
      parentDefinition: parent.definition,
    };
    const taskId = await tx.createTask(runtime.tasks.fanout, input, {
      ownership: { kind: "task", taskId: toTaskId(toolkit.runTaskId) },
      conversationId: owner,
    });
    const doc = await tx.doc(RunDoc, claim.runId, seed);
    doc.requestedAgent = "fanout";
    doc.task = `fanout: ${children.length} children`;
    doc.requestId = identity;
    doc.attempt = claim.attempt;
    doc.taskId = taskId;
    doc.gateRunId = toolkit.runId;
    doc.parentRunId = toolkit.runId;
    const index = await tx.doc(RunIndexDoc);
    if (!index.runIds.includes(claim.runId)) index.runIds.push(claim.runId);
    return { ...claim, createdTaskId: taskId };
  }, context);

  const taskId = claimed.reuseTaskId ?? claimed.createdTaskId;
  if (taskId === undefined) throw new Error("The workflow group task was not created.");
  await api.waitForTask(toTaskId(taskId), context);
  const group = await workflowDocOf(runtime, claimed.runId);
  const childRunIds = [...group.childRunIds];
  // The workflow nests the group's children: one list the stop path and the view read.
  await api.commit(async (tx) => {
    const doc = await tx.doc(RunDoc, toolkit.runId, {
      definition: parent.definition,
      lane: parent.lane,
      mode: parent.mode,
    });
    for (const runId of childRunIds) {
      if (!doc.childRunIds.includes(runId)) doc.childRunIds.push(runId);
    }
  }, context);
  return { childRunIds };
};

const laneView = async (runtime: SessionRuntime, name: string) => {
  const view = await viewSession(runtime);
  return (
    view.lanes.find((lane) => lane.name === name) ?? {
      name,
      running: 0,
      queued: 0,
      answered: 0,
    }
  );
};

const statusProjection = async (
  runtime: SessionRuntime,
  run: string | undefined,
): Promise<Schema.Schema.Type<typeof StatusProjection>> => {
  const index = await runtime.snapshot(RunIndexDoc);
  const runIds = run === undefined ? (index?.runIds ?? []) : [run];
  const runs: { run: string; definition: string; lane: string; status: RunStatus }[] = [];
  for (const runId of runIds) {
    // A named run must exist: an unknown id is a refusal, not an empty list.
    const doc =
      run === undefined
        ? await runtime.snapshot(RunDoc, runId)
        : await workflowDocOf(runtime, runId);
    if (doc === undefined) continue;
    const taskNumber = doc.taskId;
    const task =
      taskNumber === null
        ? undefined
        : await runtime.run((context) => runtime.harness.getTask(toTaskId(taskNumber), context));
    runs.push({ run: runId, definition: doc.definition, lane: doc.lane, status: statusOf(task) });
  }
  return { runs };
};

const runRef = async (
  runtime: SessionRuntime,
  run: string,
): Promise<Schema.Schema.Type<typeof RunRef>> => {
  const doc = await workflowDocOf(runtime, run);
  return {
    run,
    conversationId: doc.childConversationId,
    gateRunId: doc.gateRunId === "" ? run : doc.gateRunId,
  };
};

const refuseOwnRun = (toolkit: WorkflowToolkit, run: string, verb: string): void => {
  if (toolkit.runId === run) {
    throw new WorkflowRefused({
      reason: "own-run",
      message: `Run ${run} is this script's own run; a script cannot ${verb} it.`,
    });
  }
};

const scriptGateName = (name: string): string => `script:${name}`;

/**
 * Commits a pending gate for the workflow run and reports whether to park. A
 * repeated name from another call of the same run is refused.
 */
const gateOfWorkflow = async (
  args: Schema.Schema.Type<typeof GateArgs>,
  api: ToolExecutionApi,
  context: Context,
): Promise<GateOutcome> => {
  const toolkit = await toolkitOf(api, context, "unknown-gate");
  const name = scriptGateName(args.name);
  const key = gateKey(toolkit.runId, name);
  const ownTaskId = api.taskId;
  const existing = await api.snapshot(GateDoc, key, context);
  if (existing !== undefined && existing.status !== "expired") {
    if (!existing.taskIds.includes(ownTaskId)) {
      throw new WorkflowRefused({
        reason: "duplicate-gate",
        message: `Gate ${name} already exists for run ${toolkit.runId}.`,
      });
    }
    return existing.status === "pending"
      ? { kind: "pending", key, until: existing.deadline }
      : { kind: "decided", decision: decisionOf(existing) };
  }

  const until = await api.memo(`gate.deadline.${key}`, api.now() + DAY_MS, context);
  await requestGate(api, { key, runId: toolkit.runId, gate: name, tool: "gate", until }, context);
  const record = await api.snapshot(GateDoc, key, context);
  if (record?.status === "pending") return { kind: "pending", key, until };
  return { kind: "decided", decision: decisionOf(record) };
};

const workflowMethods = (deps: WorkflowDeps): WorkflowServiceShape => ({
  launch: (args, api, context) => step(() => launchChild(deps, args, api, context)),
  launchMany: Effect.fnUntraced(function* (args, api, context) {
    const started = yield* step(() => launchGroup(deps, args, api, context));
    const runtime = deps.runtime();
    const runs = yield* Effect.forEach(
      started.childRunIds,
      (runId) => step(() => childOutcome(runtime, runId)),
      { concurrency: "unbounded" },
    );
    return { runs };
  }),
  lane: (args) => step(() => laneView(deps.runtime(), args.name)),
  status: (args) => step(() => statusProjection(deps.runtime(), args.run)),
  ref: (args) => step(() => runRef(deps.runtime(), args.run)),
  steer: (args, api, context) =>
    step(async () => {
      const runtime = deps.runtime();
      const toolkit = await toolkitOf(api, context);
      refuseOwnRun(toolkit, args.run, "steer");
      await control(
        { action: "steer", run: args.run, message: args.message },
        { runtime, wait: { policy: "settle", waitMs: 0 } },
      );
    }),
  stop: (args, api, context) =>
    step(async () => {
      const runtime = deps.runtime();
      const toolkit = await toolkitOf(api, context);
      refuseOwnRun(toolkit, args.run, "stop");
      await control(
        { action: "stop", run: args.run },
        { runtime, wait: { policy: "settle", waitMs: 0 } },
      );
    }),
  gate: (args, api, context) => step(() => gateOfWorkflow(args, api, context)),
});

/** The service as one program, its layer built per call. */
const call = <A>(
  deps: WorkflowDeps,
  use: (service: WorkflowServiceShape) => Effect.Effect<A, WorkflowError>,
): Effect.Effect<A, WorkflowError> =>
  Effect.gen(function* () {
    const service = yield* WorkflowService;
    return yield* use(service);
  }).pipe(Effect.provide(WorkflowService.layer(deps)));

/** A refusal is a value the script can branch on; a mistake throws, so code mode raises. */
const refusalResult = (error: unknown): ToolExecutionResult => {
  if (isRefusal(error)) {
    return { output: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
};

/** Runs one command; a refusal comes back as a tool result, anything else throws. */
const settleOutcome = async <A>(
  effect: Effect.Effect<A, WorkflowError>,
): Promise<
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly failure: ToolExecutionResult }
> => {
  try {
    return { ok: true, value: await Effect.runPromise(effect) };
  } catch (error) {
    return { ok: false, failure: refusalResult(error) };
  }
};

/** Bounded outputs are local values, but the tool seam requires JSON: encode, never cast. */
const jsonOf = (value: unknown): JsonValue => Schema.encodeUnknownSync(Schema.MutableJson)(value);

const settle = async <A>(
  effect: Effect.Effect<A, WorkflowError>,
  present: (value: A) => unknown,
): Promise<ToolExecutionResult> => {
  const settled = await settleOutcome(effect);
  if (!settled.ok) return settled.failure;
  return { structuredOutput: jsonOf(present(settled.value)) };
};

/** A command with no structured value: answer with text, and a refusal as an error result. */
const settleText = async (
  effect: Effect.Effect<void, WorkflowError>,
  text: string,
): Promise<ToolExecutionResult> => {
  const settled = await settleOutcome(effect);
  return settled.ok ? { output: [{ type: "text", text }] } : settled.failure;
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

/** The eight script tools over the service. */
export const runTools = (runtime: () => SessionRuntime): readonly ToolRegistration[] => {
  const deps: WorkflowDeps = { runtime };
  return [
    runTool({
      name: "launch",
      description:
        "Start one child run in the workflow's lane, wait for it, and return its run id, " +
        "answer and status.",
      parameters: declared(LaunchArgs),
      output: declared(ChildOutcome),
      execute: (args, api, context) =>
        settle(
          call(deps, (service) => service.launch(args, api, context)),
          (value) => value,
        ),
    }),
    runTool({
      name: "launch_many",
      description:
        "Start a group of child runs in one lane, wait for all of them, and return one " +
        "run id, answer and status per child.",
      parameters: declared(ManyArgs),
      output: declared(ChildOutcomes),
      execute: (args, api, context) =>
        settle(
          call(deps, (service) => service.launchMany(args, api, context)),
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
          call(deps, (service) => service.lane(args)),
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
          call(deps, (service) => service.status(args)),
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
          call(deps, (service) => service.ref(args)),
          (value) => value,
        ),
    }),
    runTool({
      name: "steer",
      description: "Send a message to a running child of this workflow.",
      parameters: declared(SteerArgs),
      execute: (args, api, context) =>
        settleText(
          call(deps, (service) => service.steer(args, api, context)),
          `steered ${args.run}`,
        ),
    }),
    runTool({
      name: "stop",
      description: "Stop a child of this workflow.",
      parameters: declared(StopArgs),
      execute: (args, api, context) =>
        settleText(
          call(deps, (service) => service.stop(args, api, context)),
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
          call(deps, (service) => service.gate(args, api, context)),
        );
        if (!settled.ok) return settled.failure;
        const outcome = settled.value;
        if (outcome.kind === "pending") {
          return {
            sleep: { signals: [GateDecision.key(outcome.key)], until: outcome.until },
          };
        }
        return { structuredOutput: { decision: outcome.decision } };
      },
    }),
  ];
};

/** The `runs` extension: the namespace, the script section and, in a session runtime, the tools. */
export const createRunsExtension = (runtime?: () => SessionRuntime): Extension =>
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
    ...(runtime === undefined ? {} : { tools: runTools(runtime) }),
    sections: [workflowSection()],
  });

export { refusingSandbox, RefusingSandbox, WORKFLOW_SECTION_KEY } from "./workflow-section.ts";
export { diagnosticSandbox } from "./workflow-section.ts";
