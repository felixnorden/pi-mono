import { Array as EffectArray, Duration, Effect, PubSub, Ref, Schema, Stream } from "effect";
import { isTerminalLifecycle, type RunLifecycle } from "../control/schema.ts";
import type { RunResult } from "../domain/run-records.ts";
import type { ChildLink, LinkClosed } from "../runtime/link.ts";
import type { LogSink } from "../runtime/log.ts";
import type { PublishedRecord } from "../transport/contract.ts";

/**
 * The child's outward channel: one ordered record per commit, published as a
 * batch on the link. The buffer is the replay source a reconnecting supervisor
 * reads from; the link is the live one.
 */
export interface ChildFeed {
  /** Publish the first state: the supervisor's fold of it is readiness. */
  readonly publishState: (status: RunLifecycle) => Effect.Effect<void, LinkClosed | FeedFull>;
  /**
   * A terminal state with the fact the run ended on. The task's own record holds the
   * outcome or fault text, so a run whose task ended without a commit publishes it
   * here instead of leaving the row `running` for the supervisor's whole lifetime.
   */
  readonly publishTerminal: (
    status: RunLifecycle,
    fact: { readonly outcome?: RunResult; readonly diagnostic?: string },
  ) => Effect.Effect<number, LinkClosed | FeedFull>;
  /** Publish that a control message was applied; the row is idempotent by request id. */
  readonly publishControlApplied: (
    controlId: number,
    requestId: string,
  ) => Effect.Effect<void, LinkClosed | FeedFull>;
  /** Publish one store commit's record; the order is the commit order. */
  readonly publish: (record: PublishedRecord) => Effect.Effect<void, LinkClosed | FeedFull>;
  /** Publish a heartbeat every `intervalMs` on the Clock while the run is live. */
  readonly heartbeat: (intervalMs: number) => Effect.Effect<void, LinkClosed | FeedFull>;
  /** Replay buffered records after `from`, then follow the live ones. */
  readonly stream: (from: number) => Stream.Stream<PublishedRecord>;
}

/** The feed's buffer is full: refuse rather than drop or reorder a record. */
export class FeedFull extends Schema.TaggedError<FeedFull, { readonly sequence: number }>()(
  "FeedFull",
  { sequence: Schema.Finite },
) {}

/** The default buffer depth matches the config default until the child reads config. */
export const DEFAULT_FEED_DEPTH = 512;

export const makeFeed = (options: {
  readonly link: ChildLink["Service"];
  readonly runId: string;
  readonly token: string;
  readonly now: () => number;
  readonly feedDepth?: number;
  readonly log?: LogSink;
}): Effect.Effect<ChildFeed> =>
  Effect.gen(function* () {
    const sequence = yield* Ref.make(0);
    const buffer = yield* Ref.make<readonly PublishedRecord[]>([]);
    /** A heartbeat is the only liveness signal, and a terminal state ends it. */
    const alive = yield* Ref.make(true);
    const live = yield* PubSub.unbounded<PublishedRecord>();
    const depth = options.feedDepth ?? DEFAULT_FEED_DEPTH;

    const publish = Effect.fn("ChildFeed.publish")(function* (record: PublishedRecord) {
      const buffered = yield* Ref.get(buffer);
      if (buffered.length >= depth) {
        options.log?.write("warn", "feed.full", { sequence: record.sequence });
        return yield* FeedFull.make({ sequence: record.sequence });
      }
      yield* Ref.update(buffer, (rows) => [...rows, record]);
      if (record.kind === "state" && isTerminalLifecycle(record.status)) {
        yield* Ref.set(alive, false);
      }
      yield* PubSub.publish(live, record);
      yield* options.link.publish({
        runId: options.runId,
        token: options.token,
        records: [record],
      });
    });

    const publishRecord = (record: PublishedRecord) =>
      publish(record).pipe(Effect.mapError((error) => error));

    const publishState = Effect.fn("ChildFeed.publishState")(function* (status: RunLifecycle) {
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* publishRecord({
        kind: "state",
        runId: options.runId,
        sequence: next,
        at: options.now(),
        status,
      });
    });

    const publishTerminal = Effect.fn("ChildFeed.publishTerminal")(function* (
      status: RunLifecycle,
      fact: { readonly outcome?: RunResult; readonly diagnostic?: string },
    ) {
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* publishRecord({
        kind: "state",
        runId: options.runId,
        sequence: next,
        at: options.now(),
        status,
        ...fact,
      });
      return next;
    });

    const publishControlApplied = Effect.fn("ChildFeed.publishControlApplied")(function* (
      controlId: number,
      requestId: string,
    ) {
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* publishRecord({
        kind: "controlApplied",
        runId: options.runId,
        sequence: next,
        at: options.now(),
        controlId,
        requestId,
      });
    });

    const beat = Effect.gen(function* () {
      if (!(yield* Ref.get(alive))) return;
      const next = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* publishRecord({
        kind: "heartbeat",
        runId: options.runId,
        sequence: next,
        at: options.now(),
      });
    });

    const heartbeat = Effect.fn("ChildFeed.heartbeat")(function* (intervalMs: number) {
      while (yield* Ref.get(alive)) {
        yield* Effect.sleep(Duration.millis(intervalMs));
        yield* beat;
      }
    });

    const stream = (from: number): Stream.Stream<PublishedRecord> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(live);
          const rows = yield* Ref.get(buffer);
          const replayed = EffectArray.filter(rows, (row) => row.sequence > from);
          const last = replayed.at(-1)?.sequence ?? from;
          return Stream.concat(
            Stream.fromIterable(replayed),
            Stream.fromSubscription(subscription).pipe(Stream.filter((row) => row.sequence > last)),
          );
        }),
      );

    return { publishState, publishTerminal, publishControlApplied, publish, heartbeat, stream };
  });
