import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, Task, TaskOptions } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Match, Schema } from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import { DurableHarness } from "../../runtime/harness.ts";
import { CommitService, type Committer } from "../../runtime/commit.ts";
import { operationContext } from "../../runtime/context.ts";
import { requestId, type HarnessClosed, type HarnessFailure } from "../../runtime/bridge.ts";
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
  recordNoticePending,
  resolverFor,
  RunDoc,
  RunIndexDoc,
  type RunInput,
  type RunMode,
  type RunResult,
  type RunState,
} from "../run-records.ts";
import { bindToolkit } from "../toolkit.ts";
import { resolveMaxTurns } from "../turn-budget.ts";
import { Execution } from "../failure.ts";
import { CODING_EXTENSION } from "../names.ts";
import { waitForRun } from "./run-wait.ts";
import { isTerminalStatus, viewRun, type RunView } from "../view.ts";
import { failedText } from "../../presentation/wording.ts";
import { taskId as toTaskId } from "../ids.ts";

export const SingleRequest = Schema.Struct({
  kind: Schema.Literal("single"),
  agent: Schema.String,
  task: Schema.String,
  definition: Schema.optional(InlineDefinition),
  /** The turn budget for this call; a child's own value wins over it. */
  maxTurns: Schema.optional(Schema.Finite),
  /** Absent: `wait`. Part of the request, so part of the run's identity. */
  execution: Schema.optional(Execution),
});
export type SingleRequest = typeof SingleRequest.Type;

/** A group request. The coordinator owns its execution from Slice 5; the wire shape is fixed. */
export const FanoutRequest = Schema.Struct({
  kind: Schema.Literal("fanout"),
  lane: Schema.String,
  agents: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      maxTurns: Schema.optional(Schema.Finite),
    }),
  ),
  maxTurns: Schema.optional(Schema.Finite),
  /** Absent: `allSettled`. */
  policy: Schema.optional(Schema.Literals(["failFast", "allSettled"])),
  /** Absent: `wait`. */
  execution: Schema.optional(Execution),
});
export type FanoutRequest = typeof FanoutRequest.Type;

/** The one normalization: `wait` and absent hash identically, so they are one run. */
export const requestForIdentity = <T extends { readonly execution?: Execution | undefined }>(
  request: T,
): T => (request.execution !== "wait" ? request : { ...request, execution: undefined });

export const ReviewRequest = Schema.Struct({
  kind: Schema.Literal("review"),
  task: Schema.String,
  reviewers: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      /** This reviewer's own budget. */
      maxTurns: Schema.optional(Schema.Finite),
    }),
  ),
  /** The budget for every reviewer this request does not name one for. */
  maxTurns: Schema.optional(Schema.Finite),
  lane: Schema.optional(Schema.String),
  /** Absent: `wait`. */
  execution: Schema.optional(Execution),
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

/**
 * The one decode a launch request crosses. The default would strip an unknown key
 * in silence, so an inline definition's `policy` would vanish rather than be
 * refused by name (D39).
 */
export const decodeLaunchRequest = (input: unknown) =>
  Schema.decodeUnknownResult(LaunchRequestSchema, { onExcessProperty: "error" })(input);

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

const validateToolkit = (
  definition: AgentDefinition,
  deps: LaunchDeps,
): Effect.Effect<void, never> =>
  Effect.orDie(
    bindToolkit(
      definition,
      resolverFor({
        registry: deps.runtime.registry.snapshot(),
        skills: deps.runtime.skills,
        presence: deps.runtime.mcpPresence,
      }),
    ),
  ).pipe(Effect.asVoid);

/** Plans one single request and records a missing host model before it can claim a run. */
const planFor = (request: SingleRequest, deps: LaunchDeps): Effect.Effect<RunPlan, never> =>
  planLaunch(request, deps.catalogue, deps.host).pipe(
    Effect.catchTag("HostModelMissing", (error) =>
      Effect.sync(() => {
        deps.runtime.log.write("error", "launch.host_model_missing", { agent: request.agent });
      }).pipe(Effect.andThen(Effect.fail(error))),
    ),
    // A refusal the caller reads as a thrown error, exactly as the promise form rejected.
    Effect.orDie,
  );

export const fillHost = (definition: AgentDefinition, host: HostDefaults): AgentDefinition => ({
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

  const widened = EffectArray.filter(inline.tools, (name) => !registered.tools.includes(name));
  if (widened.length > 0) {
    return Effect.fail(
      DefinitionWidened.make({
        message:
          `Inline definition "${inline.name}" adds tools the registered definition ` +
          `"${registered.name}" does not allow: ${EffectArray.join(widened, ", ")}.`,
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
export const textFor = (view: RunView): string =>
  Match.value(view.status).pipe(
    Match.when("answered", () =>
      view.mode === "fanout" || view.mode === "review"
        ? `Run ${view.runId}: ${view.answer ?? ""}`
        : (view.answer ?? ""),
    ),
    Match.when("waiting", () => {
      const parts = [
        ...(view.gates.length > 0 ? [`gate ${EffectArray.join(view.gates, ", ")}`] : []),
        ...(view.requests.length > 0 ? [`request ${EffectArray.join(view.requests, ", ")}`] : []),
      ];
      // Waiting with nothing named is a group whose children run, not a decision.
      return parts.length > 0
        ? `Run ${view.runId} waits for ${EffectArray.join(parts, " and ")}.`
        : `Run ${view.runId} is running.`;
    }),
    Match.when("running", () => `Run ${view.runId} is running.`),
    Match.when("queued", () => `Run ${view.runId} is queued.`),
    Match.when("stopped", () => `Run ${view.runId} is stopped. Resume it with delegate_control.`),
    Match.when("denied", () =>
      view.diagnostic === null
        ? `Run ${view.runId} was denied.`
        : `Run ${view.runId} was denied: ${view.diagnostic}.`,
    ),
    Match.when("failed", () => failedText(view)),
    Match.exhaustive,
  );

const finish = (
  runId: string,
  deps: LaunchDeps,
): Effect.Effect<LaunchResult, never, DurableHarness | CommitService> =>
  Effect.gen(function* () {
    const harness = yield* DurableHarness;
    // The read crosses the bridge like every other one; a refusal stays a defect, as the
    // promise accessor's rejection did.
    const runDoc = yield* harness.snapshot(RunDoc, runId).pipe(Effect.orDie);
    if (runDoc?.taskId === undefined || runDoc.taskId === null) {
      throw new Error(`Run ${runId} did not record its task.`);
    }
    const taskId = runDoc.taskId;
    const outcome = yield* Effect.promise(() =>
      waitForRun(
        { runtime: deps.runtime, timers: deps.runtime.timers },
        {
          runId,
          taskId,
          waitMs: deps.waitMs,
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        },
      ),
    );
    if (outcome !== "settled") deps.runtime.log.write("info", `wait.${outcome}`, { runId });
    if (outcome === "aborted") {
      yield* Effect.orDie(harness.abortTask(toTaskId(taskId)));
      yield* Effect.orDie(harness.waitForTask(toTaskId(taskId)));
    }
    const view = yield* viewRun(runId, deps.runtime);
    // The caller keeps a run id for an unfinished run, so its settlement must reach it.
    if (!isTerminalStatus(view.status)) {
      yield* recordNoticePending(deps.runtime, runId);
    }
    return { view, text: textFor(view) };
  });

/** One child's budget: child level, request level, definition, then the config default. */
/** Wait enters the frozen wait unchanged; detached returns the opening view at claim. */
const afterClaim = (
  execution: Execution | undefined,
  runId: string,
  deps: LaunchDeps,
): Effect.Effect<LaunchResult, never, DurableHarness | CommitService> =>
  Effect.gen(function* () {
    if (execution !== "detached") return yield* finish(runId, deps);
    const view = yield* viewRun(runId, deps.runtime);
    return { view, text: textFor(view) };
  });

/** A group is never a task in one store; the Slice 5 coordinator owns it. */
const groupRefused = (): Effect.Effect<LaunchResult> =>
  Effect.die(new Error("a group needs the coordinator"));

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

/** Launches one agent, waits under the soft deadline and returns its view. */
export const launch = Effect.fn("launch")(function* (
  request: LaunchRequest,
  deps: LaunchDeps,
): Effect.fn.Return<LaunchResult, never, DurableHarness | CommitService> {
  return yield* Match.value(request).pipe(
    Match.discriminators("kind")({
      single: (r) => launchSingle(r, deps, { lane: "default", mode: "single" }),
      fanout: () => groupRefused(),
      review: () => groupRefused(),
      workflow: (r) =>
        launchSingle({ kind: "single", agent: r.agent, task: r.script }, deps, {
          lane: r.lane ?? "workflow",
          mode: "workflow",
        }),
    }),
    Match.exhaustive,
  );
});

export interface SingleClaimRequest {
  readonly runTask: Task<RunInput, RunState, RunResult, Record<never, never>>;
  /** The run input without the fields the claim decides: run id, gate run, attempt, submission key. */
  readonly input: Omit<RunInput, "runId" | "gateRunId" | "attempt" | "submissionKey">;
  readonly requestedAgent: string;
  /** The conversation that owns the created task: the root, or the workflow run's owner. */
  readonly conversationId: ConversationId;
  readonly ownership: TaskOptions["ownership"];
  readonly mode: RunMode;
  /** The launch kind the run document records; absent: `wait`. */
  readonly execution?: Execution;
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

/**
 * The one single-run write set: `launch()` and the script's `launch` tool both
 * call it, so neither duplicates the claim, the task, the document or the index.
 */
export const claimSingle = (
  committer: Committer,
  request: SingleClaimRequest,
): Effect.Effect<SingleClaim, HarnessClosed | HarnessFailure, CommitService> =>
  Effect.gen(function* () {
    const commit = yield* CommitService;
    // The claim carries the caller's abort signal, so it is cancelled with the effect that asked.
    const signal = yield* Effect.abortSignal;
    const context = operationContext(signal);
    return yield* commit.commit(
      committer,
      context,
      Effect.fnUntraced(function* (tx) {
        const seed = {
          definition: request.input.definition.name,
          lane: request.input.lane,
          mode: request.mode,
          ...(request.execution === undefined ? {} : { execution: request.execution }),
          ...(request.parent === undefined ? {} : { parentRunId: request.parent.runId }),
        };
        const claimed = yield* claimLaunch(tx, {
          requestId: request.input.requestId,
          definition: request.input.definition.name,
          lane: request.input.lane,
          seed,
        });
        if (claimed.reuseTaskId !== undefined) {
          return {
            runId: claimed.runId,
            attempt: claimed.attempt,
            taskId: claimed.reuseTaskId,
          };
        }

        const gateRunId = request.parent?.runId ?? claimed.runId;
        const input: RunInput = {
          ...request.input,
          runId: claimed.runId,
          gateRunId,
          attempt: claimed.attempt,
          submissionKey: `${claimed.runId}:task`,
        };
        const taskId = yield* tx.createTask(request.runTask, input, {
          ownership: request.ownership,
          conversationId: request.conversationId,
        });
        const doc = yield* tx.doc(RunDoc, claimed.runId, seed);
        doc.requestedAgent = request.requestedAgent;
        doc.task = input.task;
        doc.requestId = input.requestId;
        doc.attempt = claimed.attempt;
        doc.taskId = taskId;
        doc.gateRunId = gateRunId;
        doc.maxTurns = input.maxTurns;
        if (request.parent !== undefined) {
          doc.parentRunId = request.parent.runId;
          const parentDoc = yield* tx.doc(RunDoc, request.parent.runId, {
            definition: request.parent.definition,
            lane: request.parent.lane,
            mode: request.parent.mode,
          });
          if (!parentDoc.childRunIds.includes(claimed.runId)) {
            parentDoc.childRunIds.push(claimed.runId);
          }
        }
        if (request.index) {
          const index = yield* tx.doc(RunIndexDoc);
          if (!index.runIds.includes(claimed.runId)) index.runIds.push(claimed.runId);
        }
        return { runId: claimed.runId, attempt: claimed.attempt, taskId };
      }),
    );
  }).pipe(Effect.scoped);

const launchSingle = (
  request: SingleRequest,
  deps: LaunchDeps,
  options: { readonly lane: string; readonly mode: RunMode },
): Effect.Effect<LaunchResult, never, DurableHarness | CommitService> =>
  Effect.gen(function* () {
    // Strip unknown fields and name the owner-only ones before planning or hashing the request.
    const resolved: SingleRequest =
      request.definition === undefined
        ? request
        : { ...request, definition: decodeInlineDefinition(request.definition) };
    const plan = yield* planFor(resolved, deps);
    if (options.mode === "workflow") {
      assertWorkflowEnabled(request.agent, plan.definition);
      assertScriptSize(request.task);
    } else {
      assertWorkflowOnly(request.agent, plan.definition);
    }
    yield* validateToolkit(plan.definition, deps);
    const identity = requestId(deps.runtime.sessionId, requestForIdentity(resolved));
    const lane = options.lane;
    const maxTurns = resolveMaxTurns({
      ...(resolved.maxTurns === undefined ? {} : { request: resolved.maxTurns }),
      ...(plan.definition.maxTurns === undefined ? {} : { definition: plan.definition.maxTurns }),
      configDefault: deps.runtime.config.maxTurns,
      ceiling: deps.runtime.config.maxTurnsCeiling,
    });

    const claim = yield* Effect.orDie(
      claimSingle(
        // A delegating closure, never the borrowed member: `Harness.commit` reads `this`.
        (change, context, commitOptions) =>
          deps.runtime.harness.commit(change, deps.context ?? context, commitOptions),
        {
          runTask: deps.runtime.tasks.run,
          input: {
            requestId: identity,
            definition: plan.definition,
            task: request.task,
            host: deps.host,
            lane,
            maxTurns,
          },
          requestedAgent: request.agent,
          conversationId: deps.runtime.root.id,
          ownership: { kind: "conversation" },
          mode: options.mode,
          ...(request.execution === undefined ? {} : { execution: request.execution }),
          index: true,
        },
      ),
    );

    return yield* afterClaim(request.execution, claim.runId, deps);
  });
