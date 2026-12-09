import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { arr, lit, num, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { Array as EffectArray, Effect, Option, Predicate, Ref, Result, Schema } from "effect";
import type { SessionRuntime } from "../runtime/session.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { CommitService } from "../runtime/commit.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import {
  detachedPart,
  failurePart,
  laneLine,
  omittedLine,
  runStatusLine,
  turnsPart,
} from "../presentation/wording.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";
import {
  assertInlineDefinition,
  type DefinitionCatalogue,
  type InlineDefinition,
} from "../domain/definitions.ts";
import {
  launch,
  LaunchRequestSchema,
  type HostDefaults,
  type LaunchResult,
  type SingleRequest,
} from "../domain/orchestration/launch.ts";
import {
  gateNamesFor,
  LaneView,
  RunView,
  viewRun,
  viewSession,
  type RunStatus,
  type SessionView,
} from "../domain/view.ts";
import { resolverFor, RunDoc } from "../domain/run-records.ts";
import { gateRecords } from "../domain/orchestration/gates.ts";
import { requestRecords } from "../domain/orchestration/requests.ts";
import { ReviewDoc } from "../domain/orchestration/review.ts";
import { control, decodeControl, type ControlResult } from "../domain/orchestration/control.ts";

export interface ToolDeps {
  /** The current handle: one read per call, so a reload's fresh runtime replaces the previous one. */
  readonly session: Ref.Ref<HandleAccessor | undefined>;
  readonly catalogue: DefinitionCatalogue;
  readonly host: HostDefaults;
  readonly launchWaitMs: () => number;
  /** The session sink; a no-op sink before the runtime exists. */
  readonly log: () => LogSink;
  /** After a successful launch; the inspector auto-activates here. */
  readonly onRunCreated?: (ctx: ExtensionContext) => void | Promise<void>;
}

/**
 * The same fields as `InlineDefinition`: no `extensions`, no `approval`. The
 * objects are open so unknown fields reach the launch path, which strips them;
 * `assertInlineDefinition` names the owner-only fields before that.
 */
const definitionSchema = obj(
  {
    name: str(),
    role: str(),
    prompt: obj({ shared: opt(str()), role: str() }, { open: true }),
    model: opt(obj({ provider: str(), modelId: str() }, { open: true })),
    thinkingLevel: opt(oneOf(MODEL_THINKING_LEVELS)),
    tools: arr(str()),
    cwd: opt(str()),
  },
  { open: true },
);

type Assert<T extends true> = T;
type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never]
  ? true
  : false;
type DeepMutable<T> = T extends readonly (infer U)[]
  ? DeepMutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
    : T;
/** Drop the `| undefined` that `exactOptionalPropertyTypes` adds to optional properties. */
type StripUndefined<T> = T extends readonly (infer U)[]
  ? StripUndefined<U>[]
  : T extends object
    ? { [K in keyof T]: StripUndefined<Exclude<T[K], undefined>> }
    : Exclude<T, undefined>;
type SameShape<A, B> = [DeepMutable<StripUndefined<A>>] extends [DeepMutable<StripUndefined<B>>]
  ? [DeepMutable<StripUndefined<B>>] extends [DeepMutable<StripUndefined<A>>]
    ? true
    : false
  : false;
type WireDefinition = Static<typeof definitionSchema>;

/** Compile-time check: the wire schema and the inline definition still agree. */
export type _DefinitionSchemaMatchesInline = Assert<
  [
    SameKeys<WireDefinition, InlineDefinition>,
    SameKeys<WireDefinition["prompt"], InlineDefinition["prompt"]>,
    SameKeys<NonNullable<WireDefinition["model"]>, NonNullable<InlineDefinition["model"]>>,
    SameShape<WireDefinition, InlineDefinition>,
  ] extends [true, true, true, true]
    ? true
    : false
>;

const executionSchema = opt(
  oneOf(["wait", "detached"], {
    description:
      "Absent or wait: wait for the run. detached: return the run id at once and do other " +
      "work; one status notice arrives when the run settles and starts the next turn.",
  }),
);

const budgetSchema = opt(
  num({
    description:
      "The turn budget for this call or child. One round is one tool round: a read, a bash " +
      "call or an edit each uses one. Absent: the definition's value, else the configured " +
      "default of 120. A child's value wins over the request's, which wins over the " +
      "definition's; every value is clamped to the configured ceiling (400 by default) and " +
      "never goes below one round.",
  }),
);

// The launch description states the four-level precedence and "absent means the definition's
// value"; on resume the absent case means "unchanged" and no precedence applies, so the resume
// field carries its own text.
const resumeBudgetSchema = opt(
  num({
    description:
      "A larger turn budget for the resumed attempt. One round is one tool round: a read, a " +
      "bash call or an edit each uses one. It must exceed the budget the run recorded, and a " +
      "value never goes below one round and is clamped to the configured ceiling (400 by " +
      "default). Absent: resume with the recorded budget.",
  }),
);

const singleRequestSchema = obj({
  kind: lit("single"),
  agent: str({ description: 'Registered agent or preset name, for example "scout".' }),
  task: str({ description: "The task the delegated agent must do." }),
  definition: opt(definitionSchema),
  maxTurns: budgetSchema,
  execution: executionSchema,
});

const fanoutRequestSchema = obj({
  kind: lit("fanout"),
  lane: str({ description: "The lane this fanout runs in." }),
  agents: arr(obj({ agent: str(), task: str(), maxTurns: budgetSchema }), {
    description: "One entry per child run, in order.",
  }),
  maxTurns: budgetSchema,
  policy: opt(
    oneOf(["allSettled", "failFast"], {
      description:
        "Absent: allSettled. failFast aborts the other children after the first failing child.",
    }),
  ),
  execution: executionSchema,
});

const reviewRequestSchema = obj({
  kind: lit("review"),
  task: str({ description: "What the reviewers review." }),
  reviewers: arr(obj({ agent: str(), maxTurns: budgetSchema }), {
    description: "One reviewer per entry, in order.",
  }),
  maxTurns: budgetSchema,
  lane: opt(str({ description: "The lane; default review." })),
  execution: executionSchema,
});

const workflowRequestSchema = obj({
  kind: lit("workflow"),
  agent: str({ description: 'Registered agent with codemode: "runs".' }),
  script: str({ description: "JavaScript for durable's codemode tool." }),
  lane: opt(str({ description: "The lane; default workflow." })),
});

const launchParameters = obj({
  request: union([
    singleRequestSchema,
    fanoutRequestSchema,
    reviewRequestSchema,
    workflowRequestSchema,
  ]),
});

const statusParameters = obj({
  run: opt(str({ description: "A run id, as a launch returned it." })),
  lane: opt(str({ description: "Only runs in this lane." })),
});

const runParameter = str({ description: "The run id." });
const gateParameter = str({ description: "The gate name for approve or deny." });
const noteParameter = opt(str({ description: "An optional note for a gate decision." }));
const requestParameter = str({ description: "The request id, as the alert printed it." });

const controlParameters = union([
  obj({
    action: lit("steer", { description: "The control verb to run." }),
    run: runParameter,
    message: str({ description: "The steer message." }),
  }),
  obj({ action: lit("stop", { description: "The control verb to run." }), run: runParameter }),
  obj({
    action: lit("resume", { description: "The control verb to run." }),
    run: runParameter,
    maxTurns: resumeBudgetSchema,
  }),
  obj({
    action: lit("approve", { description: "The control verb to run." }),
    run: runParameter,
    gate: gateParameter,
    note: noteParameter,
  }),
  obj({
    action: lit("deny", { description: "The control verb to run." }),
    run: runParameter,
    gate: gateParameter,
    note: noteParameter,
  }),
  obj({
    action: lit("answer", { description: "The control verb to run." }),
    run: runParameter,
    request: requestParameter,
    answer: str({ description: "The user's answer, as a label or free text." }),
  }),
  obj({
    action: lit("decline", { description: "The control verb to run." }),
    run: runParameter,
    request: requestParameter,
  }),
]);

const lineComponent = (text: string) => ({
  render: () => [text],
  invalidate: () => {},
});

/** The model's tool arguments, decoded at the boundary instead of cast. */
const LaunchParams = Schema.Struct({ request: LaunchRequestSchema });
const StatusParams = Schema.Struct({
  run: Schema.optional(Schema.String),
  lane: Schema.optional(Schema.String),
});

/** What a tool records for its renderer; a stored value from another build reads as absent. */
const LaunchDetails = Schema.Struct({ run: RunView });
const StatusDetails = Schema.Struct({ runs: Schema.Array(RunView), lanes: Schema.Array(LaneView) });

const detailsOf = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown): A | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(schema)(value));

/** A result's own line: a refusal or a decline carries it in content, never in details. */
const resultText = (result: {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
}): string | undefined => {
  const part = result.content?.[0];
  return part?.type === "text" ? part.text : undefined;
};

const collapsedRow = (view: RunView | undefined, expanded: boolean): string => {
  if (view === undefined) return "Delegate launch: no run";
  const answer = view.answer === null ? "" : `: ${view.answer}`;
  if (!expanded) return `Delegate ${view.definition} ${view.mode} ${view.status}${answer}`;
  const lines = [
    `run ${view.runId}`,
    `definition ${view.definition} · ${view.mode} · lane ${view.lane} · ${view.status}`,
    ...(view.missing.length > 0 ? [`missing ${EffectArray.join(view.missing, ", ")}`] : []),
    ...(view.diagnostic === null ? [] : [`diagnostic ${view.diagnostic}`]),
    ...(view.answer === null ? [] : [view.answer]),
    ...EffectArray.map(
      view.children,
      (child) =>
        `child ${child.child} ${child.runId} ${child.agent} ${child.status}` +
        (child.answer === null ? "" : `: ${child.answer}`),
    ),
  ];
  return EffectArray.join(lines, "\n");
};

/** Attention first: a run that waits for a person outranks one that finished. */
export const statusRank = (status: RunStatus): number =>
  ({
    waiting: 0,
    failed: 1,
    running: 2,
    queued: 3,
    answered: 4,
    stopped: 5,
    denied: 6,
  })[status];

export const renderStatusText = (view: SessionView, lane?: string): string => {
  const runs =
    lane === undefined ? view.runs : EffectArray.filter(view.runs, (run) => run.lane === lane);
  const ordered = [...runs].sort(
    (left, right) => statusRank(left.status) - statusRank(right.status),
  );
  const lanes =
    lane === undefined
      ? view.lanes
      : EffectArray.filter(view.lanes, (entry) => entry.name === lane);
  const runIds = new Set(EffectArray.map(runs, (run) => run.runId));
  const reviews = EffectArray.filter(view.reviews, (review) => runIds.has(review.runId));
  const lines: string[] = [];
  for (const run of ordered) {
    const group = run.mode === "fanout" || run.mode === "review";
    lines.push(
      `${run.runId} ${runStatusLine(run)}` +
        (run.gates.length > 0 ? ` waiting on gate ${EffectArray.join(run.gates, ", ")}` : "") +
        (run.requests.length > 0
          ? ` waiting on request ${EffectArray.join(run.requests, ", ")}`
          : "") +
        (run.failure === null
          ? run.diagnostic === null
            ? ""
            : ` (${run.diagnostic})`
          : failurePart(run.failure)) +
        detachedPart(run.execution) +
        // A group's children carry their own budget; a single run has no child line.
        (group ? "" : turnsPart(run.maxTurns)) +
        (run.children.length > 1 ? ` · ${run.children.length} children` : "") +
        (!group && run.answer !== null ? `: ${run.answer}` : ""),
    );
    if (run.missing.length > 0) lines.push(`  missing: ${EffectArray.join(run.missing, ", ")}`);
    const showChildren = run.children.length > 1 || group;
    if (showChildren) {
      for (const child of run.children) {
        lines.push(
          `  child ${child.child} ${child.runId} ${child.agent} ${child.status}${failurePart(child.failure)}` +
            `${turnsPart(child.maxTurns)}` +
            (child.answer === null ? "" : `: ${child.answer}`),
        );
      }
    }
  }
  lines.push(...EffectArray.map(lanes, laneLine));
  for (const review of reviews) {
    lines.push(`review ${review.runId} ${review.aggregate}`);
    for (const row of review.reviewers) {
      lines.push(
        `  reviewer ${row.child} ${row.runId} ${row.disposition}` +
          (row.note === null ? "" : `: ${row.note}`) +
          (row.diagnostic === null ? "" : ` (${row.diagnostic})`),
      );
    }
  }
  if ((view.omitted ?? 0) > 0) lines.push(omittedLine(view.omitted ?? 0));
  return lines.length === 0 ? "No delegation runs in this session." : EffectArray.join(lines, "\n");
};

export const hostFrom = (ctx: ExtensionContext, fallback: HostDefaults): HostDefaults => {
  if (ctx.model === undefined) return fallback;
  return {
    model: { provider: ctx.model.provider, modelId: ctx.model.id },
    thinkingLevel: ctx.thinkingLevel ?? fallback.thinkingLevel,
  };
};

/** One read per call; the same failure the tools always returned when no session exists. */
const currentRuntime = (deps: ToolDeps): SessionRuntime => {
  const handle = Ref.getUnsafe(deps.session);
  if (handle === undefined) {
    throw new Error("The delegation runtime is not ready; start a session first.");
  }
  return handle.runtime;
};

/** The status tool's one crossing: read through the harness service, not the promise accessor. */
const readThrough = <A>(
  runtime: SessionRuntime,
  effect: Effect.Effect<A, never, DurableHarness>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
    ),
  );

/** The launch tool's one crossing: a launch commits, so it needs both graph services. */
const launchThrough = (
  runtime: SessionRuntime,
  effect: Effect.Effect<LaunchResult, never, DurableHarness | CommitService>,
): Promise<LaunchResult> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
      Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
    ),
  );

/** The control tool's one crossing: every control verb reads and commits through both tags. */
const controlThrough = (
  runtime: SessionRuntime,
  effect: Effect.Effect<ControlResult, never, DurableHarness | CommitService>,
): Promise<ControlResult> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
      Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
    ),
  );

export const registerDelegateTools = (pi: ExtensionAPI, deps: ToolDeps): void => {
  pi.registerTool({
    name: "delegate_launch",
    label: "Delegate launch",
    description:
      "Delegate work to a named agent. Returns the answer, or a run id when the run is still " +
      "working or waits for a gate. Read the pi-delegates skill before the first launch: it " +
      "states how to size the turn budget, the failure remedies and the detached rules.",
    promptGuidelines: [
      "Size the turn budget before you launch: one round is one tool call, the default is 120 " +
        "rounds, and the ceiling defaults to 400.",
      "Split a task that needs more rounds than its budget, or raise `maxTurns` on the request.",
      "Read the pi-delegates skill before your first launch: it states the sizing rule, the " +
        "failure remedies and the detached rules.",
      "A `[delegates.settled]` notice starts a turn: continue your plan with " +
        "delegate_status, then end the turn when nothing is scheduled.",
      "Never run `sleep` or poll `delegate_status` for a delegated run: the settle notice is " +
        "the signal that the run is done.",
      "A run that fails `turn_limit` keeps its child conversation: resume it with a larger " +
        "`maxTurns` instead of relaunching.",
    ],
    parameters: launchParameters,
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      try {
        // Owner-only fields are checked before decode: the schema strips what it does not know.
        const rawRequest = Predicate.isObject(rawParams) ? rawParams.request : undefined;
        if (Predicate.isObject(rawRequest) && rawRequest.kind === "single") {
          assertInlineDefinition(rawRequest.definition);
        }
        const { request } = Result.getOrThrow(Schema.decodeUnknownResult(LaunchParams)(rawParams));
        const runtime = currentRuntime(deps);
        const result = await launchThrough(
          runtime,
          launch(request, {
            runtime,
            catalogue: deps.catalogue,
            host: hostFrom(ctx, deps.host),
            waitMs: deps.launchWaitMs(),
            ...(signal === undefined ? {} : { signal }),
          }),
        );
        if (deps.onRunCreated !== undefined) {
          try {
            await deps.onRunCreated(ctx);
          } catch {
            // The run is committed; the inspector is a view and must not fail the launch.
          }
        }
        return {
          content: [{ type: "text", text: result.text }],
          details: { run: result.view },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log().write("error", "tool.not_ready", {
          tool: "delegate_launch",
          ...errorFields(error),
        });
        return {
          content: [{ type: "text", text: message }],
          details: { error: message },
        };
      }
    },
    renderResult(result, options) {
      const details = detailsOf(LaunchDetails, result.details);
      return lineComponent(collapsedRow(details?.run, options.expanded));
    },
  });

  pi.registerTool({
    name: "delegate_control",
    label: "Delegate control",
    description:
      "Steer, stop, resume, approve or deny a delegation run, or answer or decline its request. " +
      "A resume of a failed or stopped run may pass a larger `maxTurns` to give it more rounds " +
      "on the same child conversation. A run that fails `turn_limit` keeps its child " +
      "conversation: resume it with a larger `maxTurns` instead of relaunching.",
    parameters: controlParameters,
    async execute(_toolCallId, rawParams, signal, _onUpdate, _ctx) {
      let action = "unknown";
      try {
        const params = decodeControl(rawParams);
        action = params.action;
        const runtime = currentRuntime(deps);
        const result = await controlThrough(
          runtime,
          control(params, {
            runtime,
            wait: { policy: "settle", waitMs: deps.launchWaitMs() },
            ...(signal === undefined ? {} : { signal }),
          }),
        );
        if (result.view === undefined && params.action !== "decline") {
          throw new Error("the settle policy returned no view");
        }
        return {
          content: [
            {
              type: "text",
              text:
                result.text ??
                (result.view === undefined
                  ? `${params.action} ${params.run}: done`
                  : `${params.action} ${params.run}: ${result.view.status}`),
            },
          ],
          details: {
            ...(result.view === undefined ? {} : { run: result.view }),
            ...(result.gate === undefined ? {} : { gate: result.gate }),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log().write("error", "tool.not_ready", {
          tool: "delegate_control",
          action,
          ...errorFields(error),
        });
        return { content: [{ type: "text", text: message }], details: { error: message } };
      }
    },
    renderResult(result, options) {
      const details = detailsOf(LaunchDetails, result.details);
      // A decline and every refusal return text without a view, so the row reads that line.
      return lineComponent(
        details === undefined
          ? (resultText(result) ?? "Delegate control: no run")
          : collapsedRow(details.run, options.expanded),
      );
    },
  });

  pi.registerTool({
    name: "delegate_status",
    label: "Delegate status",
    description:
      "Show delegation runs, pending gates and pending requests. With `run`: one run's " +
      "status, what it waits on, its children and its review rows, and no lane line. " +
      "Without `run`: the newest 50 runs, the count of older runs, and the lanes last.",
    parameters: statusParameters,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, _ctx) {
      try {
        const params = Result.getOrThrow(Schema.decodeUnknownResult(StatusParams)(rawParams));
        if (params.run !== undefined) {
          const runtime = currentRuntime(deps);
          const doc = await runtime.snapshot(RunDoc, params.run);
          if (doc === undefined) {
            return {
              content: [{ type: "text", text: `Run ${params.run} not found.` }],
              details: { runs: [], lanes: [], gates: [], reviews: [] },
            };
          }
          const gateRunId = doc.gateRunId === "" ? params.run : doc.gateRunId;
          const gateList = await readThrough(runtime, gateRecords(gateRunId));
          const run = await readThrough(
            runtime,
            viewRun(params.run, runtime, {
              gateNamesByRun: gateNamesFor(
                EffectArray.filter(gateList, (gate) => gate.status === "pending"),
              ),
              resolver: resolverFor({
                registry: runtime.registry.snapshot(),
                skills: runtime.skills,
                presence: runtime.mcpPresence,
              }),
            }),
          );
          const review = await runtime.snapshot(ReviewDoc, params.run);
          const view: SessionView = {
            runs: [run],
            lanes: [],
            gates: gateList,
            requests: await readThrough(runtime, requestRecords(gateRunId)),
            reviews: review === undefined ? [] : [review],
          };
          return {
            content: [{ type: "text", text: renderStatusText(view) }],
            details: view,
          };
        }
        const current = currentRuntime(deps);
        const session = await readThrough(current, viewSession(current));
        const runs =
          params.lane === undefined
            ? session.runs
            : EffectArray.filter(session.runs, (run) => run.lane === params.lane);
        const lanes =
          params.lane === undefined
            ? session.lanes
            : EffectArray.filter(session.lanes, (entry) => entry.name === params.lane);
        const runIds = new Set(EffectArray.map(runs, (run) => run.runId));
        const view: SessionView = {
          runs,
          lanes,
          gates: EffectArray.filter(session.gates, (gate) => runIds.has(gate.runId)),
          requests: EffectArray.filter(session.requests, (record) => runIds.has(record.runId)),
          reviews: EffectArray.filter(session.reviews, (review) => runIds.has(review.runId)),
          ...(session.omitted === undefined ? {} : { omitted: session.omitted }),
        };
        return {
          content: [{ type: "text", text: renderStatusText(view) }],
          details: view,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.log().write("error", "tool.not_ready", {
          tool: "delegate_status",
          ...errorFields(error),
        });
        return {
          content: [{ type: "text", text: message }],
          details: { error: message },
        };
      }
    },
    renderResult(result, options) {
      const details = detailsOf(StatusDetails, result.details);
      if (details === undefined) {
        return lineComponent("Delegate status: no data");
      }
      if (!options.expanded) {
        return lineComponent(
          `Delegate status: ${details.runs.length} runs · ${details.lanes.length} lanes`,
        );
      }
      return lineComponent(
        EffectArray.join(
          [
            ...EffectArray.map(details.runs, (run) => collapsedRow(run, true)),
            ...EffectArray.map(details.lanes, laneLine),
          ],
          "\n",
        ),
      );
    },
  });
};

export type { SingleRequest };
