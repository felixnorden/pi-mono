import { Option, Predicate, Result, Schema } from "effect";
import type { SessionRuntime } from "../../runtime/session.ts";
import { RunDoc, RunInputSchema, type RunInput } from "../run-records.ts";
import { FanoutInputSchema, type FanoutInput } from "./fanout.ts";
import { statusOf, viewRun, declaredSkills, type RunView } from "../view.ts";
import { resolverFor } from "../run-records.ts";
import { resolveStoredToolkit } from "../toolkit.ts";
import { AgentDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { decideGate } from "./gates.ts";
import { waitForTask } from "./run-wait.ts";
import { conversationId, taskId } from "../ids.ts";

export class RunNotFound extends Schema.TaggedError<
  RunNotFound,
  { readonly brand: unique symbol }
>()("RunNotFound", {
  message: Schema.String,
}) {}
export class RunNotRunning extends Schema.TaggedError<
  RunNotRunning,
  { readonly brand: unique symbol }
>()("RunNotRunning", {
  message: Schema.String,
}) {}
export class RunNotResumable extends Schema.TaggedError<
  RunNotResumable,
  { readonly brand: unique symbol }
>()("RunNotResumable", {
  message: Schema.String,
}) {}
export class InvalidControlRequest extends Schema.TaggedError<
  InvalidControlRequest,
  { readonly brand: unique symbol }
>()("InvalidControlRequest", { message: Schema.String }) {}

export const ControlRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("steer"),
    run: Schema.String,
    message: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("stop"), run: Schema.String }),
  Schema.Struct({ action: Schema.Literal("resume"), run: Schema.String }),
  Schema.Struct({
    action: Schema.Literals(["approve", "deny"]),
    run: Schema.String,
    gate: Schema.String,
    note: Schema.optional(Schema.String),
  }),
]);
export type ControlRequest = Schema.Schema.Type<typeof ControlRequest>;

const missingFieldFor = (input: unknown): string | undefined => {
  const record = Predicate.isObject(input) ? input : {};
  if (record.action === "steer" && typeof record.message !== "string") return "message";
  if (
    (record.action === "approve" || record.action === "deny") &&
    typeof record.gate !== "string"
  ) {
    return "gate";
  }
  if (typeof record.run !== "string") return "run";
  return undefined;
};

/** Decode at the boundary: a bad request names its action and the field it misses. */
export const decodeControl = (input: unknown): ControlRequest => {
  const decoded = Schema.decodeUnknownResult(ControlRequest)(input);
  if (Result.isSuccess(decoded)) return decoded.success;
  const record = Predicate.isObject(input) ? input : {};
  const action = typeof record.action === "string" ? record.action : "unknown";
  const missing = missingFieldFor(input);
  throw new InvalidControlRequest({
    message:
      `Control action "${action}" is invalid: ` +
      (missing === undefined ? "check its fields." : `${missing} is required.`),
  });
};

/**
 * `settle`: wait for the run to settle, as the tools do.
 * `commit`: return at the write — no settlement race, no settlement log, no post-write view read.
 */
export type ControlWait =
  | { readonly policy: "settle"; readonly waitMs: number }
  | { readonly policy: "commit" };

export interface ControlDeps {
  readonly runtime: SessionRuntime;
  readonly wait: ControlWait;
  readonly signal?: AbortSignal;
}

export interface GateOutcome {
  readonly gate: string;
  readonly decision: "approve" | "deny";
  readonly deliveredTaskIds: readonly number[];
  readonly endedTaskIds: readonly number[];
}

export interface ControlResult {
  /** Absent under the `commit` policy, which performs no post-write read. */
  readonly view?: RunView;
  readonly gate?: GateOutcome;
}

const load = async (request: ControlRequest, runtime: SessionRuntime) => {
  const doc = await runtime.snapshot(RunDoc, request.run);
  if (doc === undefined) {
    throw new RunNotFound({ message: `Run ${request.run} not found.` });
  }
  const taskNumber = doc.taskId;
  const task =
    taskNumber === null
      ? undefined
      : await runtime.run((context) => runtime.harness.getTask(taskId(taskNumber), context));
  return { doc, task };
};

const awaitSettled = async (runId: string, taskId: number, deps: ControlDeps): Promise<void> => {
  if (deps.wait.policy !== "settle") return;
  const outcome = await waitForTask(
    { runtime: deps.runtime, timers: deps.runtime.timers },
    {
      taskId,
      waitMs: deps.wait.waitMs,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    },
  );
  if (outcome !== "settled") {
    deps.runtime.log.write("info", `wait.${outcome}`, { runId });
  }
};

/** The settle policy's view; the commit policy performs no post-write read. */
const resultOf = async (
  runId: string,
  deps: ControlDeps,
  gate?: GateOutcome,
): Promise<ControlResult> => {
  const result: { view?: RunView; gate?: GateOutcome } = {};
  if (deps.wait.policy === "settle") result.view = await viewRun(runId, deps.runtime);
  if (gate !== undefined) result.gate = gate;
  return result;
};

const missingFor = async (
  runId: string,
  runtime: SessionRuntime,
): Promise<{ readonly missing: readonly string[]; readonly available: string }> => {
  const doc = await runtime.snapshot(RunDoc, runId);
  const childNumber = doc?.childConversationId;
  const agent =
    childNumber === null || childNumber === undefined
      ? undefined
      : await runtime.run((context) =>
          runtime.harness.snapshot(AgentDoc, conversationId(childNumber), context),
        );
  const resolved = resolveStoredToolkit(
    agent,
    resolverFor({
      registry: runtime.registry.snapshot(),
      skills: runtime.skills,
      presence: runtime.mcpPresence,
    }),
    await declaredSkills(runtime, doc?.childConversationId),
  );
  return {
    missing: resolved.missing,
    available:
      `extensions: ${resolved.available.extensions.join(", ") || "(none)"}; ` +
      `tools: ${resolved.available.tools.join(", ") || "(none)"}`,
  };
};

/** A refusal writes what no longer resolves; the list is append-only and never duplicated. */
const recordMissing = async (
  runId: string,
  doc: { readonly definition: string; readonly lane: string },
  missing: readonly string[],
  runtime: SessionRuntime,
): Promise<void> => {
  if (missing.length === 0) return;
  const seed = { definition: doc.definition, lane: doc.lane };
  await runtime.run((context) =>
    runtime.harness.commit(async (tx) => {
      const record = await tx.doc(RunDoc, runId, seed);
      for (const name of missing) {
        if (!record.diagnostics.includes(name)) record.diagnostics.push(name);
      }
    }, context),
  );
  runtime.log.write("warn", "control.missing_names", { runId, missing: missing.join(", ") });
};

/** Three user verbs over durable primitives. */
const unresumable = (run: string): RunNotResumable =>
  new RunNotResumable({ message: `Run ${run} has a stored input this version cannot resume.` });

/** Decode at the resume boundary: a stored input the current build cannot read is a refusal. */
export const decodeStoredInput = <A>(
  schema: Schema.ConstraintDecoder<A>,
  input: unknown,
  run: string,
): A => {
  const decoded = Schema.decodeUnknownOption(schema)(input);
  if (Option.isNone(decoded)) throw unresumable(run);
  return decoded.value;
};

export const control = async (input: unknown, deps: ControlDeps): Promise<ControlResult> => {
  const request = decodeControl(input);
  const { runtime } = deps;
  const { doc, task } = await load(request, runtime);
  const status = statusOf(task);

  if (request.action === "steer") {
    const missing = await missingFor(request.run, runtime);
    if (missing.missing.length > 0) {
      await recordMissing(request.run, doc, missing.missing, runtime);
      throw new RunNotRunning({
        message: `Run ${request.run} is missing ${missing.missing.join(", ")}; ${missing.available}.`,
      });
    }
    if (status !== "running" && status !== "waiting") {
      throw new RunNotRunning({
        message: `Run ${request.run} is ${status}, not running; nothing to steer.`,
      });
    }
    if (doc.childConversationId === null) {
      throw new RunNotRunning({
        message: `Run ${request.run} has no child conversation to steer.`,
      });
    }
    const childNumber = doc.childConversationId;
    const conversation = await runtime.run((context) =>
      runtime.harness.conversation(conversationId(childNumber), context),
    );
    if (conversation === undefined) {
      throw new RunNotRunning({
        message: `Run ${request.run}: child conversation is missing.`,
      });
    }
    await runtime.run((context) =>
      conversation.submit({ type: "input", content: request.message, whenBusy: "steer" }, context),
    );
    return resultOf(request.run, deps);
  }

  if (request.action === "stop") {
    if (doc.taskId !== null) {
      const ownTask = taskId(doc.taskId);
      await runtime.run((context) => runtime.harness.abortTask(ownTask, context));
      await awaitSettled(request.run, doc.taskId, deps);
    }
    return resultOf(request.run, deps);
  }

  if (request.action === "approve" || request.action === "deny") {
    const decided = await decideGate(
      {
        run: request.run,
        gate: request.gate,
        decision: request.action,
        ...(request.note === undefined ? {} : { note: request.note }),
      },
      runtime,
    );
    if (doc.taskId !== null) {
      await awaitSettled(request.run, doc.taskId, deps);
    }
    return resultOf(request.run, deps, {
      gate: request.gate,
      decision: request.action,
      deliveredTaskIds: decided.deliveredTaskIds,
      endedTaskIds: decided.endedTaskIds,
    });
  }

  if (doc.mode === "workflow") {
    throw new RunNotResumable({
      message:
        `Run ${request.run} is a workflow; a script cannot resume. ` +
        `Launch a new workflow to run it again.`,
    });
  }

  if (status !== "failed" && status !== "stopped") {
    throw new RunNotResumable({
      message: `Run ${request.run} is ${status}; only a failed or stopped run can resume.`,
    });
  }

  const missing = await missingFor(request.run, runtime);
  if (missing.missing.length > 0) {
    await recordMissing(request.run, doc, missing.missing, runtime);
    throw new RunNotResumable({
      message: `Run ${request.run} is missing ${missing.missing.join(", ")}; ${missing.available}.`,
    });
  }
  const previousTask = task;
  if (previousTask === undefined) {
    throw new RunNotResumable({
      message: `Run ${request.run} has no recorded input to resume.`,
    });
  }
  const previousTaskId = previousTask.id;
  const seed = { definition: doc.definition, lane: doc.lane };
  /** One commit creates the resumed task and points the run document at it. */
  const commitResumed = async (create: (tx: Tx) => Promise<TaskId>): Promise<number> =>
    runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const created = await create(tx);
        const run = await tx.doc(RunDoc, request.run, seed);
        run.taskId = created;
        return created;
      }, context),
    );
  let resumedTaskId: number;

  if (previousTask.kind === "delegates.fanout") {
    const previous = decodeStoredInput(FanoutInputSchema, previousTask.input, request.run);
    const answeredChildren: { child: number; taskId: number }[] = [];
    for (const [child, childRunId] of doc.childRunIds.entries()) {
      const childDoc = await runtime.snapshot(RunDoc, childRunId);
      if (childDoc?.taskId === null || childDoc?.taskId === undefined) continue;
      const childTaskNumber = childDoc.taskId;
      const childTask = await runtime.run((context) =>
        runtime.harness.getTask(taskId(childTaskNumber), context),
      );
      if (statusOf(childTask) === "answered") {
        answeredChildren.push({ child, taskId: childDoc.taskId });
      }
    }
    const resumed: FanoutInput = {
      ...previous,
      submissionKeyPrefix: `${request.run}:resume:${previousTaskId}`,
      ...(answeredChildren.length === 0 ? {} : { answeredChildren }),
    };
    resumedTaskId = await commitResumed((tx) =>
      tx.createTask(runtime.tasks.fanout, resumed, {
        ownership: { kind: "conversation" },
        conversationId: runtime.root.id,
      }),
    );
  } else {
    const previous = decodeStoredInput(RunInputSchema, previousTask.input, request.run);
    const resumed: RunInput = {
      ...previous,
      submissionKey: `${request.run}:resume:${previousTaskId}`,
    };
    resumedTaskId = await commitResumed((tx) =>
      tx.createTask(runtime.tasks.run, resumed, {
        ownership: { kind: "conversation" },
        conversationId: runtime.root.id,
      }),
    );
  }

  await awaitSettled(request.run, resumedTaskId, deps);
  return resultOf(request.run, deps);
};
