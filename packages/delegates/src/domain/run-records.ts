import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineDocFamily,
  defineTask,
  SubmissionSettled,
  type JsonObject,
  type RegistrySnapshot,
  type RunningTask,
  type TaskRecord,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import type { DelegatesConfig } from "../runtime/config.ts";
import type { HostDefaults } from "./orchestration/launch.ts";
import type { AgentDefinition } from "./definitions.ts";
import { available, liveCounts, type AdmissionHost } from "./orchestration/admission.ts";
import {
  bindToolkit,
  createBoundChild,
  conversationNumber,
  type ToolkitResolver,
} from "./toolkit.ts";
import type { Context } from "@earendil-works/chord/context";
import { reasonOf } from "../runtime/log.ts";
import type { SkillsService } from "./skills.ts";
import { GateDoc, GateIndexDoc, type GateRecord } from "./orchestration/gates.ts";

export const RunMode = Schema.Literals(["single", "fanout", "review", "workflow"]);
export type RunMode = Schema.Schema.Type<typeof RunMode>;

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
});
export type RunMetadata = Schema.Schema.Type<typeof RunMetadata>;

export interface RunDocSeed {
  readonly definition: string;
  /** Absent: `single`. */
  readonly mode?: RunMode;
  readonly lane: string;
  /** Absent: a root run. */
  readonly parentRunId?: string;
}

export const RunDoc = defineDocFamily<RunMetadata & JsonObject, RunDocSeed & JsonObject>({
  kind: "delegates.run",
  version: 1,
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
  }),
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

export interface RunInput {
  readonly runId: string;
  /** The launch run that owns gates: the run id itself, or a fanout parent's id. */
  readonly gateRunId: string;
  readonly requestId: string;
  readonly attempt: number;
  readonly definition: AgentDefinition;
  readonly task: string;
  readonly host: HostDefaults;
  readonly lane: string;
  readonly maxTurns: number;
  /** The key of this task's submission; a resume uses a fresh one so it continues the child. */
  readonly submissionKey: string;
}

export type RunResult =
  | { readonly status: "answered"; readonly answer: string }
  | { readonly status: "failed"; readonly diagnostic: string }
  | { readonly status: "denied" }
  | { readonly status: "stopped" };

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

/** The text of the last assistant answer in a context. */
export const answerText = (messages: readonly Message[]): string => {
  const last = [...messages].reverse().find((message) => message.role === "assistant") as
    | AssistantMessage
    | undefined;
  return (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
};

/** Resolves toolkit names against the phase's registry snapshot and the runtime's catalogue. */
export const resolverFor = (deps: {
  readonly registry: RegistrySnapshot;
  readonly skills: SkillsService;
}): ToolkitResolver => {
  const installed = deps.registry.installed();
  const tools = deps.registry.tools();
  return {
    availableExtensions: installed.map((extension) => extension.name),
    availableTools: tools.map((entry) => entry.tool.name),
    availableSkills: deps.skills.all().map((skill) => skill.name),
    extension: (name) => deps.registry.extension(name),
    tool: (name) => tools.find((entry) => entry.tool.name === name)?.tool,
    skill: deps.skills.find,
  };
};

const failed = (diagnostic: string): RunResult => ({ status: "failed", diagnostic });

const bind = async (
  task: RunningTask<RunInput, Extract<RunState, { phase: "bind" }>, RunResult>,
  runtime: TaskRuntime<RunInput, RunState, RunResult, RunHooks>,
  context: Context,
  admission: AdmissionHost,
  skills: SkillsService,
): Promise<void> => {
  const inspection = await admission.inspect();
  const ownedTasks = await runtime.ownedTasks(context);
  const counts = liveCounts(inspection, task.input.lane, {
    excludeTaskId: runtime.taskId as unknown as number,
    ownedTasks,
  });
  const caps = admission.caps();
  if (available(caps.laneCap, counts.laneLive, caps.sessionCeiling, counts.sessionLive) <= 0) {
    await runtime.commit(
      () => ({
        status: "sleeping",
        until: runtime.now() + admission.pollMs,
        checkpoint: task.state.checkpoint,
      }),
      context,
    );
    return;
  }

  // Launch-time binding reads the live registry, not a snapshot: the task needs
  // the phase's own view. A view builds one `registry.snapshot()` instead.
  const resolver = resolverFor({ registry: runtime.registry, skills });
  let bound;
  try {
    bound = await Effect.runPromise(bindToolkit(task.input.definition, resolver));
  } catch (error) {
    const diagnostic = reasonOf(error);
    await runtime.commit(
      () => ({
        status: "terminal",
        outcome: {
          status: "failed",
          error: { message: diagnostic },
          result: failed(diagnostic),
        },
      }),
      context,
    );
    return;
  }

  await runtime.commit(async (tx) => {
    const seed = { definition: task.input.definition.name, lane: task.input.lane };
    const doc = await tx.doc(RunDoc, task.input.runId, seed);
    if (doc.childConversationId !== null) {
      return {
        status: "running",
        checkpoint: { phase: "submit", input: task.input, childId: doc.childConversationId },
      };
    }
    const child = await createBoundChild(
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
      checkpoint: { phase: "submit", input: task.input, childId: conversationNumber(child.id) },
    };
  }, context);
};

const submit = async (
  task: RunningTask<RunInput, Extract<RunState, { phase: "submit" }>, RunResult>,
  runtime: TaskRuntime<RunInput, RunState, RunResult, RunHooks>,
  context: Context,
): Promise<void> => {
  const conversation = await runtime.conversation(task.state.checkpoint.childId as never, context);
  if (conversation === undefined) {
    const diagnostic = "child conversation is missing";
    await runtime.commit(
      () => ({
        status: "terminal",
        outcome: {
          status: "failed",
          error: { message: diagnostic },
          result: failed(diagnostic),
        },
      }),
      context,
    );
    return;
  }
  await conversation.submit(
    {
      type: "input",
      content: task.input.task,
      requestId: task.input.submissionKey,
      notify: { taskId: runtime.taskId, key: task.input.submissionKey },
    },
    context,
  );
  await runtime.commit(
    () => ({
      status: "sleeping",
      signals: [SubmissionSettled.key(task.input.submissionKey)],
      checkpoint: { phase: "settle", input: task.input, childId: task.state.checkpoint.childId },
    }),
    context,
  );
};

const settle = async (
  task: RunningTask<RunInput, Extract<RunState, { phase: "settle" }>, RunResult>,
  runtime: TaskRuntime<RunInput, RunState, RunResult, RunHooks>,
  context: Context,
): Promise<void> => {
  const signal = await runtime.readSignal(SubmissionSettled, task.input.submissionKey, context);
  let result: RunResult;
  if (signal === undefined || "expired" in signal) {
    result = failed("missing_settlement");
  } else {
    const record = signal.value;
    if (record.status === "done") {
      const view = await runtime.context(task.state.checkpoint.childId as never, context);
      result = { status: "answered", answer: answerText(view.messages) };
    } else {
      const gateIndex = await runtime.snapshot(GateIndexDoc, context);
      const gates: GateRecord[] = [];
      for (const key of gateIndex?.keys ?? []) {
        const gate = await runtime.snapshot(GateDoc, key, context);
        if (
          gate !== undefined &&
          gate.runId === task.input.gateRunId &&
          (gate.childRunIds ?? []).includes(task.input.runId)
        ) {
          gates.push(gate);
        }
      }
      const last = gates.reduce<GateRecord | undefined>(
        (latest, gate) =>
          latest === undefined || gate.requestedAt >= latest.requestedAt ? gate : latest,
        undefined,
      );
      result =
        last?.status === "denied" ? { status: "denied" } : failed(record.reason ?? "unanswered");
    }
  }
  await runtime.commit(
    () =>
      result.status === "failed"
        ? {
            status: "terminal",
            outcome: {
              status: "failed",
              error: { message: result.diagnostic },
              result,
            },
          }
        : { status: "terminal", outcome: { status: "completed", result } },
    context,
  );
};

export const createRunTask = (admission: AdmissionHost, skills: SkillsService) =>
  defineTask<RunInput, RunState, RunResult, RunHooks>({
    name: "delegates.run",
    version: 1,
    initial: (input) => ({ phase: "bind", input }),
    phases: {
      bind: (task, runtime, context) => bind(task, runtime, context, admission, skills),
      submit,
      settle,
    },
    abort: async (_task, runtime, context) =>
      runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "aborted", reason: "stopped", result: { status: "stopped" } },
        }),
        context,
      ),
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
  attempts.reduce((highest, entry) => Math.max(highest, entry.attempt), 0) + 1;

const isReusable = (task: TaskRecord<unknown, unknown, unknown> | undefined): boolean =>
  task !== undefined && task.state.status !== "terminal";

/**
 * Reuses an unfinished run for the same identity; otherwise returns the next attempt. A terminal
 * run, failed included, never shadows a retry.
 */
export const claimLaunch = async (
  tx: Tx,
  identity: {
    readonly requestId: string;
    readonly definition: string;
    readonly lane: string;
    readonly seed: RunDocSeed & JsonObject;
  },
): Promise<LaunchClaim> => {
  const index = await tx.doc(LaunchIndexDoc, identity.requestId, {
    requestId: identity.requestId,
  });
  for (const entry of [...index.attempts].reverse()) {
    const doc = await tx.doc(RunDoc, entry.runId, identity.seed);
    if (doc.taskId === null) continue;
    const task = await tx.task(doc.taskId as never);
    if (isReusable(task)) {
      return { runId: entry.runId, attempt: entry.attempt, reuseTaskId: doc.taskId };
    }
    if (task !== undefined && task.state.status === "terminal") break;
  }
  const attempt = nextAttempt(index.attempts);
  const runId = `${identity.requestId}#${attempt}`;
  index.attempts.push({ runId, attempt });
  return { runId, attempt };
};

/** The configuration the run task needs; kept beside the definitions for one import. */
export type RunConfig = Pick<DelegatesConfig, "maxTurns"> & { readonly cwd?: string };

export type { TaskRecord };
