/* oxlint-disable effecttsgo/async-function -- the fanout's admit, settle and abort are TaskDefinition phases */
import {
  defineTask,
  type NextTaskState,
  type Task,
  type TaskOutcome,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Schema, Option } from "effect";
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
import { Execution } from "../failure.ts";
import { nullSettleSignal, recordResolution, type SettleSignal } from "../settlement.ts";
import { CommitService, type Committer } from "../../runtime/commit.ts";

export type FanoutPolicy = "failFast" | "allSettled";

export const FanoutRequest = Schema.Struct({
  kind: Schema.Literal("fanout"),
  lane: Schema.String,
  agents: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      /** This child's own budget; a request, definition or default value wins over nothing else. */
      maxTurns: Schema.optional(Schema.Finite),
    }),
  ),
  /** The budget for every child this request does not name one for. */
  maxTurns: Schema.optional(Schema.Finite),
  /** Absent: `allSettled`. */
  policy: Schema.optional(Schema.Literals(["failFast", "allSettled"])),
  /** Absent: `wait`. */
  execution: Schema.optional(Execution),
});
export type FanoutRequest = typeof FanoutRequest.Type;

export interface FanoutChild {
  readonly agent: string;
  readonly task: string;
  readonly definition: AgentDefinition;
  /** Resolved at the launch boundary, before the group input is built. */
  readonly maxTurns: number;
}

export const FanoutInputSchema = Schema.Struct({
  runId: Schema.String,
  lane: Schema.String,
  children: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      definition: AgentDefinitionSchema,
      /** The budget this child runs with, resolved by the launch. */
      maxTurns: Schema.Finite,
    }),
  ),
  host: HostDefaultsSchema,
  /** The group's fallback budget; each child's resolved value wins. */
  maxTurns: Schema.Finite,
  /** The launch kind; the group and every child document record it. */
  execution: Schema.optional(Execution),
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
  answeredChildren: Schema.Array(
    Schema.Struct({ child: Schema.Finite, taskId: Schema.Finite }),
  ).pipe(Schema.optional),
});
export type FanoutInput = typeof FanoutInputSchema.Type;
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

/** The runtime a phase receives: the fanout's own parameters, so the commit adapter can name it. */
type FanoutRuntime = TaskRuntime<FanoutInput, FanoutState, RunResult, FanoutHooks>;

/** Every state a phase commits; the seven commits below are the only ones a fanout writes. */
type FanoutNext = NextTaskState<FanoutState, RunResult>;

/**
 * The released task commit takes `(tx, current)` and resolves `void`, so it cannot be the
 * generic `Committer`: `CommitService.commit` reads its value from the callback's exit and
 * ignores the committer's own return value, so this adapter resolves `never`.
 */
const taskCommitter =
  (runtime: FanoutRuntime): Committer =>
  (change, context, options) => {
    // The task commit's callback answers with the task's own next state, which is the one
    // place the two shapes meet; the value `CommitService.commit` keeps is the exit.
    const committing = runtime.commit(
      (tx) => change(tx) as FanoutNext | undefined,
      context,
      options,
    );
    return committing.then(() => undefined as never);
  };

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
  const results = EffectArray.map(outcomes, resultOf);
  const answered = EffectArray.filter(results, (result) => result?.status === "answered").length;
  const failedAt = Option.getOrElse(
    EffectArray.findFirstIndex(
      results,
      (result) => result === undefined || result.status === "failed",
    ),
    () => -1,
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
  if (EffectArray.some(results, (result) => result?.status === "denied"))
    return { status: "denied" };
  if (EffectArray.some(results, (result) => result?.status === "stopped"))
    return { status: "stopped" };
  return { status: "answered", answer: `${answered} children answered` };
};

/** The seed for a group document; the claim already created it, so the seed is ignored. */
const groupSeed = (lane: string) => ({ definition: "fanout", lane });

export const createFanoutTask = (
  host: AdmissionHost,
  runTask: Task<RunInput, RunState, RunResult, FanoutHooks>,
  /** The commit service, read at commit time: the phase runs before the graph is asked for it. */
  commitService: () => CommitService["Service"],
  /** The in-process settle signal: the group is a run, so its end is announced too. */
  settleSignal: SettleSignal = nullSettleSignal,
) =>
  defineTask<FanoutInput, FanoutState, RunResult, FanoutHooks>({
    name: "delegates.fanout",
    version: 1,
    initial: (input) => {
      const childTaskIds: (number | null)[] = EffectArray.map(input.children, () => null);
      const childRunIds: string[] = EffectArray.map(input.children, () => "");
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

        if (
          input.policy === "failFast" &&
          EffectArray.some(state.childTaskIds, (id) => id !== null)
        ) {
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
              EffectArray.map(state.childTaskIds, (childId, index) =>
                index === failedAt || childId === null
                  ? Promise.resolve()
                  : runtime.abortOwned(toTaskId(childId), context),
              ),
            );
            const childTaskIds = EffectArray.filter(
              state.childTaskIds,
              (id): id is number => id !== null,
            );
            const settled = await runtime.outcomes(
              EffectArray.map(childTaskIds, toTaskId),
              context,
            );
            const result = aggregate(input, settled);
            const commit = commitService();
            await Effect.runPromise(
              commit.commit(
                taskCommitter(runtime),
                context,
                Effect.fnUntraced(function* (tx) {
                  const doc = yield* tx.doc(RunDoc, input.runId, groupSeed(input.lane));
                  recordResolution(doc, result.status);
                  const nextState: FanoutNext = {
                    status: "terminal",
                    outcome: { status: "completed", result },
                  };
                  return nextState;
                }),
              ),
            );
            settleSignal.emit({ runId: input.runId });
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
            const advancing: FanoutNext = {
              status: "running",
              checkpoint: { ...state, admitted: next, phase: "settle" },
            };
            const commit = commitService();
            await Effect.runPromise(
              commit.commit(taskCommitter(runtime), context, () => Effect.succeed(advancing)),
            );
            return;
          }
          const wait: FanoutNext = {
            status: "sleeping",
            until: runtime.now() + host.pollMs,
            checkpoint: { ...state, admitted: next },
          };
          const commit = commitService();
          await Effect.runPromise(
            commit.commit(taskCommitter(runtime), context, () => Effect.succeed(wait)),
          );
          return;
        }

        const commit = commitService();
        await Effect.runPromise(
          commit.commit(
            taskCommitter(runtime),
            context,
            Effect.fnUntraced(function* (tx) {
              const childTaskIds = [...state.childTaskIds];
              const childRunIds = [...state.childRunIds];
              const parentDoc =
                input.parentRunId === undefined
                  ? undefined
                  : yield* tx.doc(RunDoc, input.parentRunId, {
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
                  maxTurns: child.maxTurns,
                  submissionKey: `${input.submissionKeyPrefix ?? input.runId}:child:${index}:task`,
                };
                const taskId = yield* tx.createTask(runTask, childInput, {
                  ownership: { kind: "task", taskId: runtime.taskId },
                  conversationId: runtime.conversationId,
                });
                const doc = yield* tx.doc(RunDoc, runId, {
                  definition: child.definition.name,
                  lane: input.lane,
                  ...(input.execution === undefined ? {} : { execution: input.execution }),
                  // A session-level group is the child's parent too: the notice marks it that way.
                  parentRunId: input.parentRunId ?? input.runId,
                });
                doc.requestedAgent = child.agent;
                doc.task = child.task;
                doc.requestId = runId;
                doc.maxTurns = childInput.maxTurns;
                doc.attempt = 1;
                doc.taskId = taskId;
                doc.gateRunId = input.parentRunId ?? input.runId;
                if (parentDoc !== undefined && !parentDoc.childRunIds.includes(runId)) {
                  parentDoc.childRunIds.push(runId);
                }
                childTaskIds[index] = taskId;
                childRunIds[index] = runId;
              }
              const doc = yield* tx.doc(RunDoc, input.runId, {
                definition: input.children[0]?.definition.name ?? "fanout",
                lane: input.lane,
              });
              doc.gateRunId = input.parentRunId ?? input.runId;
              doc.childRunIds = EffectArray.filter(childRunIds, (runId) => runId.length > 0);
              const nextState: FanoutNext = {
                status: "waiting",
                on: EffectArray.flatMap(toCreate, (index) => {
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
              return nextState;
            }),
          ),
        );
      },
      settle: async (task, runtime, context) => {
        const state = task.state.checkpoint;
        const childTaskIds = EffectArray.filter(
          state.childTaskIds,
          (id): id is number => id !== null,
        );
        const outcomes = await runtime.outcomes(EffectArray.map(childTaskIds, toTaskId), context);
        if (task.input.review) {
          const rows = EffectArray.map(outcomes, (outcome, child) => {
            const result = resultOf(outcome);
            return reviewRow({
              child,
              runId: state.childRunIds[child] ?? `child-${child}`,
              answer: result?.status === "answered" ? result.answer : null,
              ...(result?.status === "failed" ? { failure: result.diagnostic } : {}),
            });
          });
          const record = reviewRecord(task.input.runId, rows);
          const commit = commitService();
          await Effect.runPromise(
            commit.commit(
              taskCommitter(runtime),
              context,
              Effect.fnUntraced(function* (tx) {
                const doc = yield* tx.doc(ReviewDoc, task.input.runId, {
                  runId: task.input.runId,
                });
                doc.reviewers = [...record.reviewers];
                doc.aggregate = record.aggregate;
                const run = yield* tx.doc(RunDoc, task.input.runId, groupSeed(task.input.lane));
                recordResolution(run, "answered");
                const nextState: FanoutNext = {
                  status: "terminal",
                  outcome: {
                    status: "completed",
                    result: { status: "answered", answer: record.aggregate },
                  },
                };
                return nextState;
              }),
            ),
          );
          settleSignal.emit({ runId: task.input.runId });
          return;
        }
        const result = aggregate(task.input, outcomes);
        const commit = commitService();
        await Effect.runPromise(
          commit.commit(
            taskCommitter(runtime),
            context,
            Effect.fnUntraced(function* (tx) {
              const doc = yield* tx.doc(RunDoc, task.input.runId, groupSeed(task.input.lane));
              recordResolution(doc, result.status);
              const nextState: FanoutNext = {
                status: "terminal",
                outcome: { status: "completed", result },
              };
              return nextState;
            }),
          ),
        );
        settleSignal.emit({ runId: task.input.runId });
      },
    },
    abort: async (task, runtime, context) => {
      const commit = commitService();
      await Effect.runPromise(
        commit.commit(
          taskCommitter(runtime),
          context,
          Effect.fnUntraced(function* (tx) {
            const doc = yield* tx.doc(RunDoc, task.input.runId, groupSeed(task.input.lane));
            recordResolution(doc, "stopped");
            const nextState: FanoutNext = {
              status: "terminal",
              outcome: { status: "aborted", reason: "stopped", result: { status: "stopped" } },
            };
            return nextState;
          }),
        ),
      );
      settleSignal.emit({ runId: task.input.runId });
    },
  });

/** A fanout document's seed; used where only a definition name is known. */
export const fanoutDocSeed = (definition: string, lane: string) => ({ definition, lane });
