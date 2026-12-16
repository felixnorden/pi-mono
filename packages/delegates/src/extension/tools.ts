import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { arr, lit, num, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { Array as Arr, Effect, Option, Predicate, Result, Schema, String as Str } from "effect";
import type { SupervisorHandle } from "../runtime/supervisor.ts";
import { CONTROL_VERB, RunRouter, type ClaimOptions, type ControlVerb } from "../runtime/router.ts";
import { ControlPlane } from "../control/plane.ts";
import { waitForPlane } from "../runtime/plane-wait.ts";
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
  textFor,
  decodeLaunchRequest,
  type FanoutRequest,
  type HostDefaults,
  type LaunchResult,
  type ReviewRequest,
  type SingleRequest,
} from "../domain/orchestration/launch.ts";
import { GroupCoordinator, type GroupOpenInput } from "../domain/orchestration/group.ts";
import { REVIEW_INSTRUCTION } from "../domain/orchestration/review.ts";
import {
  LaneView,
  reviewOfMembers,
  sessionViewOf,
  type ReviewRecord,
  RunView,
  type RunStatus,
  type SessionView,
} from "../domain/view.ts";
import { decodeControl, type ControlRequest } from "../domain/orchestration/control.ts";

export interface ToolDeps {
  /** The current supervisor: one read per call, so a reload's fresh graph replaces it. */
  readonly supervisor: () => SupervisorHandle | undefined;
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
 * objects are open so unknown fields reach the strict launch decode, which
 * refuses them by name; `assertInlineDefinition` names the owner-only fields first.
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

// A model that wants the listing may send `run: null` or an empty string instead of
// omitting the key. Both mean "no run", never the id "null".
const OptionalName = Schema.String.pipe(Schema.NullOr, Schema.optional);
const StatusParams = Schema.Struct({
  run: OptionalName,
  lane: OptionalName,
});

/** The run or lane a status call names: an absent, null or empty value names none. */
const named = (value: string | null | undefined): string | undefined =>
  value === null || value === undefined || value === "" ? undefined : value;

/** Call rows can render while the model is still streaming partial arguments. */
const CALL_TEXT_CHARS = 80;

const callRecord = (value: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(value) && !Arr.isArray(value) ? value : undefined;

const callString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = Str.trim(value);
  return text === "" ? undefined : text;
};

const callPreview = (text: string, expanded: boolean): string => {
  const flat = Str.trim(Str.replace(text, /\s+/g, " "));
  return expanded || flat.length <= CALL_TEXT_CHARS
    ? flat
    : `${Str.slice(flat, 0, CALL_TEXT_CHARS - 3)}...`;
};

const callTurns = (request: Record<string, unknown>): string =>
  typeof request.maxTurns === "number" && Number.isFinite(request.maxTurns)
    ? turnsPart(request.maxTurns)
    : "";

const callExecution = (request: Record<string, unknown>): string =>
  request.execution === "detached" ? " · detached" : "";

const memberCall = (value: unknown, expanded: boolean): Result.Result<string, void> => {
  const member = callRecord(value);
  if (member === undefined) return Result.failVoid;
  const agent = callString(member.agent);
  const task = callString(member.task);
  if (agent === undefined && task === undefined) return Result.failVoid;
  return Result.succeed(
    (agent === undefined
      ? callPreview(task ?? "", expanded)
      : task === undefined
        ? agent
        : `${agent}: ${callPreview(task, expanded)}`) + callTurns(member),
  );
};

const reviewerCall = (value: unknown): Result.Result<string, void> => {
  const member = callRecord(value);
  if (member === undefined) return Result.failVoid;
  const agent = callString(member.agent);
  return agent === undefined ? Result.failVoid : Result.succeed(agent + callTurns(member));
};

/** The readable plan a launch call row carries before its result exists. */
const launchCallLine = (args: unknown, theme: Theme, expanded: boolean): string => {
  const title = theme.style("delegate_launch", { fg: "toolTitle", bold: true });
  const request = callRecord(callRecord(args)?.request);
  if (request === undefined) return title;
  const kind = callString(request.kind);
  switch (kind) {
    case "single": {
      const agent = callString(request.agent);
      const task = callString(request.task);
      let text = `${title} single`;
      if (agent !== undefined) text += ` ${agent}`;
      if (task !== undefined) text += `: ${callPreview(task, expanded)}`;
      return text + callTurns(request) + callExecution(request);
    }
    case "fanout": {
      const lane = callString(request.lane);
      const agents = Arr.isArray(request.agents) ? request.agents : [];
      const members = Arr.filterMap(agents, (entry) => memberCall(entry, expanded));
      let text = `${title} fanout`;
      if (lane !== undefined) text += ` ${lane}`;
      if (agents.length > 0) {
        text += ` · ${agents.length} ${agents.length === 1 ? "agent" : "agents"}`;
      }
      if (members.length > 0) text += ` · ${Arr.join(members, "; ")}`;
      if (request.policy === "failFast") text += " · failFast";
      return text + callTurns(request) + callExecution(request);
    }
    case "review": {
      const lane = callString(request.lane);
      const task = callString(request.task);
      const reviewers = Arr.isArray(request.reviewers) ? request.reviewers : [];
      const names = Arr.filterMap(reviewers, reviewerCall);
      let text = `${title} review`;
      if (lane !== undefined) text += ` · lane ${lane}`;
      if (reviewers.length > 0) {
        text += ` · ${reviewers.length} ${reviewers.length === 1 ? "reviewer" : "reviewers"}`;
      }
      if (names.length > 0) text += ` (${Arr.join(names, ", ")})`;
      if (task !== undefined) text += `: ${callPreview(task, expanded)}`;
      return text + callTurns(request) + callExecution(request);
    }
    case "workflow": {
      const agent = callString(request.agent);
      const script = callString(request.script);
      const lane = callString(request.lane);
      let text = `${title} workflow`;
      if (agent !== undefined) text += ` ${agent}`;
      if (script !== undefined) text += `: ${callPreview(script, expanded)}`;
      if (lane !== undefined) text += ` · lane ${lane}`;
      return text;
    }
    default:
      return kind === undefined ? title : `${title} ${kind}`;
  }
};

/** The control action and its target, before the result arrives. */
const controlCallLine = (args: unknown, theme: Theme, expanded: boolean): string => {
  const title = theme.style("delegate_control", { fg: "toolTitle", bold: true });
  const params = callRecord(args);
  if (params === undefined) return title;
  const action = callString(params.action);
  const run = callString(params.run);
  let text = title;
  if (action !== undefined) text += ` ${action}`;
  if (run !== undefined) text += ` ${run}`;
  switch (action) {
    case "steer": {
      const message = callString(params.message);
      if (message !== undefined) text += `: ${callPreview(message, expanded)}`;
      break;
    }
    case "approve":
    case "deny": {
      const gate = callString(params.gate);
      if (gate !== undefined) text += ` gate ${gate}`;
      const note = callString(params.note);
      if (note !== undefined) text += `: ${callPreview(note, expanded)}`;
      break;
    }
    case "answer": {
      const request = callString(params.request);
      if (request !== undefined) text += ` request ${request}`;
      const answer = callString(params.answer);
      if (answer !== undefined) text += `: ${callPreview(answer, expanded)}`;
      break;
    }
    case "decline": {
      const request = callString(params.request);
      if (request !== undefined) text += ` request ${request}`;
      break;
    }
    case "resume":
      text += callTurns(params);
      break;
    default:
      break;
  }
  return text;
};

/** The status target, before the view arrives. */
const statusCallLine = (args: unknown, theme: Theme): string => {
  const title = theme.style("delegate_status", { fg: "toolTitle", bold: true });
  const params = callRecord(args);
  if (params === undefined) return title;
  const run = callString(params.run);
  if (run !== undefined) return `${title} ${run}`;
  const lane = callString(params.lane);
  return lane === undefined ? title : `${title} lane ${lane}`;
};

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
    ...(view.missing.length > 0 ? [`missing ${Arr.join(view.missing, ", ")}`] : []),
    ...(view.diagnostic === null ? [] : [`diagnostic ${view.diagnostic}`]),
    ...(view.answer === null ? [] : [view.answer]),
    ...Arr.map(
      view.children,
      (child) =>
        `child ${child.child} ${child.runId} ${child.agent} ${child.status}` +
        (child.answer === null ? "" : `: ${child.answer}`),
    ),
  ];
  return Arr.join(lines, "\n");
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
  const runs = lane === undefined ? view.runs : Arr.filter(view.runs, (run) => run.lane === lane);
  const ordered = [...runs].sort(
    (left, right) => statusRank(left.status) - statusRank(right.status),
  );
  const lanes =
    lane === undefined ? view.lanes : Arr.filter(view.lanes, (entry) => entry.name === lane);
  const runIds = new Set(Arr.map(runs, (run) => run.runId));
  const reviews = Arr.filter(view.reviews, (review) => runIds.has(review.runId));
  const lines: string[] = [];
  for (const run of ordered) {
    const group = run.mode === "fanout" || run.mode === "review";
    lines.push(
      `${run.runId} ${runStatusLine(run)}` +
        (run.gates.length > 0 ? ` waiting on gate ${Arr.join(run.gates, ", ")}` : "") +
        (run.requests.length > 0 ? ` waiting on request ${Arr.join(run.requests, ", ")}` : "") +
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
    if (run.missing.length > 0) lines.push(`  missing: ${Arr.join(run.missing, ", ")}`);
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
  lines.push(...Arr.map(lanes, laneLine));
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
  return lines.length === 0 ? "No delegation runs in this session." : Arr.join(lines, "\n");
};

export const hostFrom = (ctx: ExtensionContext, fallback: HostDefaults): HostDefaults => {
  if (ctx.model === undefined) return fallback;
  return {
    model: { provider: ctx.model.provider, modelId: ctx.model.id },
    thinkingLevel: ctx.thinkingLevel ?? fallback.thinkingLevel,
  };
};

/** The surface's action as the router's one verb union; an unsupported verb is a value. */
const verbFor = (params: ControlRequest): Result.Result<ControlVerb, string> => {
  switch (params.action) {
    case "steer":
      return Result.succeed(CONTROL_VERB.steer(params.message));
    case "stop":
      return Result.succeed(CONTROL_VERB.stop());
    case "approve":
    case "deny":
      return Result.succeed(CONTROL_VERB.gate(params.gate, params.action));
    case "answer":
      return Result.succeed(CONTROL_VERB.answer(params.request, params.answer));
    case "decline":
      return Result.succeed(CONTROL_VERB.decline(params.request));
    case "resume":
      return Result.succeed(CONTROL_VERB.resume());
  }
};

/** One read per call; the same failure the tools always returned when no session exists. */
const currentSupervisor = (deps: ToolDeps): SupervisorHandle => {
  const handle = deps.supervisor();
  if (handle === undefined) {
    throw new Error("The delegation runtime is not ready; start a session first.");
  }
  return handle;
};

/** The caller's abort, as an effect that resolves once and detaches its listener. */
const whenAborted = (signal: AbortSignal | undefined): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal === undefined) return;
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const listener = (): void => resume(Effect.void);
    signal.addEventListener("abort", listener, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", listener));
  });

/** The one launch crossing: claim in the plane, wait on its row, never touch a store. */
const launchThroughRouter = (
  handle: SupervisorHandle,
  request: SingleRequest,
  options: {
    readonly host: HostDefaults;
    readonly waitMs: number;
    readonly signal?: AbortSignal;
    readonly claimOptions?: ClaimOptions;
  },
): Promise<LaunchResult> =>
  Effect.runPromise(
    handle.run(
      Effect.gen(function* () {
        const router = yield* RunRouter;
        const claimed = yield* router.claim(request, options.host, options.claimOptions);
        if (Result.isFailure(claimed)) {
          throw new Error(claimed.failure.detail);
        }
        const runId = claimed.success.runId;
        const aborted = yield* Effect.raceFirst(
          waitForPlane({ runId, waitMs: options.waitMs }).pipe(Effect.as(false)),
          whenAborted(options.signal).pipe(Effect.as(true)),
        );
        // An abort cancels the wait; the run stops through the one control path.
        if (aborted) yield* router.act(runId, CONTROL_VERB.stop());
        const row = yield* router.read(runId);
        if (Option.isNone(row)) throw new Error(`Run ${runId} is not in the plane.`);
        return { view: row.value, text: textFor(row.value) };
      }),
    ),
  );

/** One member's budget: its own value, else the request's; absent leaves the definition's. */
const memberBudget = (child: number | undefined, request: number | undefined): number | undefined =>
  child ?? request;

const budgetPart = (maxTurns: number | undefined): { readonly maxTurns?: number } =>
  maxTurns === undefined ? {} : { maxTurns };

/** The group the request asks for: one member per agent, in the order it names them. */
export const groupInputFor = (request: FanoutRequest | ReviewRequest): GroupOpenInput =>
  request.kind === "fanout"
    ? {
        mode: "fanout",
        lane: request.lane,
        policy: request.policy ?? "allSettled",
        ...(request.execution === undefined ? {} : { execution: request.execution }),
        members: Arr.map(request.agents, (entry) => ({
          agent: entry.agent,
          task: entry.task,
          ...budgetPart(memberBudget(entry.maxTurns, request.maxTurns)),
        })),
      }
    : {
        mode: "review",
        lane: request.lane ?? "review",
        policy: "allSettled",
        ...(request.execution === undefined ? {} : { execution: request.execution }),
        members: Arr.map(request.reviewers, (entry) => ({
          agent: entry.agent,
          // The reviewer parses its answer, so the instruction travels with the task.
          task: `${request.task}\n\n${REVIEW_INSTRUCTION}`,
          ...budgetPart(memberBudget(entry.maxTurns, request.maxTurns)),
        })),
      };

/** The group crossing: the coordinator opens it, the plane's row is the wait. */
const launchGroupThroughCoordinator = (
  handle: SupervisorHandle,
  request: FanoutRequest | ReviewRequest,
  options: {
    readonly waitMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<LaunchResult> =>
  Effect.runPromise(
    handle.run(
      Effect.gen(function* () {
        const router = yield* RunRouter;
        const coordinator = yield* GroupCoordinator;
        const group = yield* coordinator.open(groupInputFor(request));
        const runId = group.runId;
        // A group holds no process, so an abort ends the wait and never a child.
        if (request.execution !== "detached") {
          yield* Effect.raceFirst(
            waitForPlane({ runId, waitMs: options.waitMs }).pipe(Effect.as(false)),
            whenAborted(options.signal).pipe(Effect.as(true)),
          );
        }
        const row = yield* router.read(runId);
        if (Option.isNone(row)) throw new Error(`Run ${runId} is not in the plane.`);
        return { view: row.value, text: textFor(row.value) };
      }),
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
        // Owner-only fields are checked before decode so the refusal names the owner field;
        // the strict launch decode refuses every other unknown field.
        const rawRequest = Predicate.isObject(rawParams) ? rawParams.request : undefined;
        if (Predicate.isObject(rawRequest) && rawRequest.kind === "single") {
          assertInlineDefinition(rawRequest.definition);
        }
        const request = Result.getOrThrow(decodeLaunchRequest(rawRequest));
        const handle = currentSupervisor(deps);
        const wait = {
          waitMs: deps.launchWaitMs(),
          ...(signal === undefined ? {} : { signal }),
        };
        const result =
          request.kind === "single"
            ? await launchThroughRouter(handle, request, {
                host: hostFrom(ctx, deps.host),
                ...wait,
              })
            : request.kind === "workflow"
              ? // A workflow is one single run whose task is the script, in its own lane.
                await launchThroughRouter(
                  handle,
                  { kind: "single", agent: request.agent, task: request.script },
                  {
                    host: hostFrom(ctx, deps.host),
                    ...wait,
                    claimOptions: {
                      mode: "workflow",
                      execution: "workflow",
                      lane: request.lane ?? "workflow",
                    },
                  },
                )
              : await launchGroupThroughCoordinator(handle, request, wait);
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
    renderCall(args, theme, context) {
      return lineComponent(launchCallLine(args, theme, context.expanded));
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
    async execute(_toolCallId, rawParams, _signal, _onUpdate, _ctx) {
      let action = "unknown";
      try {
        const params = decodeControl(rawParams);
        action = params.action;
        const handle = currentSupervisor(deps);
        const viewed = await Effect.runPromise(
          handle.run(
            Effect.gen(function* () {
              const router = yield* RunRouter;
              const verb = verbFor(params);
              if (Result.isFailure(verb)) throw new Error(verb.failure);
              const acted = yield* router.act(params.run, verb.success);
              if (Result.isFailure(acted)) throw new Error(acted.failure.detail);
              return yield* router.read(params.run);
            }),
          ),
        );
        const view = Option.getOrUndefined(viewed);
        return {
          content: [
            {
              type: "text",
              text:
                view === undefined
                  ? `${params.action} ${params.run}: done`
                  : `${params.action} ${params.run}: ${view.status}`,
            },
          ],
          details: view === undefined ? {} : { run: view },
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
    renderCall(args, theme, context) {
      return lineComponent(controlCallLine(args, theme, context.expanded));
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
        const requested = named(params.run);
        if (requested !== undefined) {
          const handle = currentSupervisor(deps);
          // One read of the run, plus the review record its member rows hold.
          const found = await Effect.runPromise(
            handle.run(
              Effect.gen(function* () {
                const router = yield* RunRouter;
                const plane = yield* ControlPlane;
                const row = yield* router.read(requested);
                if (Option.isNone(row))
                  return Option.none<{
                    readonly run: RunView;
                    readonly review: ReviewRecord | undefined;
                  }>();
                const members = yield* plane.allGroupMembers();
                return Option.some({
                  run: row.value,
                  review: reviewOfMembers(
                    row.value.runId,
                    Arr.filter(members, (member) => member.groupRunId === row.value.runId),
                  ),
                });
              }),
            ),
          );
          if (Option.isNone(found)) {
            return {
              content: [{ type: "text", text: `Run ${requested} not found.` }],
              details: { runs: [], lanes: [], gates: [], reviews: [] },
            };
          }
          const { run, review } = found.value;
          const view: SessionView = {
            runs: [run],
            lanes: [],
            gates: [],
            requests: [],
            reviews: review === undefined ? [] : [review],
          };
          return {
            content: [{ type: "text", text: renderStatusText(view) }],
            details: view,
          };
        }
        const handle = currentSupervisor(deps);
        const session = await Effect.runPromise(
          handle.run(
            Effect.gen(function* () {
              const plane = yield* ControlPlane;
              const rows = yield* plane.allRuns();
              const members = yield* plane.allGroupMembers();
              return sessionViewOf(rows, members);
            }),
          ),
        );
        const lane = named(params.lane);
        const runs =
          lane === undefined ? session.runs : Arr.filter(session.runs, (run) => run.lane === lane);
        const lanes =
          lane === undefined
            ? session.lanes
            : Arr.filter(session.lanes, (entry) => entry.name === lane);
        const runIds = new Set(Arr.map(runs, (run) => run.runId));
        const view: SessionView = {
          runs,
          lanes,
          gates: Arr.filter(session.gates, (gate) => runIds.has(gate.runId)),
          requests: Arr.filter(session.requests, (record) => runIds.has(record.runId)),
          reviews: Arr.filter(session.reviews, (review) => runIds.has(review.runId)),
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
    renderCall(args, theme, _context) {
      return lineComponent(statusCallLine(args, theme));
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
        Arr.join(
          [
            ...Arr.map(details.runs, (run) => collapsedRow(run, true)),
            ...Arr.map(details.lanes, laneLine),
          ],
          "\n",
        ),
      );
    },
  });
};

export type { SingleRequest };
