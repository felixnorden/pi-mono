import { Effect, Fiber, Match, Queue, Ref, Stream } from "effect";
import type { CommitPublication, TaskRecord } from "@earendil-works/pi-durable";
import type { TaskState } from "@earendil-works/pi-durable";
import { RunDoc, runResultOf, type RunInput, type RunResult } from "../domain/run-records.ts";
import { waitForRun, type WaitOutcome } from "../domain/orchestration/run-wait.ts";
import type { RunLifecycle } from "../control/schema.ts";
import type { BootstrapFrame } from "../transport/contract.ts";
import { CommitService } from "../runtime/commit.ts";
import { operationContext } from "../runtime/context.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { ChildFeed } from "./feed.ts";
import { parkedFacts } from "./parked.ts";

/**
 * The child's run: commit the run task under the id the supervisor claimed,
 * execute it with the child's own harness, publish what it commits, and wait
 * for the run to park or settle. Nothing here reads the control plane; the
 * supervisor owns those rows.
 */

/** The child's one run: the claimed id, the task it committed, and how the wait ended. */
export interface ChildRun {
  readonly runId: string;
  readonly taskId: number;
  readonly outcome: WaitOutcome;
}

/** A long enough wait that only the run's own settlement ends it. */
export const CHILD_WAIT_MS = 86_400_000;

const lifecycleOf = (state: TaskState<unknown, RunResult>): RunLifecycle =>
  Match.value(state).pipe(
    Match.discriminators("status")({
      pending: () => "running",
      running: () => "running",
      completing: () => "running",
      waiting: () => "parked",
      sleeping: () => "parked",
      terminal: (terminal) =>
        Match.value(terminal.outcome).pipe(
          Match.discriminators("status")({
            completed: (outcome) => (outcome.result as RunResult | undefined)?.status ?? "answered",
            failed: () => "failed",
            aborted: () => "stopped",
            faulted: () => "failed",
            orphaned: () => "failed",
          }),
          Match.exhaustive,
        ),
    }),
    Match.exhaustive,
  ) as RunLifecycle;

/** The terminal fact a commit carries: its result, or the fault's message. */
const terminalOf = (
  task: TaskRecord<RunInput, unknown, RunResult> | undefined,
): { readonly outcome?: RunResult; readonly diagnostic?: string } => {
  if (task?.state.status !== "terminal") return {};
  const outcome = task.state.outcome;
  if (outcome.status === "completed" || outcome.status === "aborted") {
    const result = runResultOf(outcome.result);
    return result === undefined ? {} : { outcome: result };
  }
  return {
    diagnostic: outcome.status === "orphaned" ? outcome.reason : outcome.error.message,
  };
};

const taskChangeOf = (
  publication: CommitPublication,
  taskId: number,
): TaskRecord<RunInput, unknown, RunResult> | undefined => {
  for (const change of publication.changes) {
    if (change.type !== "task") continue;
    if (change.value.id !== taskId) continue;
    return change.value as unknown as TaskRecord<RunInput, unknown, RunResult>;
  }
  return undefined;
};

const openingInput = (frame: BootstrapFrame, runId: string): RunInput => {
  const definition = frame.plan.definition;
  return {
    runId,
    gateRunId: runId,
    requestId: runId,
    attempt: 1,
    definition,
    task: frame.plan.prompt,
    host: {
      model: { provider: frame.provider.provider, modelId: frame.provider.model },
      thinkingLevel: definition.thinkingLevel ?? "off",
    },
    lane: "default",
    maxTurns: frame.plan.maxTurns,
    submissionKey: `${runId}:task`,
  };
};

/** The child commits its own task and run document, under the supervisor's run id. */
export const openRun = (
  frame: BootstrapFrame,
  runtime: SessionRuntime,
): Effect.Effect<number, never, CommitService> =>
  Effect.gen(function* () {
    const commits = yield* CommitService;
    const runId = frame.plan.toolkit.runId;
    const input = openingInput(frame, runId);
    return yield* commits.commit(
      (change, context, options) => runtime.harness.commit(change, context, options),
      operationContext(),
      Effect.fnUntraced(function* (tx) {
        const taskId = yield* tx.createTask(runtime.tasks.run, input, {
          ownership: { kind: "conversation" },
          conversationId: runtime.root.id,
        });
        const doc = yield* tx.doc(RunDoc, runId, {
          definition: frame.plan.definition.name,
          lane: "default",
          mode: "single",
          execution: "wait",
        });
        doc.requestedAgent = frame.plan.definition.name;
        doc.task = frame.plan.prompt;
        doc.requestId = runId;
        doc.attempt = 1;
        doc.taskId = taskId;
        doc.gateRunId = runId;
        doc.maxTurns = frame.plan.maxTurns;
        return taskId;
      }),
    );
  }).pipe(Effect.orDie);

/**
 * Run one claimed launch to its park or settlement, publishing a `state`
 * record for every commit that changes the task. A commit that changes
 * nothing observable still advances no record: the state is the task's.
 */
export const runChild = (
  frame: BootstrapFrame,
  runtime: SessionRuntime,
  feed: ChildFeed,
): Effect.Effect<ChildRun, never, CommitService> =>
  Effect.gen(function* () {
    const runId = frame.plan.toolkit.runId;
    const taskId = yield* openRun(frame, runtime);
    const status = yield* Ref.make<RunLifecycle>("running");
    const queue = yield* Queue.unbounded<CommitPublication>();
    const observation = runtime.harness.observeCommits({
      advance: (publication) => {
        Queue.offerUnsafe(queue, publication);
      },
      end: () => {},
    });
    const consumer = yield* Effect.forkChild(
      Stream.fromQueue(queue).pipe(
        Stream.runForEach((publication) =>
          Effect.gen(function* () {
            const task = taskChangeOf(publication, taskId);
            if (task !== undefined) yield* Ref.set(status, lifecycleOf(task.state));
            const at = runtime.now();
            const current = yield* Ref.get(status);
            yield* feed
              .publish({
                kind: "state",
                runId,
                sequence: publication.seq,
                at,
                status: current,
                ...terminalOf(task),
              })
              .pipe(Effect.catchTag("FeedFull", (error) => Effect.die(error)));
            // The park fact shares the state's sequence: the fold folds it in the same
            // position, so the supervisor can answer for a run whose child has exited.
            const facts = yield* parkedFacts(publication, runId, at);
            for (const fact of facts) {
              yield* feed
                .publish(fact)
                .pipe(Effect.catchTag("FeedFull", (error) => Effect.die(error)));
            }
          }),
        ),
      ),
    );
    const outcome = yield* Effect.promise(() =>
      waitForRun({ runtime, timers: runtime.timers }, { runId, taskId, waitMs: CHILD_WAIT_MS }),
    );
    observation.detach();
    yield* Fiber.interrupt(consumer);
    return { runId, taskId, outcome };
  }).pipe(Effect.scoped);
