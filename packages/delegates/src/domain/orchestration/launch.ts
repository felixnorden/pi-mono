import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, Task, TaskOptions, Tx } from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import { requestId } from "../../runtime/bridge.ts";
import {
  AgentDefinition,
  availableDefinitionNames,
  decodeInlineDefinition,
  DefinitionNotFound,
  DefinitionWidened,
  InlineDefinition,
  type DefinitionCatalogue,
} from "../definitions.ts";
import {
  claimLaunch,
  resolverFor,
  RunDoc,
  RunIndexDoc,
  type RunInput,
  type RunMode,
  type RunResult,
  type RunState,
} from "../run-records.ts";
import { bindToolkit } from "../toolkit.ts";
import { FanoutRequest, type FanoutChild, type FanoutInput, type FanoutPolicy } from "./fanout.ts";
import { REVIEW_INSTRUCTION } from "./review.ts";
import { CODING_EXTENSION } from "../names.ts";
import { waitForRun } from "./run-wait.ts";
import { viewRun, type RunView } from "../view.ts";
import { taskId as toTaskId } from "../ids.ts";

export const SingleRequest = Schema.Struct({
  kind: Schema.Literal("single"),
  agent: Schema.String,
  task: Schema.String,
  definition: Schema.optional(InlineDefinition),
});
export type SingleRequest = typeof SingleRequest.Type;

export const ReviewRequest = Schema.Struct({
  kind: Schema.Literal("review"),
  task: Schema.String,
  reviewers: Schema.Array(Schema.Struct({ agent: Schema.String })),
  lane: Schema.optional(Schema.String),
});
export type ReviewRequest = typeof ReviewRequest.Type;

export const WorkflowRequest = Schema.Struct({
  kind: Schema.Literal("workflow"),
  agent: Schema.String,
  script: Schema.String,
  lane: Schema.optional(Schema.String),
});
export type WorkflowRequest = typeof WorkflowRequest.Type;

/** The largest script a workflow launch accepts, in UTF-8 bytes. */
export const MAX_SCRIPT_BYTES = 65_536;

export type LaunchRequest = SingleRequest | FanoutRequest | ReviewRequest | WorkflowRequest;

/** The model's arguments as one union: decode at the tool boundary, never cast. */
export const LaunchRequestSchema = Schema.Union([
  SingleRequest,
  FanoutRequest,
  ReviewRequest,
  WorkflowRequest,
]);

export interface HostDefaults {
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly thinkingLevel: ModelThinkingLevel;
}

export interface RunPlan {
  readonly definition: AgentDefinition;
  readonly inline: boolean;
}

export class HostModelMissing extends Schema.TaggedError<
  HostModelMissing,
  { readonly brand: unique symbol }
>()("HostModelMissing", {
  message: Schema.String,
}) {}

export class WorkflowNotEnabled extends Schema.TaggedError<
  WorkflowNotEnabled,
  { readonly brand: unique symbol }
>()("WorkflowNotEnabled", { message: Schema.String }) {}

export class WorkflowOnly extends Schema.TaggedError<
  WorkflowOnly,
  { readonly brand: unique symbol }
>()("WorkflowOnly", {
  message: Schema.String,
}) {}

export class WorkflowTooLarge extends Schema.TaggedError<
  WorkflowTooLarge,
  { readonly brand: unique symbol }
>()("WorkflowTooLarge", {
  message: Schema.String,
}) {}

const EMPTY_APPROVAL = { gates: [] } as const;

const validateToolkit = (definition: AgentDefinition, deps: LaunchDeps): Promise<unknown> =>
  Effect.runPromise(
    bindToolkit(
      definition,
      resolverFor({
        registry: deps.runtime.registry.snapshot(),
        skills: deps.runtime.skills,
        presence: deps.runtime.mcpPresence,
      }),
    ),
  );

/** Plans one single request and records a missing host model before it can claim a run. */
const planFor = async (request: SingleRequest, deps: LaunchDeps): Promise<RunPlan> => {
  try {
    return await Effect.runPromise(planLaunch(request, deps.catalogue, deps.host));
  } catch (error) {
    if (error instanceof HostModelMissing) {
      deps.runtime.log.write("error", "launch.host_model_missing", { agent: request.agent });
    }
    throw error;
  }
};

const fillHost = (definition: AgentDefinition, host: HostDefaults): AgentDefinition => ({
  ...definition,
  model: definition.model ?? host.model,
  thinkingLevel: definition.thinkingLevel ?? host.thinkingLevel,
});

/** A launch without a model cannot generate: refuse it before a task or a run exists. */
const planned = (
  definition: AgentDefinition,
  inline: boolean,
): Effect.Effect<RunPlan, HostModelMissing> => {
  const model = definition.model;
  if (model === undefined || model.provider === "" || model.modelId === "") {
    return Effect.fail(
      HostModelMissing.make({
        message:
          `Definition "${definition.name}" has no host model: model.provider and ` +
          `model.modelId are empty. Select a model in the session or set both on the definition.`,
      }),
    );
  }
  return Effect.succeed({ definition, inline });
};

/**
 * Resolves a single request into one effective definition. A registered
 * definition of the same name always contributes extensions and approval
 * rules; an inline definition may only narrow the tools (and may fill a model
 * or prompt the registered one leaves unset).
 */
export const planLaunch = (
  request: SingleRequest,
  catalogue: DefinitionCatalogue,
  host: HostDefaults,
): Effect.Effect<RunPlan, DefinitionNotFound | DefinitionWidened | HostModelMissing> => {
  const registered = catalogue.find(request.agent);
  const inline = request.definition;
  if (inline === undefined) {
    if (registered === undefined) {
      return Effect.fail(
        DefinitionNotFound.make({
          message: `Definition "${request.agent}" not found. Available: ${availableDefinitionNames(catalogue)}.`,
        }),
      );
    }
    return planned(fillHost(registered, host), false);
  }

  if (registered === undefined) {
    return planned(
      fillHost(
        {
          ...inline,
          extensions: [CODING_EXTENSION],
          approval: EMPTY_APPROVAL,
        },
        host,
      ),
      true,
    );
  }

  const widened = inline.tools.filter((name) => !registered.tools.includes(name));
  if (widened.length > 0) {
    return Effect.fail(
      DefinitionWidened.make({
        message:
          `Inline definition "${inline.name}" adds tools the registered definition ` +
          `"${registered.name}" does not allow: ${widened.join(", ")}.`,
      }),
    );
  }

  return planned(
    fillHost(
      {
        ...registered,
        name: registered.name,
        role: registered.role,
        prompt: registered.prompt,
        tools: inline.tools,
        cwd: registered.cwd ?? inline.cwd,
        model: registered.model ?? inline.model,
        thinkingLevel: registered.thinkingLevel ?? inline.thinkingLevel,
        extensions: registered.extensions,
        approval: registered.approval,
      },
      host,
    ),
    true,
  );
};

export interface LaunchDeps {
  readonly runtime: SessionRuntime;
  readonly catalogue: DefinitionCatalogue;
  readonly host: HostDefaults;
  readonly waitMs: number;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface LaunchResult {
  readonly view: RunView;
  readonly text: string;
}

/** The run text one tool returns: the answer, the waiting reason or the status. */
export const textFor = (view: RunView): string => {
  switch (view.status) {
    case "answered":
      return view.mode === "fanout" || view.mode === "review"
        ? `Run ${view.runId}: ${view.answer ?? ""}`
        : (view.answer ?? "");
    case "waiting": {
      const parts = [
        ...(view.gates.length > 0 ? [`gate ${view.gates.join(", ")}`] : []),
        ...(view.requests.length > 0 ? [`request ${view.requests.join(", ")}`] : []),
      ];
      return parts.length > 0
        ? `Run ${view.runId} waits for ${parts.join(" and ")}.`
        : `Run ${view.runId} waits.`;
    }
    case "running":
      return `Run ${view.runId} is running.`;
    case "queued":
      return `Run ${view.runId} is queued.`;
    case "stopped":
      return `Run ${view.runId} is stopped. Resume it with delegate_control.`;
    case "denied":
      return view.diagnostic === null
        ? `Run ${view.runId} was denied.`
        : `Run ${view.runId} was denied: ${view.diagnostic}.`;
    case "failed":
      return `Run ${view.runId} failed: ${view.diagnostic ?? "unknown reason"}.`;
  }
};

const finish = async (
  runId: string,
  runtime: SessionRuntime,
  waitMs: number,
  signal: AbortSignal | undefined,
): Promise<LaunchResult> => {
  const runDoc = await runtime.snapshot(RunDoc, runId);
  if (runDoc?.taskId === undefined || runDoc.taskId === null) {
    throw new Error(`Run ${runId} did not record its task.`);
  }
  const taskId = runDoc.taskId;
  const outcome = await waitForRun(
    { runtime, timers: runtime.timers },
    { runId, taskId, waitMs, ...(signal === undefined ? {} : { signal }) },
  );
  if (outcome !== "settled") runtime.log.write("info", `wait.${outcome}`, { runId });
  if (outcome === "aborted") {
    await runtime.run((context) => runtime.harness.abortTask(toTaskId(taskId), context));
    await runtime.run((context) => runtime.harness.waitForTask(toTaskId(taskId), context));
  }
  const view = await viewRun(runId, runtime);
  return { view, text: textFor(view) };
};

/** A codemode definition accepts workflow launches only. */
const assertWorkflowOnly = (agent: string, definition: AgentDefinition): void => {
  if (definition.codemode === "runs") {
    throw WorkflowOnly.make({
      message: `Definition "${agent}" runs workflows only; launch it with kind: "workflow".`,
    });
  }
};

/** A workflow needs the definition's `codemode: "runs"`; without it, no run is claimed. */
const assertWorkflowEnabled = (agent: string, definition: AgentDefinition): void => {
  if (definition.codemode !== "runs") {
    throw WorkflowNotEnabled.make({
      message:
        `Definition "${agent}" does not enable code mode; a workflow launch needs ` +
        `codemode: "runs" on the registered definition.`,
    });
  }
};

const assertScriptSize = (script: string): void => {
  const bytes = Buffer.byteLength(script, "utf8");
  if (bytes > MAX_SCRIPT_BYTES) {
    throw WorkflowTooLarge.make({
      message: `The script is ${bytes} bytes; a workflow script may be at most ${MAX_SCRIPT_BYTES} bytes.`,
    });
  }
};

/** A new request kind must be handled here, or this call fails to compile. */
const assertNever = (value: never): never => {
  throw new Error(`Unhandled launch kind: ${String(value)}`);
};

/** Launches one agent, waits under the soft deadline and returns its view. */
export const launch = async (request: LaunchRequest, deps: LaunchDeps): Promise<LaunchResult> => {
  switch (request.kind) {
    case "fanout":
      return launchFanout(request, deps);
    case "review":
      return launchReview(request, deps);
    case "workflow":
      return launchSingle({ kind: "single", agent: request.agent, task: request.script }, deps, {
        lane: request.lane ?? "workflow",
        mode: "workflow",
      });
    case "single":
      return launchSingle(request, deps, { lane: "default", mode: "single" });
    default:
      return assertNever(request);
  }
};

export interface SingleClaimRequest {
  readonly runTask: Task<RunInput, RunState, RunResult, Record<never, never>>;
  /** The run input without the fields the claim decides: run id, gate run, attempt, submission key. */
  readonly input: Omit<RunInput, "runId" | "gateRunId" | "attempt" | "submissionKey">;
  readonly requestedAgent: string;
  /** The conversation that owns the created task: the root, or the workflow run's owner. */
  readonly conversationId: ConversationId;
  readonly ownership: TaskOptions["ownership"];
  readonly mode: RunMode;
  /** The workflow run whose child this is: recorded as `parentRunId` and appended to its list. */
  readonly parent?: {
    readonly runId: string;
    readonly definition: string;
    readonly lane: string;
    readonly mode: RunMode;
  };
  /** Whether the run index records this run; a scripted child is listed for `status`. */
  readonly index: boolean;
}

export interface SingleClaim {
  readonly runId: string;
  readonly attempt: number;
  readonly taskId: number;
}

/** One commit claims the run, creates its task and writes the run document. */
export type ClaimCommit = <T>(change: (tx: Tx) => T | Promise<T>) => Promise<T>;

/**
 * The one single-run write set: `launch()` and the script's `launch` tool both
 * call it, so neither duplicates the claim, the task, the document or the index.
 */
export const claimSingle = async (
  commit: ClaimCommit,
  request: SingleClaimRequest,
): Promise<SingleClaim> =>
  commit(async (tx) => {
    const seed = {
      definition: request.input.definition.name,
      lane: request.input.lane,
      mode: request.mode,
      ...(request.parent === undefined ? {} : { parentRunId: request.parent.runId }),
    };
    const claimed = await claimLaunch(tx, {
      requestId: request.input.requestId,
      definition: request.input.definition.name,
      lane: request.input.lane,
      seed,
    });
    if (claimed.reuseTaskId !== undefined) {
      return { runId: claimed.runId, attempt: claimed.attempt, taskId: claimed.reuseTaskId };
    }

    const gateRunId = request.parent?.runId ?? claimed.runId;
    const input: RunInput = {
      ...request.input,
      runId: claimed.runId,
      gateRunId,
      attempt: claimed.attempt,
      submissionKey: `${claimed.runId}:task`,
    };
    const taskId = await tx.createTask(request.runTask, input, {
      ownership: request.ownership,
      conversationId: request.conversationId,
    });
    const doc = await tx.doc(RunDoc, claimed.runId, seed);
    doc.requestedAgent = request.requestedAgent;
    doc.task = input.task;
    doc.requestId = input.requestId;
    doc.attempt = claimed.attempt;
    doc.taskId = taskId;
    doc.gateRunId = gateRunId;
    if (request.parent !== undefined) {
      doc.parentRunId = request.parent.runId;
      const parentDoc = await tx.doc(RunDoc, request.parent.runId, {
        definition: request.parent.definition,
        lane: request.parent.lane,
        mode: request.parent.mode,
      });
      if (!parentDoc.childRunIds.includes(claimed.runId)) parentDoc.childRunIds.push(claimed.runId);
    }
    if (request.index) {
      const index = await tx.doc(RunIndexDoc);
      if (!index.runIds.includes(claimed.runId)) index.runIds.push(claimed.runId);
    }
    return { runId: claimed.runId, attempt: claimed.attempt, taskId };
  });

const launchSingle = async (
  request: SingleRequest,
  deps: LaunchDeps,
  options: { readonly lane: string; readonly mode: RunMode },
): Promise<LaunchResult> => {
  // Strip unknown fields and name the owner-only ones before planning or hashing the request.
  const resolved: SingleRequest =
    request.definition === undefined
      ? request
      : { ...request, definition: decodeInlineDefinition(request.definition) };
  const plan = await planFor(resolved, deps);
  if (options.mode === "workflow") {
    assertWorkflowEnabled(request.agent, plan.definition);
    assertScriptSize(request.task);
  } else {
    assertWorkflowOnly(request.agent, plan.definition);
  }
  await validateToolkit(plan.definition, deps);
  const identity = requestId(deps.runtime.sessionId, resolved);
  const lane = options.lane;

  const claim = await deps.runtime.run((context) =>
    claimSingle((change) => deps.runtime.harness.commit(change, deps.context ?? context), {
      runTask: deps.runtime.tasks.run,
      input: {
        requestId: identity,
        definition: plan.definition,
        task: request.task,
        host: deps.host,
        lane,
        maxTurns: deps.runtime.config.maxTurns,
      },
      requestedAgent: request.agent,
      conversationId: deps.runtime.root.id,
      ownership: { kind: "conversation" },
      mode: options.mode,
      index: true,
    }),
  );

  return finish(claim.runId, deps.runtime, deps.waitMs, deps.signal);
};

const startGroup = async (
  request: LaunchRequest,
  deps: LaunchDeps,
  group: {
    readonly lane: string;
    readonly definition: string;
    readonly mode: RunMode;
    readonly children: readonly FanoutChild[];
    readonly policy: FanoutPolicy;
    readonly review: boolean;
    readonly label: string;
  },
): Promise<LaunchResult> => {
  const identity = requestId(deps.runtime.sessionId, request);
  const seed = { definition: group.definition, lane: group.lane, mode: group.mode };

  const claim = await deps.runtime.run((context) =>
    deps.runtime.harness.commit(async (tx) => {
      const claimed = await claimLaunch(tx, {
        requestId: identity,
        definition: group.definition,
        lane: group.lane,
        seed,
      });
      if (claimed.reuseTaskId !== undefined) return claimed;

      const input: FanoutInput = {
        runId: claimed.runId,
        lane: group.lane,
        children: group.children,
        host: deps.host,
        maxTurns: deps.runtime.config.maxTurns,
        policy: group.policy,
        review: group.review,
      };
      const taskId = await tx.createTask(deps.runtime.tasks.fanout, input, {
        ownership: { kind: "conversation" },
        conversationId: deps.runtime.root.id,
      });
      const doc = await tx.doc(RunDoc, claimed.runId, seed);
      doc.requestedAgent = group.lane;
      doc.task = `${group.label}: ${group.children.length} children`;
      doc.requestId = identity;
      doc.attempt = claimed.attempt;
      doc.taskId = taskId;
      doc.gateRunId = claimed.runId;
      const index = await tx.doc(RunIndexDoc);
      if (!index.runIds.includes(claimed.runId)) index.runIds.push(claimed.runId);
      return claimed;
    }, deps.context ?? context),
  );

  return finish(claim.runId, deps.runtime, deps.waitMs, deps.signal);
};

const launchFanout = async (request: FanoutRequest, deps: LaunchDeps): Promise<LaunchResult> => {
  const children: FanoutChild[] = [];
  for (const entry of request.agents) {
    const plan = await planFor({ kind: "single", agent: entry.agent, task: entry.task }, deps);
    assertWorkflowOnly(entry.agent, plan.definition);
    await validateToolkit(plan.definition, deps);
    children.push({ agent: entry.agent, task: entry.task, definition: plan.definition });
  }
  return startGroup(request, deps, {
    lane: request.lane,
    definition: "fanout",
    mode: "fanout",
    children,
    policy: request.policy ?? "allSettled",
    review: false,
    label: "fanout",
  });
};

const launchReview = async (request: ReviewRequest, deps: LaunchDeps): Promise<LaunchResult> => {
  const children: FanoutChild[] = [];
  for (const reviewer of request.reviewers) {
    const plan = await planFor({ kind: "single", agent: reviewer.agent, task: request.task }, deps);
    assertWorkflowOnly(reviewer.agent, plan.definition);
    await validateToolkit(plan.definition, deps);
    children.push({
      agent: reviewer.agent,
      task: request.task,
      definition: {
        ...plan.definition,
        prompt: {
          ...plan.definition.prompt,
          role: `${plan.definition.prompt.role}\n\n${REVIEW_INSTRUCTION}`,
        },
      },
    });
  }
  return startGroup(request, deps, {
    lane: request.lane ?? "review",
    definition: "review",
    mode: "review",
    children,
    policy: "allSettled",
    review: true,
    label: "review",
  });
};
