import { Effect, Match } from "effect";
import { decideGate } from "../domain/orchestration/gates.ts";
import { answerRequest, cancelRequests, declineRequest } from "../domain/orchestration/requests.ts";
import { RunDoc } from "../domain/run-records.ts";
import { conversationId, taskId } from "../domain/ids.ts";
import { CommitService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { ControlMessage } from "../transport/contract.ts";

/**
 * The one place a downward message changes the child's own store. The durable
 * park is the same one a local call writes; the supervisor only decides when it
 * ends. A message the run cannot use is a no-op: the applied record is still
 * published, so the supervisor's row advances.
 */

const steerRun = (
  runId: string,
  message: string,
  runtime: SessionRuntime,
): Effect.Effect<void, never, DurableHarness> =>
  Effect.gen(function* () {
    const harness = yield* DurableHarness;
    const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
    const child = doc?.childConversationId;
    if (child === null || child === undefined) return;
    const conversation = yield* Effect.orDie(harness.conversation(conversationId(child)));
    if (conversation === undefined) return;
    // The released submit keeps its own context: one crossing, as the wait loop crosses.
    yield* Effect.promise(() =>
      runtime.run((context) =>
        conversation.submit({ type: "input", content: message, whenBusy: "steer" }, context),
      ),
    );
  });

const stopRun = (
  runId: string,
  runtime: SessionRuntime,
): Effect.Effect<void, never, DurableHarness | CommitService> =>
  Effect.gen(function* () {
    const harness = yield* DurableHarness;
    const doc = yield* Effect.orDie(harness.snapshot(RunDoc, runId));
    const own = doc?.taskId;
    if (own !== null && own !== undefined) {
      yield* Effect.orDie(harness.abortTask(taskId(own)));
    }
    // The cancel hook and the sweep are idempotent; a parked `ask` ends with the run.
    yield* Effect.orDie(cancelRequests(runId, runtime));
  });

/** Apply one downward message to the child's store; the caller publishes the applied record. */
export const applyControl = (
  message: ControlMessage,
  runtime: SessionRuntime,
): Effect.Effect<void, never, DurableHarness | CommitService> =>
  Match.value(message).pipe(
    Match.discriminators("kind")({
      gate: (verb) =>
        decideGate({ run: verb.runId, gate: verb.gate, decision: verb.decision }, runtime).pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      answer: (verb) =>
        answerRequest(
          {
            run: verb.runId,
            request: verb.askId,
            answer: verb.answer,
            sessionId: runtime.sessionId,
          },
          runtime,
        ).pipe(Effect.orDie, Effect.asVoid),
      decline: (verb) =>
        declineRequest(
          { run: verb.runId, request: verb.askId, sessionId: runtime.sessionId },
          runtime,
        ).pipe(Effect.orDie, Effect.asVoid),
      steer: (verb) => steerRun(verb.runId, verb.message, runtime),
      pause: () => Effect.void,
      stop: (verb) => stopRun(verb.runId, runtime),
      // The settle delivery is Slice 4's; the record still advances.
      settle: () => Effect.void,
    }),
    Match.exhaustive,
  );
