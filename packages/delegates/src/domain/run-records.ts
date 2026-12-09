/* oxlint-disable effecttsgo/async-function -- the run task's abort is a TaskDefinition member */
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import {
  defineDoc,
  defineDocFamily,
  defineTask,
  SubmissionSettled,
  type JsonObject,
  type NextTaskState,
  type RegistrySnapshot,
  type RunningTask,
  type TaskRecord,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import {
  Array as EffectArray,
  Cause,
  Effect,
  Option,
  Schema,
  String as EffectString,
} from "effect";
import type { DelegatesConfig } from "../runtime/config.ts";
import { CommitService, type Committer, type TxService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { operationContext } from "../runtime/context.ts";
import { type HarnessClosed, type HarnessFailure } from "../runtime/bridge.ts";
import { AgentDefinition } from "./definitions.ts";
import type { SkillsCatalogue } from "./skills.ts";
import { available, liveCounts, type AdmissionHost } from "./orchestration/admission.ts";
import {
  bindToolkit,
  createBoundChild,
  conversationNumber,
  type McpServerTools,
  type ToolkitResolver,
} from "./toolkit.ts";
import type { Context } from "@earendil-works/chord/context";
import { conversationId, taskId } from "./ids.ts";
import { errorFields, nullLogSink, reasonOf, type LogSink } from "../runtime/log.ts";
import {
  logRunFailed,
  nullSettleSignal,
  reasonFor,
  recordSettlement,
  type SettleSignal,
} from "./settlement.ts";
import type { FailureReason } from "./failure.ts";
import type { McpPresence } from "../runtime/mcp.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { GateDoc, GateIndexDoc, type GateRecord } from "./orchestration/gates.ts";
import { RequestDoc, RequestIndexDoc, type RequestRecord } from "./orchestration/requests.ts";
import { Execution, FailureFact, Resolution } from "./failure.ts";

export const RunMode = Schema.Literals(["single", "fanout", "review", "workflow"]);
export type RunMode = typeof RunMode.Type;

/** One provider/model total already reported to Pi, kept so a resume reports only the delta. */
export const UsageTotalsSchema = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  totalTokens: Schema.Finite,
  cacheWrite1h: Schema.Finite,
  reasoning: Schema.Finite,
  imageOutput: Schema.Finite,
  cost: Schema.Struct({
    input: Schema.Finite,
    output: Schema.Finite,
    cacheRead: Schema.Finite,
    cacheWrite: Schema.Finite,
    total: Schema.Finite,
  }),
});
export type UsageTotals = typeof UsageTotalsSchema.Type;

export const RunMetadata = Schema.Struct({
  definition: Schema.String,
  mode: RunMode,
  lane: Schema.String,
  requestedAgent: Schema.String,
  task: Schema.String,
  requestId: Schema.String,
  attempt: Schema.Finite,
  childConversationId: Schema.NullOr(Schema.Finite),
  taskId: Schema.NullOr(Schema.Finite),
  gateRunId: Schema.String,
  /** The run that launched this one: a fanout group or a workflow. `null` for a root run. */
  parentRunId: Schema.NullOr(Schema.String),
  childRunIds: Schema.Array(Schema.String),
  diagnostics: Schema.Array(Schema.String),
  /** The launch kind; `wait` for a document written before version 3. */
  execution: Execution,
  /** A caller returned while this run was unfinished, so its settlement earns one notice. */
  noticePending: Schema.Boolean,
  /** The budget the child ran with; `null` while no claim resolved one. */
  maxTurns: Schema.NullOr(Schema.Finite),
  /** The settle outcome, one per task; `null` until the task ends. */
  resolution: Schema.NullOr(Resolution),
  /** `null` unless the run failed. */
  failure: Schema.NullOr(FailureFact),
  /** The task whose settlement was announced; `null` until a notice is delivered. */
  settledTaskId: Schema.NullOr(Schema.Finite),
  /** The task whose child usage was reported; a resume records a new task. */
  usageReportedTaskId: Schema.NullOr(Schema.Finite),
  /** The child usage totals already reported, keyed `provider/model`. */
  reportedUsage: Schema.Record(Schema.String, UsageTotalsSchema),
  /** Durable retries observed on the child conversation. */
  retryCount: Schema.Finite,
});
export type RunMetadata = typeof RunMetadata.Type;

export interface RunDocSeed {
  readonly definition: string;
  /** Absent: `single`. */
  readonly mode?: RunMode;
  readonly lane: string;
  /** Absent: a root run. */
  readonly parentRunId?: string;
  /** Absent: `wait`. */
  readonly execution?: Execution;
}

const VERSION_WITH_MODE = 2;
const VERSION_WITH_TERMINAL_FACTS = 3;
const VERSION_WITH_NOTICE_PENDING = 4;
const VERSION_WITH_USAGE_DELTAS = 6;

/**
 * Migrations: version 1 may predate the run mode and the parent run id, or
 * already carry them; a version 2 document predates every terminal fact; a
 * version 3 document announced its detached runs and no wait run; a version 4
 * document does not record whether its child usage reached Pi's totals; a
 * version 5 document records one boolean and cannot reconstruct a resume delta.
 */
export const migrateRun = (value: JsonObject, fromVersion: number): RunMetadata & JsonObject => {
  const execution = (value.execution ?? "wait") as Execution;
  return {
    ...value,
    ...(fromVersion < VERSION_WITH_MODE
      ? { mode: value.mode ?? "single", parentRunId: value.parentRunId ?? null }
      : {}),
    ...(fromVersion < VERSION_WITH_TERMINAL_FACTS
      ? {
          execution,
          maxTurns: value.maxTurns ?? null,
          resolution: value.resolution ?? null,
          failure: value.failure ?? null,
          settledTaskId: value.settledTaskId ?? null,
          retryCount: value.retryCount ?? 0,
        }
      : {}),
    ...(fromVersion < VERSION_WITH_NOTICE_PENDING
      ? { noticePending: value.noticePending ?? execution === "detached" }
      : {}),
    ...(fromVersion < VERSION_WITH_USAGE_DELTAS
      ? { usageReportedTaskId: null, reportedUsage: {} }
      : {}),
  } as unknown as RunMetadata & JsonObject;
};

export const RunDoc = defineDocFamily<RunMetadata & JsonObject, RunDocSeed & JsonObject>({
  kind: "delegates.run",
  version: VERSION_WITH_USAGE_DELTAS,
  scope: "session",
  family: true,
  initial: (seed) => ({
    definition: seed.definition,
    mode: seed.mode ?? "single",
    lane: seed.lane,
    requestedAgent: "",
    task: "",
    requestId: "",
    attempt: 1,
    childConversationId: null,
    taskId: null,
    gateRunId: "",
    parentRunId: seed.parentRunId ?? null,
    childRunIds: [],
    diagnostics: [],
    execution: seed.execution ?? "wait",
    noticePending: seed.execution === "detached",
    maxTurns: null,
    resolution: null,
    failure: null,
    settledTaskId: null,
    usageReportedTaskId: null,
    reportedUsage: {},
    retryCount: 0,
  }),
  migrate: migrateRun,
  checkpointWhen: () => true,
});

/** The session's run ids, in creation order; the only enumeration a viewer needs. */
export const RunIndexDoc = defineDoc<{ runIds: string[] } & JsonObject>({
  kind: "delegates.run-index",
  version: 1,
  scope: "session",
  initial: () => ({ runIds: [] }),
  checkpointWhen: () => true,
});

/** The stored host defaults; the levels are pi-ai's own runtime list, never a copy. */
export const HostDefaultsSchema = Schema.Struct({
  model: Schema.Struct({ provider: Schema.String, modelId: Schema.String }),
  thinkingLevel: Schema.Literals(MODEL_THINKING_LEVELS),
});

export const RunInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The launch run that owns gates: the run id itself, or a fanout parent's id. */
  gateRunId: Schema.String,
  requestId: Schema.String,
  attempt: Schema.Finite,
  definition: AgentDefinition,
  task: Schema.String,
  host: HostDefaultsSchema,
  lane: Schema.String,
  maxTurns: Schema.Finite,
  /** The key of this task's submission; a resume uses a fresh one so it continues the child. */
  submissionKey: Schema.String,
});
export type RunInput = typeof RunInputSchema.Type;

export const RunResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("answered"), answer: Schema.String }),
  Schema.Struct({ status: Schema.Literal("failed"), diagnostic: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("denied"),
    /** Names the request or gate that was refused, when one is known. */
    diagnostic: Schema.optional(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("stopped") }),
]);
export type RunResult = typeof RunResultSchema.Type;

/** A stored outcome result as the run result it claims to be; a malformed value reads as absent. */
export const runResultOf = (value: unknown): RunResult | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(RunResultSchema)(value));

export type RunState =
  | { readonly phase: "bind"; readonly input: RunInput }
  | {
      readonly phase: "submit";
      readonly input: RunInput;
      readonly childId: number;
    }
  | {
      readonly phase: "settle";
      readonly input: RunInput;
      readonly childId: number;
    };

type RunHooks = Record<never, never>;

type RunNext = NextTaskState<RunState, RunResult>;
type RunTaskRuntime = TaskRuntime<RunInput, RunState, RunResult, RunHooks>;

/**
 * The task phase's committer as the port's `Committer`: the phase callback answers
 * with the task's next state, which is the one place the two shapes meet.
 * `CommitService.commit` keeps the callback's exit, so the committer resolves
 * `never` and the state still reaches the task line.
 */
const taskCommitter =
  (runtime: RunTaskRuntime): Committer =>
  (change, context, options) =>
    runtime
      .commit((tx) => change(tx) as RunNext | undefined, context, options)
      .then(() => undefined as never);

/** The text of the last assistant answer in a context. */
export const answerText = (messages: readonly Message[]): string => {
  const last = Option.getOrUndefined(
    EffectArray.findFirst(
      [...messages].reverse(),
      (message): message is AssistantMessage => message.role === "assistant",
    ),
  );
  return EffectArray.join(
    EffectArray.map(last?.content ?? [], (part) => (part.type === "text" ? part.text : "")),
    "",
  );
};

/** Resolves toolkit names against the phase's registry snapshot and the runtime's catalogue. */
export const resolverFor = (deps: {
  readonly registry: RegistrySnapshot;
  readonly skills: SkillsCatalogue["Service"];
  /** The runtime's MCP presence; absent in a read-only viewer, which connects to nothing. */
  readonly presence?: McpPresence;
}): ToolkitResolver => {
  const installed = deps.registry.installed();
  const tools = deps.registry.tools();
  const availableTools = EffectArray.map(tools, (entry) => entry.tool.name);
  const mcpServers: McpServerTools[] = EffectArray.flatMap(installed, (extension) => {
    const namespace = extension.namespace;
    // A server extension always has one namespace; a snapshot entry without it is not a server.
    if (!EffectString.startsWith(extension.name, "mcp:") || namespace === undefined) return [];
    return [
      {
        extension: extension.name,
        namespace: namespace.name,
        tools: EffectArray.map(extension.tools ?? [], (tool) => tool.name),
      },
    ];
  });
  return {
    availableExtensions: EffectArray.map(installed, (extension) => extension.name),
    availableTools,
    availableSkills: EffectArray.map(deps.skills.all(), (skill) => skill.name),
    extension: (name) => deps.registry.extension(name),
    tool: (name) =>
      Option.getOrUndefined(EffectArray.findFirst(tools, (entry) => entry.tool.name === name))
        ?.tool,
    skill: deps.skills.find,
    mcpServers,
    // A codemode-exposed MCP tool is callable from scripts only, so `callers` names `tools`.
    codemodeTools: EffectArray.map(
      EffectArray.filter(tools, (entry) => {
        if (!EffectString.startsWith(entry.extension.name, "mcp:")) return false;
        const callers = entry.tool.callers ?? ["model", "tools"];
        return callers.includes("tools") && !callers.includes("model");
      }),
      (entry) => entry.tool.name,
    ),
    unconnected: deps.presence?.unconnected,
    matchTools: (pattern) => {
      const star = Option.getOrElse(EffectString.indexOf(pattern, "*"), () => -1);
      const prefix = EffectString.slice(pattern, 0, star);
      const suffix = EffectString.slice(pattern, star + 1);
      return EffectArray.filter(
        availableTools,
        (name) => EffectString.startsWith(name, prefix) && EffectString.endsWith(name, suffix),
      );
    },
  };
};

const failed = (diagnostic: string): RunResult => ({ status: "failed", diagnostic });

/** A package-native failure: one terminal commit, one fact and one log line. */
const internalFailure = (
  task: { readonly input: RunInput },
  runtime: RunTaskRuntime,
  context: Context,
  diagnostic: string,
  log: LogSink,
  settleSignal: SettleSignal,
): Effect.Effect<void, HarnessClosed | HarnessFailure, CommitService> => {
  let recorded: ReturnType<typeof recordSettlement>;
  return Effect.gen(function* () {
    const commit = yield* CommitService;
    yield* commit.commit(
      taskCommitter(runtime),
      context,
      Effect.fnUntraced(function* (tx) {
        const doc = yield* tx.doc(RunDoc, task.input.runId, {
          definition: task.input.definition.name,
          lane: task.input.lane,
        });
        recorded = recordSettlement(doc, {
          resolution: "failed",
          reason: "internal",
          rawDetail: diagnostic,
        });
        return {
          status: "terminal",
          outcome: {
            status: "failed",
            error: { message: diagnostic },
            result: failed(diagnostic),
          },
        };
      }),
    );
    if (recorded !== undefined) {
      logRunFailed(log, task.input.runId, recorded.failure, recorded.retryable);
    }
    settleSignal.emit({ runId: task.input.runId });
  });
};

const bind = (
  task: RunningTask<RunInput, Extract<RunState, { phase: "bind" }>, RunResult>,
  runtime: RunTaskRuntime,
  context: Context,
  admission: AdmissionHost,
  skills: SkillsCatalogue["Service"],
  mcpPresence: () => McpPresence | undefined,
  log: LogSink,
  settleSignal: SettleSignal,
): Effect.Effect<void, HarnessClosed | HarnessFailure, CommitService> =>
  Effect.gen(function* () {
    const commit = yield* CommitService;
    const inspection = yield* Effect.promise(() => admission.inspect());
    const ownedTasks = yield* Effect.promise(() => runtime.ownedTasks(context));
    const counts = liveCounts(inspection, task.input.lane, {
      excludeTaskId: runtime.taskId,
      ownedTasks,
    });
    const caps = admission.caps();
    if (available(caps.laneCap, counts.laneLive, caps.sessionCeiling, counts.sessionLive) <= 0) {
      yield* commit.commit(taskCommitter(runtime), context, () =>
        Effect.succeed({
          status: "sleeping",
          until: runtime.now() + admission.pollMs,
          checkpoint: task.state.checkpoint,
        }),
      );
      return;
    }

    // Launch-time binding reads the live registry, not a snapshot: the task needs
    // the phase's own view. A view builds one `registry.snapshot()` instead.
    const presence = mcpPresence();
    const resolver = resolverFor({
      registry: runtime.registry,
      skills,
      ...(presence === undefined ? {} : { presence }),
    });
    const bound = yield* bindToolkit(task.input.definition, resolver).pipe(
      Effect.catchTag("ToolkitUnresolved", (error) =>
        internalFailure(task, runtime, context, reasonOf(error), log, settleSignal).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (bound === undefined) return;

    yield* commit.commit(
      taskCommitter(runtime),
      context,
      Effect.fnUntraced(function* (tx) {
        const seed = { definition: task.input.definition.name, lane: task.input.lane };
        const doc = yield* tx.doc(RunDoc, task.input.runId, seed);
        if (doc.childConversationId !== null) {
          return {
            status: "running",
            checkpoint: { phase: "submit", input: task.input, childId: doc.childConversationId },
          };
        }
        const child = yield* createBoundChild(
          tx,
          task.input.gateRunId,
          task.input.runId,
          runtime.taskId,
          bound,
          task.input.definition,
          task.input.maxTurns,
        );
        doc.childConversationId = conversationNumber(child.id);
        return {
          status: "running",
          checkpoint: {
            phase: "submit",
            input: task.input,
            childId: conversationNumber(child.id),
          },
        };
      }),
    );
  });

const submit = (
  task: RunningTask<RunInput, Extract<RunState, { phase: "submit" }>, RunResult>,
  runtime: RunTaskRuntime,
  context: Context,
  log: LogSink,
  settleSignal: SettleSignal,
): Effect.Effect<void, HarnessClosed | HarnessFailure, CommitService> =>
  Effect.gen(function* () {
    const commit = yield* CommitService;
    const conversation = yield* Effect.promise(() =>
      runtime.conversation(conversationId(task.state.checkpoint.childId), context),
    );
    if (conversation === undefined) {
      yield* internalFailure(
        task,
        runtime,
        context,
        "child conversation is missing",
        log,
        settleSignal,
      );
      return;
    }
    yield* Effect.promise(() =>
      conversation.submit(
        {
          type: "input",
          content: task.input.task,
          requestId: task.input.submissionKey,
          notify: { taskId: runtime.taskId, key: task.input.submissionKey },
        },
        context,
      ),
    );
    yield* commit.commit(taskCommitter(runtime), context, () =>
      Effect.succeed({
        status: "sleeping",
        signals: [SubmissionSettled.key(task.input.submissionKey)],
        checkpoint: {
          phase: "settle",
          input: task.input,
          childId: task.state.checkpoint.childId,
        },
      }),
    );
  });

/**
 * The newest request of one run, from the index. The `ask` tool wakes on a
 * decline with an error; a child that then finishes would settle `answered`
 * and hide the refusal, so a run whose newest request is declined settles
 * `denied` with the request named, like a denied gate.
 */
const newestRequest = (
  runtime: RunTaskRuntime,
  runId: string,
  context: Context,
): Effect.Effect<RequestRecord | undefined> =>
  Effect.gen(function* () {
    const index = yield* Effect.promise(() => runtime.snapshot(RequestIndexDoc, context));
    let newest: RequestRecord | undefined;
    for (const row of index?.rows ?? []) {
      if (row.runId !== runId) continue;
      const record = yield* Effect.promise(() => runtime.snapshot(RequestDoc, row.key, context));
      if (record === undefined) continue;
      if (record.runId !== runId && record.childRunId !== runId) continue;
      if (newest === undefined || record.requestedAt >= newest.requestedAt) newest = record;
    }
    return newest;
  });

const declinedAtSettle = (
  runtime: RunTaskRuntime,
  runId: string,
  context: Context,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const newest = yield* newestRequest(runtime, runId, context);
    return newest?.status === "cancelled" && newest.reason === "declined";
  });

const settle = (
  task: RunningTask<RunInput, Extract<RunState, { phase: "settle" }>, RunResult>,
  runtime: RunTaskRuntime,
  context: Context,
  log: LogSink,
  settleSignal: SettleSignal,
): Effect.Effect<void, HarnessClosed | HarnessFailure, CommitService> =>
  Effect.gen(function* () {
    const commit = yield* CommitService;
    const signal = yield* Effect.promise(() =>
      runtime.readSignal(SubmissionSettled, task.input.submissionKey, context),
    );
    let result: RunResult;
    let failureReason: FailureReason | undefined;
    let rawDetail: string | undefined;
    if (signal === undefined || signal.kind === "expired") {
      result = failed("missing_settlement");
    } else {
      const record = signal.value;
      if (record.status === "done") {
        if (yield* declinedAtSettle(runtime, task.input.runId, context)) {
          const declined = yield* newestRequest(runtime, task.input.runId, context);
          result = {
            status: "denied",
            ...(declined === undefined
              ? {}
              : { diagnostic: `request ${declined.requestId} was declined` }),
          };
        } else {
          const view = yield* Effect.promise(() =>
            runtime.context(conversationId(task.state.checkpoint.childId), context),
          );
          result = { status: "answered", answer: answerText(view.messages) };
        }
      } else {
        const gateIndex = yield* Effect.promise(() => runtime.snapshot(GateIndexDoc, context));
        const gates: GateRecord[] = [];
        for (const key of gateIndex?.keys ?? []) {
          const gate = yield* Effect.promise(() => runtime.snapshot(GateDoc, key, context));
          if (
            gate !== undefined &&
            gate.runId === task.input.gateRunId &&
            (gate.childRunIds ?? []).includes(task.input.runId)
          ) {
            gates.push(gate);
          }
        }
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        const last = EffectArray.reduce<GateRecord, GateRecord | undefined>(
          gates,
          undefined,
          (latest, gate) =>
            latest === undefined || gate.requestedAt >= latest.requestedAt ? gate : latest,
        );
        result =
          last?.status === "denied" ? { status: "denied" } : failed(record.reason ?? "unanswered");
        if (result.status === "failed") {
          failureReason = reasonFor(record.reason);
          rawDetail = typeof record.detail === "string" ? record.detail : undefined;
        }
      }
    }
    let recorded: ReturnType<typeof recordSettlement>;
    yield* commit.commit(
      taskCommitter(runtime),
      context,
      Effect.fnUntraced(function* (tx) {
        const doc = yield* tx.doc(RunDoc, task.input.runId, {
          definition: task.input.definition.name,
          lane: task.input.lane,
        });
        recorded = recordSettlement(doc, {
          resolution: result.status,
          ...(failureReason === undefined ? {} : { reason: failureReason }),
          ...(rawDetail === undefined ? {} : { rawDetail }),
        });
        return result.status === "failed"
          ? {
              status: "terminal",
              outcome: {
                status: "failed",
                error: { message: result.diagnostic },
                result,
              },
            }
          : { status: "terminal", outcome: { status: "completed", result } };
      }),
    );
    // After the commit resolves: one line per failed run, then the settle event.
    if (recorded !== undefined) {
      logRunFailed(log, task.input.runId, recorded.failure, recorded.retryable);
    }
    settleSignal.emit({ runId: task.input.runId });
  });

export const createRunTask = (
  admission: AdmissionHost,
  skills: SkillsCatalogue["Service"],
  /** The commit service, read at commit time: the phase runs before the graph is asked for it. */
  commitService: () => CommitService["Service"],
  /** The runtime's MCP presence, read at each bind; absent in a read-only runtime. */
  mcpPresence: () => McpPresence | undefined = () => undefined,
  /** The session sink: one `run.failed` line per failed run. */
  log: LogSink = nullLogSink,
  /** The in-process settle signal: every terminal commit emits once. */
  settleSignal: SettleSignal = nullSettleSignal,
) =>
  defineTask<RunInput, RunState, RunResult, RunHooks>({
    name: "delegates.run",
    version: 1,
    initial: (input) => ({ phase: "bind", input }),
    phases: {
      bind: (task, runtime, context) =>
        Effect.runPromise(
          bind(task, runtime, context, admission, skills, mcpPresence, log, settleSignal).pipe(
            Effect.provideService(CommitService, commitService()),
          ),
        ),
      submit: (task, runtime, context) =>
        Effect.runPromise(
          submit(task, runtime, context, log, settleSignal).pipe(
            Effect.provideService(CommitService, commitService()),
          ),
        ),
      settle: (task, runtime, context) =>
        Effect.runPromise(
          settle(task, runtime, context, log, settleSignal).pipe(
            Effect.provideService(CommitService, commitService()),
          ),
        ),
    },
    abort: async (task, runtime, context) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const commit = yield* CommitService;
          yield* commit.commit(
            taskCommitter(runtime),
            context,
            Effect.fnUntraced(function* (tx) {
              const doc = yield* tx.doc(RunDoc, task.input.runId, {
                definition: task.input.definition.name,
                lane: task.input.lane,
              });
              recordSettlement(doc, { resolution: "stopped" });
              return {
                status: "terminal",
                outcome: { status: "aborted", reason: "stopped", result: { status: "stopped" } },
              };
            }),
          );
        }).pipe(Effect.provideService(CommitService, commitService())),
      );
      settleSignal.emit({ runId: task.input.runId });
    },
  });

export interface LaunchIndexAttempt {
  readonly runId: string;
  readonly attempt: number;
}

/** Session family: `requestId` → its committed attempts. */
export const LaunchIndexDoc = defineDocFamily<
  { attempts: LaunchIndexAttempt[] } & JsonObject,
  { readonly requestId: string } & JsonObject
>({
  kind: "delegates.launch-index",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ attempts: [] }),
  checkpointWhen: () => true,
});

export interface LaunchClaim {
  readonly runId: string;
  readonly attempt: number;
  readonly reuseTaskId?: number;
}

/** The next attempt after every recorded one; pure, so it can be property-tested. */
export const nextAttempt = (attempts: readonly { readonly attempt: number }[]): number =>
  EffectArray.reduce(attempts, 0, (highest, entry) => Math.max(highest, entry.attempt)) + 1;

const isReusable = (task: TaskRecord<unknown, unknown, unknown> | undefined): boolean =>
  task !== undefined && task.state.status !== "terminal";

/**
 * Reuses an unfinished run for the same identity; otherwise returns the next attempt. A terminal
 * run, failed included, never shadows a retry.
 */
export const claimLaunch = (
  tx: TxService["Service"],
  identity: {
    readonly requestId: string;
    readonly definition: string;
    readonly lane: string;
    readonly seed: RunDocSeed & JsonObject;
  },
): Effect.Effect<LaunchClaim> =>
  Effect.gen(function* () {
    const index = yield* tx.doc(LaunchIndexDoc, identity.requestId, {
      requestId: identity.requestId,
    });
    for (const entry of [...index.attempts].reverse()) {
      const doc = yield* tx.doc(RunDoc, entry.runId, identity.seed);
      if (doc.taskId === null) continue;
      const task = yield* tx.task(taskId(doc.taskId));
      if (isReusable(task)) {
        return { runId: entry.runId, attempt: entry.attempt, reuseTaskId: doc.taskId };
      }
      if (task !== undefined && task.state.status === "terminal") break;
    }
    const attempt = nextAttempt(index.attempts);
    const runId = `${identity.requestId}#${attempt}`;
    index.attempts.push({ runId, attempt });
    return { runId, attempt };
  });

/** The configuration the run task needs; kept beside the definitions for one import. */
export type RunConfig = Pick<DelegatesConfig, "maxTurns"> & { readonly cwd?: string };

export type { TaskRecord };

export interface ListedRuns {
  readonly runIds: readonly string[];
  /** Indexed runs older than the window; zero when every indexed run is listed. */
  readonly omitted: number;
  /**
   * The documents read while listing, keyed by the indexed run they belong to.
   * A child reached through its parent's `childRunIds` has no entry: a caller
   * that needs it reads it once.
   */
  readonly docs: ReadonlyMap<string, RunMetadata & JsonObject>;
}

/**
 * The runs a session-scoped reader enumerates: the newest `limit` indexed run
 * ids, each followed by its group's children. A fanout or review child is never
 * indexed, so its parent document is the only way to reach it.
 *
 * Every windowed run is read, watched or not: a workflow commits its children to
 * `childRunIds` only after it starts, so skipping a watched parent would hide
 * every child that appears later. The read documents are returned, letting a
 * caller that also needs them pay one snapshot instead of two.
 */
export const listedRuns = (
  options: { readonly limit?: number } = {},
): Effect.Effect<ListedRuns, HarnessClosed | HarnessFailure, DurableHarness> =>
  Effect.gen(function* () {
    const harness = yield* DurableHarness;
    const index = yield* harness.snapshot(RunIndexDoc);
    const indexed = index?.runIds ?? [];
    // The index is in creation order, so the tail is the newest.
    const window = options.limit === undefined ? indexed : indexed.slice(-options.limit);
    const runIds: string[] = [];
    const docs = new Map<string, RunMetadata & JsonObject>();
    const add = (runId: string): void => {
      if (!runIds.includes(runId)) runIds.push(runId);
    };
    for (const runId of window) {
      add(runId);
      const doc = yield* harness.snapshot(RunDoc, runId);
      if (doc === undefined) continue;
      docs.set(runId, doc);
      for (const childRunId of doc.childRunIds) add(childRunId);
    }
    return { runIds, omitted: indexed.length - window.length, docs };
  });

/**
 * Marks a run the caller still holds, and the children of a group it holds, so
 * the settlement earns one notice. A detached run is marked at claim; a wait
 * launch or a control action marks the run when it returns unfinished.
 * Never clears: the announced marker is the one that bounds the notices. A run
 * that settled before the marker landed emits one settle event here, because
 * the recorder's event was spent on the unmarked document. Best effort: the
 * caller already holds the run, so a commit that fails logs once and returns.
 */
export const recordNoticePending = (
  runtime: SessionRuntime,
  runId: string,
): Effect.Effect<void, never, DurableHarness | CommitService> =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* DurableHarness;
      const commit = yield* CommitService;
      const current = yield* harness.snapshot(RunDoc, runId);
      if (current === undefined || current.noticePending) return;
      const children: string[] = [];
      for (const childRunId of current.childRunIds) {
        if ((yield* harness.snapshot(RunDoc, childRunId)) !== undefined) children.push(childRunId);
      }
      const marked = [runId, ...children];
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      yield* commit.commit(
        (change, commitContext, options) => runtime.harness.commit(change, commitContext, options),
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(RunDoc, runId, { definition: "", lane: "default" });
          doc.noticePending = true;
          for (const childRunId of children) {
            const child = yield* tx.doc(RunDoc, childRunId, { definition: "", lane: "default" });
            child.noticePending = true;
          }
        }),
      );
      // A run can settle between the first read and this commit. Its one settle
      // event is already spent on a document that carried no marker, so the marker
      // that just landed has to announce itself.
      for (const markedRunId of marked) {
        const doc = yield* harness.snapshot(RunDoc, markedRunId);
        if (doc !== undefined && doc.resolution !== null)
          runtime.settle.emit({ runId: markedRunId });
      }
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      // The run is claimed or controlled already; a lost marker costs one notice.
      Effect.sync(() => {
        runtime.log.write("warn", "settle.notify_failed", {
          runId,
          ...errorFields(cause.pipe(Cause.squash)),
        });
      }),
    ),
  );

/**
 * The committers of the announced marker: the recorder's announcement path,
 * and a control call whose result already carried the terminal outcome. The
 * snapshot guard keeps a vanished run from being re-created from a seed.
 */
export const recordAnnouncement = (
  runId: string,
  taskId: number,
): Effect.Effect<void, HarnessClosed | HarnessFailure, DurableHarness | CommitService> =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* DurableHarness;
      const commit = yield* CommitService;
      if ((yield* harness.snapshot(RunDoc, runId)) === undefined) return;
      const signal = yield* Effect.abortSignal;
      const context = operationContext(signal);
      yield* commit.commit(
        (change, commitContext, options) => harness.commit(change, commitContext, options),
        context,
        Effect.fnUntraced(function* (tx) {
          const doc = yield* tx.doc(RunDoc, runId, { definition: "", lane: "default" });
          doc.settledTaskId = taskId;
        }),
      );
    }),
  );

/**
 * The announcement a tool result makes on its own behalf. It is bookkeeping: a
 * commit that fails costs one notice and never the call, so it logs and
 * returns. The settle watcher keeps the throwing form, because it retries.
 */
export const announceOrLog = (
  runtime: SessionRuntime,
  runId: string,
  taskId: number,
): Effect.Effect<void, never, DurableHarness | CommitService> =>
  recordAnnouncement(runId, taskId).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        runtime.log.write("warn", "settle.notify_failed", {
          runId,
          ...errorFields(cause.pipe(Cause.squash)),
        });
      }),
    ),
  );
