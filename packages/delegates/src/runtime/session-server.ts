import { Array as Arr, Context, Effect, Layer, Option, Ref, Result, Schema, Stream } from "effect";
import { ControlPlane, type ControlPlaneFailed } from "../control/plane.ts";
import { Projection } from "../control/projection.ts";
import { isTerminalLifecycle, type RunRow } from "../control/schema.ts";
import type { RunResult } from "../domain/run-records.ts";
import { ControlOutbox } from "./outbox.ts";
import { Children } from "./children.ts";
import { Broker, PARK_NOTICE } from "./broker.ts";
import { SettleBus } from "./settle-bus.ts";
import { RetentionSignal } from "./retention.ts";
import { RunRouter } from "./router.ts";
import { LogSinkService } from "./log.ts";
import { SkillsCatalogue } from "../domain/skills.ts";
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
>()("@ftrdotdev/pi-delegates/runtime/session-server/LaunchCatalog") {}
export const LaunchCatalogLayer: Layer.Layer<LaunchCatalog> = Layer.effect(
  LaunchCatalog,
  Ref.make(new Map<string, LaunchEntry>()).pipe(
    Effect.map((entries) =>
      LaunchCatalog.of({
        put: Effect.fn("LaunchCatalog.put")((runId, entry) =>
          Ref.update(entries, (current) => new Map(current).set(runId, entry)),
        ),
        get: Effect.fn("LaunchCatalog.get")((runId) =>
          entries.pipe(
            Ref.get,
            Effect.map((current) => Option.fromUndefinedOr(current.get(runId))),
          ),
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
  ),
);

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

interface SessionReactions {
  /** A terminal member changes its group's rows. */
  readonly reactToGroup: (row: RunRow) => Effect.Effect<void>;
  /** Announce one terminal fact, then run the settle delivery and retention reactions. */
  readonly announceTerminal: (
    runId: string,
    sequence: number,
    outcome: RunResult,
  ) => Effect.Effect<void>;
  /** A child that exited before handshake has no publish call: react to its failed row here. */
  readonly reactToPreBootExit: (row: RunRow) => Effect.Effect<void>;
}

const reactionsOf = (
  plane: ControlPlane["Service"],
  groups: GroupCoordinator["Service"],
  settleBus: SettleBus["Service"],
  signal: RetentionSignal["Service"],
  log: LogSinkService["Service"],
  now: () => number,
): SessionReactions => {
  const reactToGroup = Effect.fnUntraced(function* (row: RunRow) {
    if (row.parentRunId === undefined) return;
    const group = yield* plane.groupByRun(row.parentRunId).pipe(Effect.orDie);
    if (Option.isSome(group)) yield* groups.react({ runId: row.runId });
  });

  const announceTerminal = Effect.fnUntraced(function* (
    runId: string,
    sequence: number,
    outcome: RunResult,
  ) {
    const fresh = yield* settleBus.announce({ runId, sequence, outcome });
    if (!fresh) return;
    // The delivery pass runs before the child is reaped: reaping closes the
    // connection whose handler is running, which would otherwise interrupt the
    // settle enqueue a waiting workflow parent needs.
    // The closed run schedules the retention pass; the burst is one pass.
    yield* signal.note;
    yield* settleBus.pass;
    // A terminal fold is where a late decision would still be pending: one
    // sweep on the supervisor's clock, and one line only when it changed a row.
    const expired = yield* plane.sweepExpired(now()).pipe(Effect.orDie);
    if (expired > 0) log.write("info", "expiry.swept", { count: expired });
  });

  const reactToPreBootExit = Effect.fnUntraced(function* (row: RunRow) {
    const outcome = outcomeOf(row);
    if (row.parentRunId !== undefined) {
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        outcome,
      ).pipe(Effect.orDie);
      yield* plane
        .upsertSettle({
          settledRunId: row.runId,
          finishedSequence: row.feedCursor,
          recipientRunId: row.parentRunId,
          outcome: encoded,
          announcedAt: row.updatedAt,
        })
        .pipe(Effect.orDie);
    }
    yield* reactToGroup(row);
    yield* announceTerminal(row.runId, row.feedCursor, outcome);
  });

  return { reactToGroup, announceTerminal, reactToPreBootExit };
};

const make = (
  plane: ControlPlane["Service"],
  projection: Projection["Service"],
  catalog: LaunchCatalog["Service"],
  outbox: ControlOutbox["Service"],
  children: Children["Service"],
  broker: Broker["Service"],
  router: RunRouter["Service"],
  skills: SkillsCatalogue["Service"],
  log: LogSinkService["Service"],
  reactions: SessionReactions,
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
    const declared = entry.value.plan.definition.skills ?? [];
    // Select the run's declared names: a child needs no other metadata to bind its
    // toolkit and render its prompt section.
    const records = Arr.filter(skills.all(), (skill) => Arr.contains(declared, skill.name));
    return Result.succeed({
      plan: entry.value.plan,
      provider: entry.value.provider,
      // The child reads the frame's own field, never the definition's copy (D18).
      policy: entry.value.plan.policy,
      skills: records,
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
    const settledMember = Arr.some(
      batch.records,
      (record) => record.kind === "state" && isTerminalLifecycle(record.status),
    );
    if (settledMember && Option.isSome(after)) {
      yield* reactions.reactToGroup(after.value);
    }
    // A run that parks exits its child: the decision's ensure starts the next one.
    if (Option.isSome(after) && after.value.status === "parked") {
      yield* children.reap(batch.runId, "park");
    }
    // One host notice per parked gate or request; the broker dedupes by row key.
    for (const record of batch.records) {
      if (record.kind === "gate") {
        yield* broker.announcePark(PARK_NOTICE.gate(record.runId, record.gate));
      }
      if (record.kind === "request") {
        yield* broker.announcePark(PARK_NOTICE.request(record.runId, record.requestId));
      }
    }
    // A terminal state record is a settle fact: announce the new one, then owe the
    // run it launched its delivery in the same pass, and let the child exit.
    for (const record of batch.records) {
      if (record.kind !== "state" || !isTerminalLifecycle(record.status)) continue;
      yield* reactions.announceTerminal(record.runId, record.sequence, outcomeOf(record));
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
>()("@ftrdotdev/pi-delegates/runtime/session-server/SessionServer") {}
export const SessionServerLayer: Layer.Layer<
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
  | SkillsCatalogue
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
    const skills = yield* SkillsCatalogue;
    const log = yield* LogSinkService;
    const { now } = yield* ClockService;
    const reactions = reactionsOf(plane, groups, settleBus, signal, log, now);
    yield* Stream.runForEach(children.exitedBeforeBoot, reactions.reactToPreBootExit).pipe(
      Effect.forkScoped,
    );
    return SessionServer.of(
      make(plane, projection, catalog, outbox, children, broker, router, skills, log, reactions),
    );
  }),
);

export const SessionServerTestLayer = (
  handler: SessionServer["Service"],
): Layer.Layer<SessionServer> => Layer.succeed(SessionServer, handler);
