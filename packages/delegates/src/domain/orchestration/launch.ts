import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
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
import { claimLaunch, resolverFor, RunDoc, RunIndexDoc, type RunInput } from "../run-records.ts";
import { bindToolkit } from "../toolkit.ts";
import type { FanoutChild, FanoutInput, FanoutPolicy, FanoutRequest } from "./fanout.ts";
import { REVIEW_INSTRUCTION } from "./review.ts";
import { CODING_EXTENSION } from "../names.ts";
import { waitForRun } from "./run-wait.ts";
import { viewRun, type RunView } from "../view.ts";

export const SingleRequest = Schema.Struct({
  kind: Schema.Literal("single"),
  agent: Schema.String,
  task: Schema.String,
  definition: Schema.optional(InlineDefinition),
});
export type SingleRequest = Schema.Schema.Type<typeof SingleRequest>;

export const ReviewRequest = Schema.Struct({
  kind: Schema.Literal("review"),
  task: Schema.String,
  reviewers: Schema.Array(Schema.Struct({ agent: Schema.String })),
  lane: Schema.optional(Schema.String),
});
export type ReviewRequest = Schema.Schema.Type<typeof ReviewRequest>;

export type LaunchRequest = SingleRequest | FanoutRequest | ReviewRequest;

export interface HostDefaults {
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly thinkingLevel: ModelThinkingLevel;
}

export interface RunPlan {
  readonly definition: AgentDefinition;
  readonly inline: boolean;
}

export class HostModelMissing extends Schema.TaggedError<HostModelMissing>()("HostModelMissing", {
  message: Schema.String,
}) {}

const EMPTY_APPROVAL = { gates: [] } as const;

const validateToolkit = (definition: AgentDefinition, deps: LaunchDeps): Promise<unknown> =>
  Effect.runPromise(
    bindToolkit(
      definition,
      resolverFor({ registry: deps.runtime.registry.snapshot(), skills: deps.runtime.skills }),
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
      new HostModelMissing({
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
  if (registered === undefined && inline === undefined) {
    return Effect.fail(
      new DefinitionNotFound({
        message: `Definition "${request.agent}" not found. Available: ${availableDefinitionNames(catalogue)}.`,
      }),
    );
  }

  if (inline === undefined) {
    return planned(fillHost(registered!, host), false);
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
      new DefinitionWidened({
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

const textFor = (view: RunView): string => {
  switch (view.status) {
    case "answered":
      return view.definition === "fanout" || view.definition === "review"
        ? `Run ${view.runId}: ${view.answer ?? ""}`
        : (view.answer ?? "");
    case "waiting":
      return view.gates.length > 0
        ? `Run ${view.runId} waits for gate ${view.gates.join(", ")}.`
        : `Run ${view.runId} waits.`;
    case "running":
      return `Run ${view.runId} is running.`;
    case "queued":
      return `Run ${view.runId} is queued.`;
    case "stopped":
      return `Run ${view.runId} is stopped. Resume it with delegate_control.`;
    case "denied":
      return `Run ${view.runId} was denied.`;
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
    await runtime.run((context) => runtime.harness.abortTask(taskId as never, context));
    await runtime.run((context) => runtime.harness.waitForTask(taskId as never, context));
  }
  const view = await viewRun(runId, runtime);
  return { view, text: textFor(view) };
};

/** Launches one agent, waits under the soft deadline and returns its view. */
export const launch = async (request: LaunchRequest, deps: LaunchDeps): Promise<LaunchResult> => {
  if (request.kind === "fanout") return launchFanout(request, deps);
  if (request.kind === "review") return launchReview(request, deps);

  // Strip unknown fields and name the owner-only ones before planning or hashing the request.
  const resolved: SingleRequest =
    request.definition === undefined
      ? request
      : { ...request, definition: decodeInlineDefinition(request.definition) };
  const plan = await planFor(resolved, deps);
  await validateToolkit(plan.definition, deps);
  const identity = requestId(deps.runtime.sessionId, resolved);
  const lane = "default";

  const claim = await deps.runtime.run((context) =>
    deps.runtime.harness.commit(async (tx) => {
      const seed = { definition: plan.definition.name, lane };
      const claimed = await claimLaunch(tx, {
        requestId: identity,
        definition: plan.definition.name,
        lane,
        seed,
      });
      if (claimed.reuseTaskId !== undefined) return claimed;

      const input: RunInput = {
        runId: claimed.runId,
        gateRunId: claimed.runId,
        requestId: identity,
        attempt: claimed.attempt,
        definition: plan.definition,
        task: request.task,
        host: deps.host,
        lane,
        maxTurns: deps.runtime.config.maxTurns,
        submissionKey: `${claimed.runId}:task`,
      };
      const taskId = await tx.createTask(deps.runtime.tasks.run, input, {
        ownership: { kind: "conversation" },
        conversationId: deps.runtime.root.id,
      });
      const doc = await tx.doc(RunDoc, claimed.runId, seed);
      doc.requestedAgent = request.agent;
      doc.task = request.task;
      doc.requestId = identity;
      doc.attempt = claimed.attempt;
      doc.taskId = taskId as unknown as number;
      doc.gateRunId = claimed.runId;
      const index = await tx.doc(RunIndexDoc);
      if (!index.runIds.includes(claimed.runId)) index.runIds.push(claimed.runId);
      return claimed;
    }, deps.context ?? context),
  );

  return finish(claim.runId, deps.runtime, deps.waitMs, deps.signal);
};

const startGroup = async (
  request: LaunchRequest,
  deps: LaunchDeps,
  group: {
    readonly lane: string;
    readonly definition: string;
    readonly children: readonly FanoutChild[];
    readonly policy: FanoutPolicy;
    readonly review: boolean;
    readonly label: string;
  },
): Promise<LaunchResult> => {
  const identity = requestId(deps.runtime.sessionId, request);
  const seed = { definition: group.definition, lane: group.lane };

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
      doc.taskId = taskId as unknown as number;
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
    await validateToolkit(plan.definition, deps);
    children.push({ agent: entry.agent, task: entry.task, definition: plan.definition });
  }
  return startGroup(request, deps, {
    lane: request.lane,
    definition: "fanout",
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
    children,
    policy: "allSettled",
    review: true,
    label: "review",
  });
};
