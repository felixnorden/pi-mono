import { Effect, Fiber, Match, Queue, Ref, Schema, Stream } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CommitPublication, TaskRecord } from "@earendil-works/pi-durable";
import type { TaskState } from "@earendil-works/pi-durable";
import { RunDoc, runResultOf, type RunInput, type RunResult } from "../domain/run-records.ts";
import { fillHost } from "../domain/orchestration/launch.ts";
import { waitForRun, type WaitOutcome } from "../domain/orchestration/run-wait.ts";
import { isTerminalLifecycle } from "../control/schema.ts";
import { taskId as toTaskId } from "../domain/ids.ts";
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

/**
 * The state a run publishes when its task ended without a commit to carry it: a task
 * that faults at submission writes its record and nothing else, so the row would stay
 * `running` and the host's wait would never return.
 */
/** A read of the task record after the run ended: a closed invocation is not a failure. */
class TaskReadFailed extends Schema.TaggedError<TaskReadFailed, { readonly detail: string }>()(
  "TaskReadFailed",
  { detail: Schema.String },
) {}

/** The task record as this run reads it: the input it committed, the result it holds. */
type RunTaskRecord = TaskRecord<RunInput, unknown, RunResult>;

export const terminalPublishOf = (
  task: RunTaskRecord | undefined,
):
  | { readonly status: RunLifecycle; readonly outcome?: RunResult; readonly diagnostic?: string }
  | undefined => {
  if (task?.state.status !== "terminal") return undefined;
  return { status: lifecycleOf(task.state, false), ...terminalOf(task) };
};

/** A long enough wait that only the run's own settlement ends it. */
export const CHILD_WAIT_MS = 86_400_000;

/**
 * The lifecycle one task state names. A wait is `parked` only when the same commit
 * published a gate or a request: the harness also sleeps on the submissions it owns,
 * and calling that a park tore the child down in the middle of a model turn.
 */
export const lifecycleOf = (state: TaskState<unknown, RunResult>, park: boolean): RunLifecycle =>
  Match.value(state).pipe(
    Match.discriminators("status")({
      pending: () => "running",
      running: () => "running",
      completing: () => "running",
      waiting: () => (park ? "parked" : "running"),
      sleeping: () => (park ? "parked" : "running"),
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
    return change.value as unknown as RunTaskRecord;
  }
  return undefined;
};

/**
 * The input a child commits for its own run: the frame's plan, with the host's model
 * filled into the definition exactly as a host launch fills it. Exported so a test can
 * pin the model: without it the harness settles `no_model` and no child ever answers.
 */
export const openingInput = (frame: BootstrapFrame, runId: string): RunInput => {
  const host = {
    model: { provider: frame.provider.provider, modelId: frame.provider.model },
    thinkingLevel: frame.plan.definition.thinkingLevel ?? "off",
  } as const;
  // The host fills a definition's model before a launch; the child must fill its own
  // copy the same way, or the harness settles `no_model` with no model at all.
  const definition = fillHost(frame.plan.definition, host);
  return {
    runId,
    gateRunId: runId,
    requestId: runId,
    attempt: 1,
    definition,
    task: frame.plan.prompt,
    host,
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
    // The observation comes first: a task that faults in its first milliseconds
    // publishes the commit that says so before any subscriber added afterwards sees it.
    const queue = yield* Queue.unbounded<CommitPublication>();
    const published = yield* Ref.make(false);
    const observation = runtime.harness.observeCommits({
      advance: (publication) => {
        Queue.offerUnsafe(queue, publication);
      },
      end: () => {},
    });
    const taskId = yield* openRun(frame, runtime);
    const status = yield* Ref.make<RunLifecycle>("running");
    const consumer = yield* Effect.forkChild(
      Stream.fromQueue(queue).pipe(
        Stream.runForEach((publication) =>
          Effect.gen(function* () {
            const task = taskChangeOf(publication, taskId);
            const at = runtime.now();
            // The park facts come first: they are what makes a wait a park.
            const facts = yield* parkedFacts(publication, runId, at);
            const parked = facts.length > 0;
            if (task !== undefined) {
              const lifecycle = lifecycleOf(task.state, parked);
              yield* Ref.set(status, lifecycle);
              if (isTerminalLifecycle(lifecycle)) yield* Ref.set(published, true);
            }
            const current = yield* Ref.get(status);
            // The child's feed numbers its own stream: a commit's own sequence is the
            // store's, and using it here would interleave two counters and leave the
            // supervisor's fold with gaps the moment the run task starts publishing.
            // The supervisor folds the terminal state and reaps, closing this link in
            // the same breath; that end is the run's end, not a failure.
            const sequence = yield* feed.publishTerminal(current, terminalOf(task)).pipe(
              Effect.catchTags({
                FeedFull: (error) => Effect.die(error),
                LinkClosed: () => Effect.succeed(0),
              }),
            );
            // The park fact shares the state's sequence: the fold folds it in the same
            // position, so the supervisor can answer for a run whose child has exited.
            for (const fact of facts) {
              yield* feed.publish({ ...fact, sequence }).pipe(
                Effect.catchTags({
                  FeedFull: (error) => Effect.die(error),
                  LinkClosed: () => Effect.void,
                }),
              );
            }
          }),
        ),
      ),
    );
    const outcome = yield* Effect.promise(() =>
      waitForRun({ runtime, timers: runtime.timers }, { runId, taskId, waitMs: CHILD_WAIT_MS }),
    );
    // Detaching after the invocation ended throws; the observation is over either way.
    yield* Effect.try({
      try: () => observation.detach(),
      catch: () => TaskReadFailed.make({ detail: "the observation had already ended" }),
    }).pipe(Effect.orElseSucceed(() => undefined));
    yield* Fiber.interrupt(consumer);
    // A terminal state the consumer never published still needs to reach the plane:
    // it stops the heartbeat and it is what the host's wait reads.
    if (!(yield* Ref.get(published))) {
      // A settled run's invocation may already have ended, and a read that rejects
      // then is not a failure: the consumer published the state this fallback covers.
      const read = Effect.tryPromise({
        try: () => runtime.harness.getTask(toTaskId(taskId), BACKGROUND_CONTEXT),
        catch: (cause) => TaskReadFailed.make({ detail: String(cause) }),
      });
      const record = yield* read.pipe(Effect.orElseSucceed(() => undefined));
      const final = terminalPublishOf(record as unknown as RunTaskRecord | undefined);
      if (final !== undefined) {
        const fact = {
          ...(final.outcome === undefined ? {} : { outcome: final.outcome }),
          ...(final.diagnostic === undefined ? {} : { diagnostic: final.diagnostic }),
        };
        yield* feed.publishTerminal(final.status, fact).pipe(
          // The supervisor reaps a settled run and drops the link; a terminal state it
          // already folded is not a crash, so a healthy run does not exit non-zero.
          Effect.catchTags({
            FeedFull: (error) => Effect.die(error),
            LinkClosed: () => Effect.void,
          }),
        );
      }
    }
    return { runId, taskId, outcome };
  }).pipe(Effect.scoped);
