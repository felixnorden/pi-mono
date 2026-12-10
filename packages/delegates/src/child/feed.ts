import { Effect, Ref } from "effect";
import type { RunLifecycle } from "../control/schema.ts";
import type { ChildLink, LinkClosed } from "../runtime/link.ts";

/**
 * The child's outward channel: one ordered record per commit, published as a
 * batch on the link. Slice 1a publishes the first state record; the store's
 * commit feed and the heartbeat land in later slices.
 */
export interface ChildFeed {
  /** Publish the first state: the supervisor's fold of it is readiness. */
  readonly publishState: (status: RunLifecycle) => Effect.Effect<void, LinkClosed>;
  /** Publish that a control message was applied; the row is idempotent by request id. */
  readonly publishControlApplied: (
    controlId: number,
    requestId: string,
  ) => Effect.Effect<void, LinkClosed>;
  /** Replay feed records after the supervisor's cursor; empty until the store feed lands. */
  readonly replay: (from: number) => Effect.Effect<void>;
}

export const makeFeed = (options: {
  readonly link: ChildLink["Service"];
  readonly runId: string;
  readonly token: string;
  readonly now: () => number;
}): Effect.Effect<ChildFeed> =>
  Effect.gen(function* () {
    const sequence = yield* Ref.make(0);

    const publishState = Effect.fn("ChildFeed.publishState")(function* (status: RunLifecycle) {
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* options.link.publish({
        runId: options.runId,
        token: options.token,
        records: [
          {
            kind: "state",
            runId: options.runId,
            sequence: next,
            at: options.now(),
            status,
          },
        ],
      });
    });

    const publishControlApplied = Effect.fn("ChildFeed.publishControlApplied")(function* (
      controlId: number,
      requestId: string,
    ) {
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* options.link.publish({
        runId: options.runId,
        token: options.token,
        records: [
          {
            kind: "controlApplied",
            runId: options.runId,
            sequence: next,
            at: options.now(),
            controlId,
            requestId,
          },
        ],
      });
    });

    const replay = (_from: number): Effect.Effect<void> => Effect.void;

    return { publishState, publishControlApplied, replay };
  });
