import { Array as EffectArray, Context, Effect, Layer, Option, Ref, Result, Stream } from "effect";
import { ControlPlane, type ControlPlaneFailed } from "../control/plane.ts";
import { Projection } from "../control/projection.ts";
import { isTerminalLifecycle, type RunRow } from "../control/schema.ts";
import type { RunResult } from "../domain/run-records.ts";
import { ControlOutbox } from "./outbox.ts";
import { Children } from "./children.ts";
import { Broker } from "./broker.ts";
import { SettleBus } from "./settle-bus.ts";
import { RetentionSignal } from "./retention.ts";
import { RunRouter } from "./router.ts";
import { LogSinkService } from "./log.ts";
import { ClockService } from "./clock.ts";
import { decodeLaunchRequest } from "../domain/orchestration/launch.ts";
import { GroupCoordinator } from "../domain/orchestration/group.ts";
import type {
  BootstrapFrame,
  ControlMessage,
  LaunchPlan,
  ProviderConfiguration,
  PublishAck,
  PublishBatch,
  Refusal,
  ResumeControls,
  SiblingLaunch,
  SpawnIdentity,
} from "../transport/contract.ts";

/**
 * The supervisor's four handlers. Every handler verifies the spawn identity
 * first and refuses as a value; the supervisor is the socket's only server and
 * no run has an address of its own.
 */

/** What the frame must carry for one run: the resolved plan and the provider configuration. */
export interface LaunchEntry {
  readonly plan: LaunchPlan;
  readonly provider: ProviderConfiguration;
}

/** The in-memory plan catalogue: written at claim, read by the bootstrap answer, dropped on close. */
export class LaunchCatalog extends Context.Service<
  LaunchCatalog,
  {
    readonly put: (runId: string, entry: LaunchEntry) => Effect.Effect<void>;
    readonly get: (runId: string) => Effect.Effect<Option.Option<LaunchEntry>>;
    readonly remove: (runId: string) => Effect.Effect<void>;
  }
>()("@ftrdotdev/pi-delegates/runtime/session-server/LaunchCatalog") {
  static readonly layer: Layer.Layer<LaunchCatalog> = Layer.effect(
    LaunchCatalog,
    Effect.map(Ref.make(new Map<string, LaunchEntry>()), (entries) =>
      LaunchCatalog.of({
        put: Effect.fn("LaunchCatalog.put")((runId, entry) =>
          Ref.update(entries, (current) => new Map(current).set(runId, entry)),
        ),
        get: Effect.fn("LaunchCatalog.get")((runId) =>
          Effect.map(Ref.get(entries), (current) => Option.fromUndefinedOr(current.get(runId))),
        ),
        remove: Effect.fn("LaunchCatalog.remove")((runId) =>
          Ref.update(entries, (current) => {
            const next = new Map(current);
            next.delete(runId);
            return next;
          }),
        ),
      }),
    ),
  );
}

const refusal = (code: string, detail: string): Refusal => ({ code, detail });

const resultFailure = <A>(code: string, detail: string): Result.Result<A, Refusal> =>
  Result.fail(refusal(code, detail));

/** The outcome a terminal state record names, for the announcement a waiter wakes on. */
const outcomeOf = (record: {
  readonly runId: string;
  readonly status: RunRow["status"];
  readonly outcome?: RunResult | undefined;
  readonly diagnostic?: string | undefined;
}): RunResult =>
  record.outcome ??
  (record.status === "stopped"
    ? { status: "stopped" }
    : {
        status: record.status === "denied" ? "denied" : "failed",
        diagnostic: record.diagnostic ?? `run ${record.runId} ended ${record.status}`,
      });

/** The refusal when the run row is absent or its generation is not this child's token. */
const verify = (
  plane: ControlPlane["Service"],
  runId: string,
  token: string,
): Effect.Effect<Option.Option<RunRow>, ControlPlaneFailed> =>
  plane
    .run(runId)
    .pipe(
      Effect.map((row) =>
        Option.filter(row, (value) => value.generation !== undefined && value.generation === token),
      ),
    );

const make = (
  plane: ControlPlane["Service"],
  projection: Projection["Service"],
  catalog: LaunchCatalog["Service"],
  outbox: ControlOutbox["Service"],
  children: Children["Service"],
  broker: Broker["Service"],
  settleBus: SettleBus["Service"],
  signal: RetentionSignal["Service"],
  router: RunRouter["Service"],
  groups: GroupCoordinator["Service"],
  log: LogSinkService["Service"],
  now: ClockService["Service"],
): SessionServer["Service"] => ({
  bootstrap: Effect.fn("SessionServer.bootstrap")(function* (identity: SpawnIdentity) {
    const verified = yield* verify(plane, identity.runId, identity.token).pipe(Effect.orDie);
    if (Option.isNone(verified)) {
      return resultFailure<BootstrapFrame>(
        "unauthorized",
        `run ${identity.runId} does not own this token`,
      );
    }
    // A restarted supervisor holds no catalogue, so the claim's persisted plan is
    // the only record of what the child must execute. A plan the row still holds
    // is rehydrated here; the provider configuration is resolved fresh and never read.
    const catalogued = yield* catalog.get(identity.runId);
    const entry = Option.isSome(catalogued)
      ? catalogued
      : yield* router.rehydrate(identity.runId).pipe(
          Effect.tap((rehydrated) =>
            Option.isSome(rehydrated)
              ? Effect.sync(() =>
                  log.write("info", "run.rehydrated", {
                    runId: identity.runId,
                    // A run that parked across a restart is exactly when a person asks
                    // what policy is in force (D43).
                    policyEnv: rehydrated.value.plan.policy.env,
                    policyDenied: rehydrated.value.plan.policy.paths.deny.length,
                  }),
                )
              : Effect.void,
          ),
        );
    if (Option.isNone(entry)) {
      // The child exits on this answer and the row keeps its status, so the one place
      // an operator can see why is this line: the run id and the refusal code.
      log.write("warn", "run.bootstrap_refused", {
        runId: identity.runId,
        code: "no_plan",
      });
      return resultFailure<BootstrapFrame>("no_plan", `run ${identity.runId} has no launch plan`);
    }
    return Result.succeed({
      plan: entry.value.plan,
      provider: entry.value.provider,
      // The child reads the frame's own field, never the definition's copy (D18).
      policy: entry.value.plan.policy,
      resumeFrom: verified.value.feedCursor,
      lastAppliedControl: verified.value.appliedControl,
    });
  }),

  publish: Effect.fn("SessionServer.publish")(function* (batch: PublishBatch) {
    const verified = yield* verify(plane, batch.runId, batch.token).pipe(Effect.orDie);
    if (Option.isNone(verified)) {
      return resultFailure<PublishAck>(
        "unauthorized",
        `run ${batch.runId} does not own this token`,
      );
    }
    yield* projection.applyBatch(batch.records);
    const after = yield* plane.run(batch.runId).pipe(Effect.orDie);
    const applied = Option.match(after, {
      onNone: () => verified.value.feedCursor,
      onSome: (row) => row.feedCursor,
    });
    // A run whose parent names a group is one of its members: a terminal state record
    // is the settle fact the coordinator reacts to, and the rows are its only memory.
    const settledMember = EffectArray.some(
      batch.records,
      (record) => record.kind === "state" && isTerminalLifecycle(record.status),
    );
    if (settledMember && Option.isSome(after) && after.value.parentRunId !== undefined) {
      const group = yield* plane.groupByRun(after.value.parentRunId).pipe(Effect.orDie);
      if (Option.isSome(group)) yield* groups.react({ runId: batch.runId });
    }
    // A run that parks exits its child: the decision's ensure starts the next one.
    if (Option.isSome(after) && after.value.status === "parked") {
      yield* children.reap(batch.runId, "park");
    }
    // One host notice per parked gate or request; the broker dedupes by row key.
    for (const record of batch.records) {
      if (record.kind === "gate") {
        yield* broker.announcePark({ kind: "gate", runId: record.runId, gate: record.gate });
      }
      if (record.kind === "request") {
        yield* broker.announcePark({
          kind: "request",
          runId: record.runId,
          requestId: record.requestId,
        });
      }
    }
    // A terminal state record is a settle fact: announce the new one, then owe the
    // run it launched its delivery in the same pass, and let the child exit.
    for (const record of batch.records) {
      if (record.kind !== "state" || !isTerminalLifecycle(record.status)) continue;
      const fresh = yield* settleBus.announce({
        runId: record.runId,
        sequence: record.sequence,
        outcome: outcomeOf(record),
      });
      if (fresh) {
        // The delivery pass runs before the reap: reaping this child closes the
        // connection whose handler is running, which would otherwise interrupt
        // the settle enqueue a waiting workflow parent needs.
        // The closed run schedules the retention pass; the burst is one pass.
        yield* signal.note;
        yield* settleBus.pass;
        // A terminal fold is where a late decision would still be pending: one
        // sweep on the supervisor's clock, and one line only when it changed a row.
        const expired = yield* plane.sweepExpired(now()).pipe(Effect.orDie);
        if (expired > 0) log.write("info", "expiry.swept", { count: expired });
      }
      // A settled child has no live task and no parked call left, so it exits now:
      // its lock leaves with it, which is what lets the retention pass prune the
      // store. A parked run never reaches this line, because parking is not terminal.
      yield* children.reap(record.runId, "settle");
    }
    return Result.succeed({ runId: batch.runId, applied });
  }),

  launchRun: Effect.fn("SessionServer.launchRun")(function* (sibling: SiblingLaunch) {
    const verified = yield* verify(plane, sibling.runId, sibling.token).pipe(Effect.orDie);
    if (Option.isNone(verified)) {
      return resultFailure<string>("unauthorized", `run ${sibling.runId} does not own this token`);
    }
    const caller = verified.value;
    if (caller.mode !== "workflow") {
      return resultFailure<string>("not_workflow", "only a workflow run may launch a sibling");
    }
    const decoded = decodeLaunchRequest(sibling.request);
    if (Result.isFailure(decoded)) {
      return resultFailure<string>("invalid_request", decoded.failure.message);
    }
    // The sibling is minted here, in the caller's lane and under the caller's run:
    // no nested process, and the claim starts the child exactly as a launch does.
    const claimed = yield* router.claim(decoded.success, sibling.host, {
      parentRunId: caller.runId,
      ...(caller.lane === undefined ? {} : { lane: caller.lane }),
    });
    if (Result.isFailure(claimed)) return Result.fail(claimed.failure);
    return Result.succeed(claimed.success.runId);
  }),

  // The control outbox's durable stream: rows from the child's applied cursor, then live ones.
  control: (payload: ResumeControls): Stream.Stream<ControlMessage> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const verified = yield* verify(plane, payload.runId, payload.token).pipe(Effect.orDie);
        return Option.isNone(verified)
          ? Stream.empty
          : outbox.stream(payload.runId, payload.from).pipe(Stream.orDie);
      }),
    ),
});

export class SessionServer extends Context.Service<
  SessionServer,
  {
    readonly bootstrap: (
      identity: SpawnIdentity,
    ) => Effect.Effect<Result.Result<BootstrapFrame, Refusal>>;
    readonly publish: (batch: PublishBatch) => Effect.Effect<Result.Result<PublishAck, Refusal>>;
    readonly launchRun: (sibling: SiblingLaunch) => Effect.Effect<Result.Result<string, Refusal>>;
    readonly control: (payload: ResumeControls) => Stream.Stream<ControlMessage>;
  }
>()("@ftrdotdev/pi-delegates/runtime/session-server/SessionServer") {
  static readonly layer: Layer.Layer<
    SessionServer,
    never,
    | ControlPlane
    | Projection
    | LaunchCatalog
    | ControlOutbox
    | Children
    | Broker
    | SettleBus
    | RetentionSignal
    | RunRouter
    | GroupCoordinator
    | LogSinkService
    | ClockService
  > = Layer.effect(
    SessionServer,
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const projection = yield* Projection;
      const catalog = yield* LaunchCatalog;
      const outbox = yield* ControlOutbox;
      const children = yield* Children;
      const broker = yield* Broker;
      const settleBus = yield* SettleBus;
      const signal = yield* RetentionSignal;
      const router = yield* RunRouter;
      const groups = yield* GroupCoordinator;
      const log = yield* LogSinkService;
      const now = yield* ClockService;
      return SessionServer.of(
        make(
          plane,
          projection,
          catalog,
          outbox,
          children,
          broker,
          settleBus,
          signal,
          router,
          groups,
          log,
          now,
        ),
      );
    }),
  );

  static layerTest(handler: SessionServer["Service"]): Layer.Layer<SessionServer> {
    return Layer.succeed(SessionServer, handler);
  }
}
