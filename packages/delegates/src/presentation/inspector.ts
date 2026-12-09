import type { JsonObject, TaskGraph } from "@earendil-works/pi-durable";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { GateDoc, gateKey, GateIndexDoc } from "../domain/orchestration/gates.ts";
import { RequestIndexDoc } from "../domain/orchestration/requests.ts";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { viewSession, type SessionView } from "../domain/view.ts";
import { errorFields, type LogFields } from "../runtime/log.ts";
import {
  observeFamilyDoc,
  observeSessionDoc,
  observeTaskGraph,
  type Detach,
  type DocEndKind,
  type DocSink,
  type ObservationSeam,
} from "../runtime/observe.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { RuntimeState } from "../runtime/session.ts";
import type { Timers } from "../runtime/clock.ts";
import { watchActivity as attachActivity, type RunActivity } from "./activity.ts";
import {
  emptySnapshot,
  InspectorSnapshot,
  InspectorSnapshotEquivalence,
  projectSnapshot,
} from "./snapshot.ts";

/** The owner's names for the addresses it attaches. */
export const RUN_INDEX_ADDRESS = "index:runs";
export const GATE_INDEX_ADDRESS = "index:gates";
export const REQUEST_INDEX_ADDRESS = "index:requests";
export const TASK_GRAPH_ADDRESS = "graph:tasks";
export const runAddress = (runId: string): string => `run:${runId}`;
export const liveAddress = (conversationId: number): string => `live:${conversationId}`;

/** One second: the only cadence left, and it buys rendered ages, not reads. */
export const REPAINT_INTERVAL_MS = 1_000;

export type InspectorEnd =
  | { readonly kind: "runtime-ended"; readonly reason?: string }
  | { readonly kind: "stopped" };

/** The single notice line; `undefined` when nothing may be written (a user shutdown). */
export const endNotice = (end: InspectorEnd): string | undefined =>
  end.kind === "runtime-ended"
    ? `delegates inspector ended: ${end.reason ?? "the session closed"}`
    : undefined;

/** A live row is one that can still change: terminal rows hold no attachment. */
export const isLiveStatus = (status: InspectorSnapshot["rows"][number]["status"]): boolean =>
  status === "queued" || status === "running" || status === "waiting";

/** Only two classes of arrival exist, and only one of them reads. */
type Signal =
  | { readonly kind: "doc" }
  | { readonly kind: "activity"; readonly runId: string; readonly activity: RunActivity };

/** A committed read failed; the layer refuses to build rather than observe a stale view. */
export class InspectorReadFailed extends Schema.TaggedError<
  InspectorReadFailed,
  { readonly brand: unique symbol }
>()("InspectorReadFailed", { cause: Schema.Defect() }) {}

/** An attachment failed; the row keeps its previous state and the run continues. */
export class InspectorAttachFailed extends Schema.TaggedError<
  InspectorAttachFailed,
  { readonly brand: unique symbol }
>()("InspectorAttachFailed", { address: Schema.String, cause: Schema.Defect() }) {}

/**
 * One field set per cause. A tagged failure keeps its text in the cause, and
 * `errorFields` reads only the message, so unwrap it before logging.
 */
const describeFailure = (cause: Cause.Cause<unknown>): LogFields => {
  const failure = Cause.squash(cause);
  return errorFields(
    Schema.is(InspectorReadFailed)(failure) || Schema.is(InspectorAttachFailed)(failure)
      ? failure.cause
      : failure,
  );
};

export interface InspectorDeps {
  readonly runtime: SessionRuntime;
  /** Defaults to the real seam; tests inject a recording double. */
  readonly observe?: ObservationSeam;
  /** Defaults to `runtime.now`. */
  readonly now?: () => number;
  /** Defaults to `runtime.timers`: the harness and the age clock share one source. */
  readonly timers?: Timers;
  /** Defaults to the committed read; tests inject a scripted view sequence. */
  readonly view?: () => Promise<SessionView>;
  /** Test seam: the fiber that awaits the end and runs `finish`, so a test can interrupt it mid-teardown. */
  readonly onEndFiber?: (fiber: Fiber.Fiber<void>) => void;
  /** Test seam: the consumer's interrupt completed inside `finish`. */
  readonly onConsumerInterrupted?: () => void;
}

const realSeam = (runtime: SessionRuntime): ObservationSeam => ({
  observeSessionDoc: (_address, token, sink) => observeSessionDoc(runtime, token, sink),
  observeFamilyDoc: (_address, token, key, sink) => observeFamilyDoc(runtime, token, key, sink),
  observeTaskGraph: (_address, sink) => observeTaskGraph(runtime, sink),
  watchActivity: (_address, conversationId, onActivity, onEnd) =>
    attachActivity(runtime, conversationId, onActivity, onEnd),
});

/** A lifecycle state as an end event; only `failing` and `closed` are ends. */
const endFor = (state: RuntimeState): InspectorEnd =>
  state.kind === "failing" || state.kind === "closed"
    ? {
        kind: "runtime-ended",
        ...(state.reason === undefined ? {} : { reason: state.reason }),
      }
    : { kind: "stopped" };

/** One interval through the package's single timer source; interrupting it clears the timer. */
const sleepFor = (timers: Timers, ms: number): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const handle = timers.setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => timers.clearTimeout(handle));
  });

/**
 * The single observation owner: one scoped Effect service per session
 * runtime. Every observation `advance` offers one signal to a
 * `Queue.sliding(1)`; one consumer folds it. A document signal performs one
 * committed read; an activity signal re-projects the cached view and reads
 * nothing. It never writes.
 */
export class Inspector extends Context.Service<
  Inspector,
  {
    /** The snapshot that is current now. */
    readonly snapshot: Effect.Effect<InspectorSnapshot>;
    /** The current snapshot, then one value per publication. */
    readonly changes: Stream.Stream<InspectorSnapshot>;
    /** One committed read, one projection, one reconciliation, one publication if the content moved. */
    readonly refresh: Effect.Effect<void>;
    /** Recompose from the cached view: no read, only a changed age publishes. */
    readonly repaint: Effect.Effect<void>;
    /** The single end event: a runtime end, or the owner's scope closing. */
    readonly end: Stream.Stream<InspectorEnd>;
  }
>()("@ftrdotdev/pi-delegates/presentation/inspector") {
  static readonly layer = (deps: InspectorDeps): Layer.Layer<Inspector, InspectorReadFailed> => {
    // The committed read crosses once, outside the layer's effect: a build has no
    // Effect context of its own to run it in.
    const defaultView = (): Promise<SessionView> =>
      Effect.runPromise(
        viewSession(deps.runtime).pipe(
          Effect.provideService(
            DurableHarness,
            DurableHarness.make(deps.runtime.harness, deps.runtime.bridge),
          ),
        ),
      );
    return Layer.effect(
      Inspector,
      Effect.gen(function* () {
        const pending = yield* Queue.sliding<Signal>(1);
        const current = yield* SubscriptionRef.make(emptySnapshot());
        const revision = yield* Ref.make(0);
        const viewRef = yield* Ref.make<SessionView | undefined>(undefined);
        const activity = yield* Ref.make<ReadonlyMap<string, RunActivity>>(new Map());
        const closed = yield* Ref.make(false);

        const observe = deps.observe ?? realSeam(deps.runtime);
        const readView = deps.view ?? defaultView;
        const now = deps.now ?? deps.runtime.now;
        const timers = deps.timers ?? deps.runtime.timers;
        const attached = new Map<string, Detach>();

        const offer = (signal: Signal): void => {
          Queue.offerUnsafe(pending, signal);
        };

        const logEnd = (address: string, kind: DocEndKind, reason?: string): void => {
          if (kind === "failed") {
            deps.runtime.log.write("warn", "inspector.observe_failed", {
              address,
              ...errorFields(reason ?? "the observation failed"),
            });
            return;
          }
          deps.runtime.log.write("info", "inspector.observe_ended", { address });
        };

        /** An end detaches the address and becomes one more document push. */
        const endAddress = (address: string, kind: DocEndKind, reason?: string): void => {
          const detach = attached.get(address);
          attached.delete(address);
          detach?.();
          logEnd(address, kind, reason);
          offer({ kind: "doc" });
        };

        const docSinkFor = <T>(address: string): DocSink<T> => ({
          advance: () => {
            offer({ kind: "doc" });
          },
          end: (kind, reason) => endAddress(address, kind, reason),
        });

        const targetsOf = (
          snapshot: InspectorSnapshot,
        ): Map<string, () => Promise<Detach | undefined>> => {
          const targets = new Map<string, () => Promise<Detach | undefined>>();
          targets.set(RUN_INDEX_ADDRESS, () =>
            observe.observeSessionDoc(
              RUN_INDEX_ADDRESS,
              RunIndexDoc,
              docSinkFor(RUN_INDEX_ADDRESS),
            ),
          );
          targets.set(GATE_INDEX_ADDRESS, () =>
            observe.observeSessionDoc(
              GATE_INDEX_ADDRESS,
              GateIndexDoc,
              docSinkFor(GATE_INDEX_ADDRESS),
            ),
          );
          // A pending request commits only its request doc and this index, so
          // nothing else would repaint the row that names it.
          targets.set(REQUEST_INDEX_ADDRESS, () =>
            observe.observeSessionDoc(
              REQUEST_INDEX_ADDRESS,
              RequestIndexDoc,
              docSinkFor(REQUEST_INDEX_ADDRESS),
            ),
          );
          targets.set(TASK_GRAPH_ADDRESS, () =>
            observe.observeTaskGraph(TASK_GRAPH_ADDRESS, docSinkFor<TaskGraph>(TASK_GRAPH_ADDRESS)),
          );
          for (const row of snapshot.rows) {
            if (!isLiveStatus(row.status)) continue;
            const address = runAddress(row.runId);
            targets.set(address, () =>
              observe.observeFamilyDoc(address, RunDoc, row.runId, docSinkFor<JsonObject>(address)),
            );
          }
          for (const gate of snapshot.gates) {
            targets.set(gate.id, () =>
              observe.observeFamilyDoc(
                gate.id,
                GateDoc,
                gateKey(gate.runId, gate.gate),
                docSinkFor<JsonObject>(gate.id),
              ),
            );
          }
          for (const row of snapshot.rows) {
            if (!isLiveStatus(row.status) || row.conversationId === null) continue;
            const address = liveAddress(row.conversationId);
            const runId = row.runId;
            targets.set(address, () =>
              observe.watchActivity(
                address,
                row.conversationId as number,
                (next) => offer({ kind: "activity", runId, activity: next }),
                (kind, reason) => endAddress(address, kind, reason),
              ),
            );
          }
          return targets;
        };

        /** Attach what is new and present; detach what left the projection. */
        const reconcile = Effect.fn("Inspector.reconcile")(function* (snapshot: InspectorSnapshot) {
          const targets = targetsOf(snapshot);
          for (const [address, detach] of attached) {
            if (targets.has(address)) continue;
            attached.delete(address);
            detach();
          }
          for (const [address, attach] of targets) {
            if (attached.has(address)) continue;
            const exit = yield* Effect.exit(
              Effect.tryPromise({
                try: () => attach(),
                catch: (cause) => InspectorAttachFailed.make({ address, cause }),
              }),
            );
            if (Exit.isSuccess(exit)) {
              if (exit.value !== undefined) attached.set(address, exit.value);
              continue;
            }
            deps.runtime.log.write("warn", "inspector.observe_failed", {
              address,
              ...describeFailure(exit.cause),
            });
          }
        });

        /** One replacement per content change: the revision counts publications, not reads. */
        const publishIfChanged = Effect.fn("Inspector.publish")(function* (
          next: InspectorSnapshot,
        ) {
          const previous = yield* SubscriptionRef.get(current);
          if (InspectorSnapshotEquivalence(previous, next)) return;
          const number = yield* Ref.updateAndGet(revision, (value) => value + 1);
          yield* SubscriptionRef.set(current, { ...next, revision: number });
        });

        /** One committed read, one projection, one publication, one reconciliation. */
        const readAndPublish: Effect.Effect<void, InspectorReadFailed> = Effect.gen(function* () {
          if (yield* Ref.get(closed)) return;
          const view = yield* Effect.tryPromise({
            try: () => readView(),
            catch: (cause) => InspectorReadFailed.make({ cause }),
          });
          yield* Ref.set(viewRef, view);
          const activityByRun = yield* Ref.get(activity);
          const previous = yield* SubscriptionRef.get(current);
          const next = projectSnapshot({
            view,
            activity: activityByRun,
            now: now(),
            revision: previous.revision,
          });
          yield* publishIfChanged(next);
          yield* reconcile(next);
        });

        /** An activity arrival: no store read, one projection over the cached view. */
        const foldActivity = Effect.fn("Inspector.foldActivity")(function* (signal: {
          readonly runId: string;
          readonly activity: RunActivity;
        }) {
          const view = yield* Ref.get(viewRef);
          if (view === undefined) return;
          const previous = yield* SubscriptionRef.get(current);
          yield* Ref.update(activity, (map) => new Map(map).set(signal.runId, signal.activity));
          const activityByRun = yield* Ref.get(activity);
          yield* publishIfChanged(
            projectSnapshot({
              view,
              activity: activityByRun,
              now: now(),
              revision: previous.revision,
            }),
          );
        });

        const logRefreshFailure = (cause: Cause.Cause<unknown>): void => {
          deps.runtime.log.write("warn", "inspector.refresh_failed", describeFailure(cause));
        };

        /** The member call never fails: a failed refresh is one log entry. */
        const refresh: Effect.Effect<void> = readAndPublish.pipe(
          Effect.catchCause((cause) => {
            logRefreshFailure(cause);
            return Effect.void;
          }),
        );

        /** Recompose from the cached view: no read, and an unchanged age publishes nothing. */
        const repaint: Effect.Effect<void> = Effect.gen(function* () {
          if (yield* Ref.get(closed)) return;
          const view = yield* Ref.get(viewRef);
          if (view === undefined) return;
          const activityByRun = yield* Ref.get(activity);
          const previous = yield* SubscriptionRef.get(current);
          const next = projectSnapshot({
            view,
            activity: activityByRun,
            now: now(),
            revision: previous.revision,
          });
          yield* publishIfChanged(next);
          // An address that did not exist at attach returns no detach; retry it here so a
          // document created after the inspector started is still observed.
          yield* reconcile(next);
        });

        const repaintFiber = yield* Effect.andThen(
          sleepFor(timers, REPAINT_INTERVAL_MS),
          repaint,
        ).pipe(Effect.forever, Effect.forkScoped);
        // The clock arms its first interval before the build returns, so a
        // caller that reads the snapshot can rely on the cadence existing.
        yield* Effect.yieldNow;
        const consumerFiber = yield* Queue.take(pending).pipe(
          Effect.flatMap((signal) =>
            Effect.catchCause(signal.kind === "doc" ? refresh : foldActivity(signal), (cause) => {
              logRefreshFailure(cause);
              return Effect.void;
            }),
          ),
          Effect.forever,
          Effect.forkScoped,
        );

        const endSignal = yield* Deferred.make<InspectorEnd>();

        /**
         * Stop the age clock, the consumer, the queue and every observation —
         * once. Uninterruptible: an interrupt queued after `closed` is set must
         * not skip a detach.
         */
        const finishSteps = Effect.fn("Inspector.finish")(function* (end: InspectorEnd) {
          if (yield* Ref.getAndSet(closed, true)) return;
          yield* Fiber.interrupt(repaintFiber);
          yield* Fiber.interrupt(consumerFiber);
          deps.onConsumerInterrupted?.();
          yield* Queue.shutdown(pending);
          const open = [...attached.values()];
          attached.clear();
          for (const detach of open) yield* Effect.sync(detach);
          yield* Deferred.succeed(endSignal, end);
        });
        const finish = (end: InspectorEnd): Effect.Effect<void> =>
          Effect.uninterruptible(finishSteps(end));

        const unsubscribe = deps.runtime.onState((state) => {
          if (state.kind === "closed" || state.kind === "failing") {
            Deferred.doneUnsafe(endSignal, Exit.succeed(endFor(state)));
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* Effect.addFinalizer(() => finish({ kind: "stopped" }));
        const endFiber = yield* Deferred.await(endSignal).pipe(
          Effect.flatMap((end) => finish(end)),
          Effect.forkScoped,
        );
        deps.onEndFiber?.(endFiber);

        // The first committed read is part of the build: if it fails, no
        // inspector exists to observe with.
        yield* readAndPublish;

        return Inspector.of({
          snapshot: SubscriptionRef.get(current),
          changes: SubscriptionRef.changes(current),
          refresh,
          repaint,
          end: Deferred.await(endSignal).pipe(Stream.fromEffect),
        });
      }),
    );
  };
}
