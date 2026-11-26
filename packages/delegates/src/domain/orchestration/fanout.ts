import { defineTask, type Task, type TaskOutcome } from "@earendil-works/pi-durable";
import { Schema } from "effect";
import type { AgentDefinition } from "../definitions.ts";
import { AgentDefinition as AgentDefinitionSchema } from "../definitions.ts";
import { available, liveCounts, type AdmissionHost } from "./admission.ts";
import {
  RunDoc,
  HostDefaultsSchema,
  runResultOf,
  type RunInput,
  type RunResult,
  type RunState,
} from "../run-records.ts";
import { taskId as toTaskId } from "../ids.ts";
import { ReviewDoc, reviewRecord, reviewRow } from "./review.ts";

export type FanoutPolicy = "failFast" | "allSettled";

export const FanoutRequest = Schema.Struct({
  kind: Schema.Literal("fanout"),
  lane: Schema.String,
  agents: Schema.Array(Schema.Struct({ agent: Schema.String, task: Schema.String })),
  /** Absent: `allSettled`. */
  policy: Schema.optional(Schema.Literals(["failFast", "allSettled"])),
});
export type FanoutRequest = Schema.Schema.Type<typeof FanoutRequest>;

export interface FanoutChild {
  readonly agent: string;
  readonly task: string;
  readonly definition: AgentDefinition;
}

export const FanoutInputSchema = Schema.Struct({
  runId: Schema.String,
  lane: Schema.String,
  children: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      definition: AgentDefinitionSchema,
    }),
  ),
  host: HostDefaultsSchema,
  maxTurns: Schema.Finite,
  policy: Schema.Literals(["failFast", "allSettled"]),
  /** A review parses each child's answer into one disposition row. */
  review: Schema.Boolean,
  /**
   * The workflow run that nests this group: each child records it as `parentRunId`,
   * parks its approval gates under it, and is appended to its `childRunIds`.
   * Absent for a session-level group.
   */
  parentRunId: Schema.optional(Schema.String),
  /** The workflow definition name; seeds the parent document only if it is missing. */
  parentDefinition: Schema.optional(Schema.String),
  /** A resumed fanout uses fresh child submission keys while keeping the conversations. */
  submissionKeyPrefix: Schema.optional(Schema.String),
  /** A resumed fanout keeps these children's committed answers instead of replaying them. */
  answeredChildren: Schema.optional(
    Schema.Array(Schema.Struct({ child: Schema.Finite, taskId: Schema.Finite })),
  ),
});
export type FanoutInput = Schema.Schema.Type<typeof FanoutInputSchema>;
export type FanoutState =
  | {
      readonly phase: "admit";
      readonly input: FanoutInput;
      /** The next child index to create a task for. */
      readonly admitted: number;
      /** One entry per child index; null until its task exists. */
      readonly childTaskIds: readonly (number | null)[];
      /** One entry per child index; empty until its task exists. */
      readonly childRunIds: readonly string[];
    }
  | {
      readonly phase: "settle";
      readonly input: FanoutInput;
      /** The next child index to create a task for. */
      readonly admitted: number;
      /** One entry per child index; null until its task exists. */
      readonly childTaskIds: readonly (number | null)[];
      /** One entry per child index; empty until its task exists. */
      readonly childRunIds: readonly string[];
    };

export type FanoutHooks = Record<never, never>;

const resultOf = (outcome: TaskOutcome<unknown>): RunResult | undefined => {
  if (outcome.status === "completed" || outcome.status === "aborted") {
    return runResultOf(outcome.result);
  }
  if (outcome.status === "failed") {
    return (
      runResultOf(outcome.result) ?? {
        status: "failed",
        diagnostic: outcome.error.message,
      }
    );
  }
  return undefined;
};

const aggregate = (input: FanoutInput, outcomes: readonly TaskOutcome<unknown>[]): RunResult => {
  const results = outcomes.map(resultOf);
  const answered = results.filter((result) => result?.status === "answered").length;
  const failedAt = results.findIndex(
    (result) => result === undefined || result.status === "failed",
  );
  if (failedAt >= 0) {
    const result = results[failedAt];
    return {
      status: "failed",
      diagnostic:
        `child ${failedAt} (${input.children[failedAt]?.agent ?? "unknown"}) failed` +
        (result?.status === "failed" ? `: ${result.diagnostic}` : "."),
    };
  }
  if (results.some((result) => result?.status === "denied")) return { status: "denied" };
  if (results.some((result) => result?.status === "stopped")) return { status: "stopped" };
  return { status: "answered", answer: `${answered} children answered` };
};

export const createFanoutTask = (
  host: AdmissionHost,
  runTask: Task<RunInput, RunState, RunResult, FanoutHooks>,
) =>
  defineTask<FanoutInput, FanoutState, RunResult, FanoutHooks>({
    name: "delegates.fanout",
    version: 1,
    initial: (input) => {
      const childTaskIds: (number | null)[] = input.children.map(() => null);
      const childRunIds: string[] = input.children.map(() => "");
      for (const entry of input.answeredChildren ?? []) {
        childTaskIds[entry.child] = entry.taskId;
        childRunIds[entry.child] = `${input.runId}:child:${entry.child}`;
      }
      return { phase: "admit", input, admitted: 0, childTaskIds, childRunIds };
    },
    phases: {
      admit: async (task, runtime, context) => {
        const state = task.state.checkpoint;
        const input = task.input;

        if (input.policy === "failFast" && state.childTaskIds.some((id) => id !== null)) {
          let failedAt: number | undefined;
          for (const [index, childId] of state.childTaskIds.entries()) {
            if (childId === null) continue;
            const child = await runtime.getTask(toTaskId(childId), context);
            if (child?.state.status !== "terminal") continue;
            const result = resultOf(child.state.outcome);
            if (result !== undefined && result.status !== "answered") {
              failedAt = index;
              break;
            }
          }
          if (failedAt !== undefined) {
            await Promise.all(
              state.childTaskIds.map((childId, index) =>
                index === failedAt || childId === null
                  ? Promise.resolve()
                  : runtime.abortOwned(toTaskId(childId), context),
              ),
            );
            const childTaskIds = state.childTaskIds.filter((id): id is number => id !== null);
            const settled = await runtime.outcomes(childTaskIds.map(toTaskId), context);
            const result = aggregate(input, settled);
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result },
              }),
              context,
            );
            return;
          }
        }

        const inspection = await host.inspect();
        const ownedTasks = await runtime.ownedTasks(context);
        const counts = liveCounts(inspection, input.lane, { ownedTasks });
        const caps = host.caps();
        const room = available(
          caps.laneCap,
          counts.laneLive,
          caps.sessionCeiling,
          counts.sessionLive,
        );

        const toCreate: number[] = [];
        let next = state.admitted;
        for (; next < input.children.length && toCreate.length < room; next += 1) {
          if (state.childTaskIds[next] !== null) continue;
          toCreate.push(next);
        }
        while (next < input.children.length && state.childTaskIds[next] !== null) next += 1;

        if (toCreate.length === 0) {
          if (next >= input.children.length) {
            await runtime.commit(
              () => ({
                status: "running",
                checkpoint: { ...state, admitted: next, phase: "settle" },
              }),
              context,
            );
            return;
          }
          const wait = {
            status: "sleeping" as const,
            until: runtime.now() + host.pollMs,
            checkpoint: { ...state, admitted: next },
          };
          await runtime.commit(() => wait, context);
          return;
        }

        await runtime.commit(async (tx) => {
          const childTaskIds = [...state.childTaskIds];
          const childRunIds = [...state.childRunIds];
          const parentDoc =
            input.parentRunId === undefined
              ? undefined
              : await tx.doc(RunDoc, input.parentRunId, {
                  definition: input.parentDefinition ?? "workflow",
                  lane: input.lane,
                });
          for (const index of toCreate) {
            const child = input.children[index];
            if (child === undefined) continue;
            const runId = `${input.runId}:child:${index}`;
            const childInput: RunInput = {
              runId,
              gateRunId: input.parentRunId ?? input.runId,
              requestId: runId,
              attempt: 1,
              definition: child.definition,
              task: child.task,
              host: input.host,
              lane: input.lane,
              maxTurns: input.maxTurns,
              submissionKey: `${input.submissionKeyPrefix ?? input.runId}:child:${index}:task`,
            };
            const taskId = await tx.createTask(runTask, childInput, {
              ownership: { kind: "task", taskId: runtime.taskId },
              conversationId: runtime.conversationId,
            });
            const doc = await tx.doc(RunDoc, runId, {
              definition: child.definition.name,
              lane: input.lane,
              ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
            });
            doc.requestedAgent = child.agent;
            doc.task = child.task;
            doc.requestId = runId;
            doc.attempt = 1;
            doc.taskId = taskId;
            doc.gateRunId = input.parentRunId ?? input.runId;
            if (parentDoc !== undefined && !parentDoc.childRunIds.includes(runId)) {
              parentDoc.childRunIds.push(runId);
            }
            childTaskIds[index] = taskId;
            childRunIds[index] = runId;
          }
          const doc = await tx.doc(RunDoc, input.runId, {
            definition: input.children[0]?.definition.name ?? "fanout",
            lane: input.lane,
          });
          doc.gateRunId = input.parentRunId ?? input.runId;
          doc.childRunIds = childRunIds.filter((runId) => runId.length > 0);
          return {
            status: "waiting",
            on: toCreate.flatMap((index) => {
              const created = childTaskIds[index];
              return created === null || created === undefined ? [] : [toTaskId(created)];
            }),
            policy: input.policy,
            checkpoint: {
              ...state,
              admitted: next,
              childTaskIds,
              childRunIds,
            },
          };
        }, context);
      },
      settle: async (task, runtime, context) => {
        const state = task.state.checkpoint;
        const childTaskIds = state.childTaskIds.filter((id): id is number => id !== null);
        const outcomes = await runtime.outcomes(childTaskIds.map(toTaskId), context);
        if (task.input.review) {
          const rows = outcomes.map((outcome, child) => {
            const result = resultOf(outcome);
            return reviewRow({
              child,
              runId: state.childRunIds[child] ?? `child-${child}`,
              answer: result?.status === "answered" ? result.answer : null,
              ...(result?.status === "failed" ? { failure: result.diagnostic } : {}),
            });
          });
          const record = reviewRecord(task.input.runId, rows);
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ReviewDoc, task.input.runId, { runId: task.input.runId });
            doc.reviewers = [...record.reviewers];
            doc.aggregate = record.aggregate;
            return {
              status: "terminal" as const,
              outcome: {
                status: "completed" as const,
                result: { status: "answered", answer: record.aggregate },
              },
            };
          }, context);
          return;
        }
        const result = aggregate(task.input, outcomes);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result } }),
          context,
        );
      },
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

/** A fanout document's seed; used where only a definition name is known. */
export const fanoutDocSeed = (definition: string, lane: string) => ({ definition, lane });
