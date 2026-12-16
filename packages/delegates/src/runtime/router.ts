/* oxlint-disable effecttsgo/node-builtin-import -- a run id is generated and a store path joined on a sync path with no Effect runtime */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { Registry } from "@earendil-works/pi-durable";
import { bindToolkit, type BoundToolkit } from "../domain/toolkit.ts";
import { resolverFor } from "../domain/run-records.ts";
import {
  decodeLaunchRequest,
  MAX_SCRIPT_BYTES,
  planLaunch,
  type HostDefaults,
  type LaunchRequest,
} from "../domain/orchestration/launch.ts";
import type { DefinitionCatalogue } from "../domain/definitions.ts";
import type { SessionIdentity } from "./session.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import type { McpPresence } from "./mcp.ts";
import { isTerminalLifecycle, type RunRow } from "../control/schema.ts";
import type { Execution } from "../domain/failure.ts";
import { ControlPlane } from "../control/plane.ts";
import { ReadOnlyReader } from "./reader.ts";
import { ControlOutbox, type ControlDraft, type ControlId } from "./outbox.ts";
import { AdmissionService } from "./admission-service.ts";
import { Children } from "./children.ts";
import { LaunchCatalog, type LaunchEntry } from "./session-server.ts";
import { ClockService } from "./clock.ts";
import { LogSinkService } from "./log.ts";
import {
  LaunchPlan,
  ResolvedPolicy,
  type ProviderConfiguration,
  type Refusal,
  type SpawnIdentity,
} from "../transport/contract.ts";
import { viewOfRow, type RunView } from "../domain/view.ts";
import { launchPolicy, resolveRoots } from "../domain/policy.ts";
import { decodeGroupAccessPolicy } from "../domain/orchestration/group-policy.ts";
import { DEFAULTS, type ConfigDiagnostic } from "./config.ts";

/**
 * The supervisor's one decision point: which child owns a run, what a claim
 * writes before a process starts, and how an action reaches the process that
 * owns the run. A read never wakes a child: it answers from the plane.
 */

/** A control verb as the surface names it, before the outbox assigns an id. */
export type ControlVerb =
  | { readonly kind: "steer"; readonly message: string }
  | { readonly kind: "pause" }
  | { readonly kind: "stop" }
  | { readonly kind: "gate"; readonly gate: string; readonly decision: "approve" | "deny" }
  | { readonly kind: "answer"; readonly askId: string; readonly answer: string }
  | { readonly kind: "decline"; readonly askId: string }
  | { readonly kind: "resume" };

export const CONTROL_VERB = {
  steer: (message: string): ControlVerb => ({ kind: "steer", message }),
  pause: (): ControlVerb => ({ kind: "pause" }),
  stop: (): ControlVerb => ({ kind: "stop" }),
  gate: (gate: string, decision: "approve" | "deny"): ControlVerb => ({
    kind: "gate",
    gate,
    decision,
  }),
  answer: (askId: string, answer: string): ControlVerb => ({ kind: "answer", askId, answer }),
  decline: (askId: string): ControlVerb => ({ kind: "decline", askId }),
  resume: (): ControlVerb => ({ kind: "resume" }),
};

/** A claim that was written, or an action that was queued. */
export interface ClaimedRun {
  readonly runId: string;
  readonly storePath: string;
  readonly lockPath: string;
  readonly generation: string;
}

export interface ControlOutcome {
  readonly controlId: ControlId;
  readonly kind: ControlVerb["kind"];
}

/** Why a claim or an action did not happen; the surface renders the message. */
export interface LaunchRefusal extends Refusal {
  readonly retryAt?: number;
}

/** The refusal wire shape uses `detail`; the surface renders the same text. */

const refusal = (code: string, detail: string, retryAt?: number): LaunchRefusal => ({
  code,
  detail,
  ...(retryAt === undefined ? {} : { retryAt }),
});

export interface RouterOptions {
  readonly identity: SessionIdentity;
  readonly host: () => HostDefaults;
  readonly catalogue: DefinitionCatalogue;
  readonly skills: SkillsCatalogue["Service"];
  readonly registry: Registry;
  readonly presence: McpPresence;
  /** The launcher module every child runs. */
  readonly childEntry: string;
  /** The one supervisor socket the child dials. */
  readonly socketPath: string;
  /** The budget a request and a definition both leave unset. */
  readonly defaultMaxTurns: number;
  /** The policy the supervisor resolved once; every claim records it in its plan (D2, D24). */
  readonly policy: ResolvedPolicy;
  /**
   * The `policy.*` diagnostics the config raised. The supervisor still serves, and
   * every claim is refused with the first one, so nothing widens in silence (D33, D40).
   */
  readonly policyDiagnostics: readonly ConfigDiagnostic[];
  /** Resolve the provider configuration for a definition's model; the key lives here. */
  readonly providerFor: (model: {
    readonly provider: string;
    readonly modelId: string;
  }) => Effect.Effect<ProviderConfiguration, ProviderUnavailable>;
}

/** The host could not resolve a provider configuration for a model. */
export class ProviderUnavailable extends Schema.TaggedError<
  ProviderUnavailable,
  { readonly message: string }
>()("ProviderUnavailable", { message: Schema.String }) {}

/** How a claim differs from the plain one: who asked for the run, and in which lane. */
export interface ClaimOptions {
  /** The run that asked for this one: a workflow's sibling names its caller. */
  readonly parentRunId?: string;
  /** The caller's lane; absent means `default`. */
  readonly lane?: string;
  /** The launch mode the row records; absent means `single`. */
  readonly mode?: "single" | "workflow";
  /** The launch kind the row records; absent falls back to the request's `wait`. */
  readonly execution?: Execution | "workflow";
}

export class RunRouter extends Context.Service<
  RunRouter,
  {
    readonly claim: (
      request: LaunchRequest,
      host: HostDefaults,
      options?: ClaimOptions,
    ) => Effect.Effect<Result.Result<ClaimedRun, LaunchRefusal>>;
    readonly read: (runId: string) => Effect.Effect<Option.Option<RunView>>;
    /** Rebuild the frame entry from the persisted plan after a supervisor restart. */
    readonly rehydrate: (runId: string) => Effect.Effect<Option.Option<LaunchEntry>>;
    readonly act: (
      runId: string,
      verb: ControlVerb,
    ) => Effect.Effect<Result.Result<ControlOutcome, LaunchRefusal>>;
  }
>()("@ftrdotdev/pi-delegates/runtime/router/RunRouter") {}
export const RunRouterLayer = (
  options: RouterOptions,
): Layer.Layer<
  RunRouter,
  never,
  | ControlPlane
  | ReadOnlyReader
  | Children
  | ControlOutbox
  | AdmissionService
  | LaunchCatalog
  | ClockService
  | LogSinkService
  | FileSystem.FileSystem
  | Path.Path
> =>
  Layer.effect(
    RunRouter,
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const reader = yield* ReadOnlyReader;
      const children = yield* Children;
      const outbox = yield* ControlOutbox;
      const admission = yield* AdmissionService;
      const catalogue = yield* LaunchCatalog;
      const { now } = yield* ClockService;
      const log = yield* LogSinkService;
      // The platform pair and the shipped list are resolved once, so a claim and a
      // rehydrate stay effects with no requirement of their own (D32).
      const fs = yield* FileSystem.FileSystem;
      const shipped = yield* resolveRoots(DEFAULTS.policy, {
        agentDir: options.identity.agentDir,
      });
      const withFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
        Effect.provideService(effect, FileSystem.FileSystem, fs);
      const logPolicyRefusal = (
        rule: string,
        reason: "invalid" | "widen",
        parentRunId?: string,
      ): void => {
        log.write("warn", "policy.refused", {
          // A widen refusal names the parent, because the child it refused was
          // never claimed; a launch-level bad root has no run yet (D20).
          ...(reason === "widen" && parentRunId !== undefined ? { runId: parentRunId } : {}),
          tool: "launch",
          rule,
          reason,
        });
      };

      const claim = Effect.fn("RunRouter.claim")(function* (
        request: LaunchRequest,
        host: HostDefaults,
        claimOptions: ClaimOptions = {},
      ): Effect.fn.Return<Result.Result<ClaimedRun, LaunchRefusal>> {
        // A user-written policy entry that does not work stops the launch by name,
        // exactly as a definition's allow does; every other diagnostic substitutes (D33).
        const blocked = options.policyDiagnostics[0];
        if (blocked !== undefined) {
          logPolicyRefusal(blocked.detail, "invalid");
          return Result.fail(refusal("policy", blocked.detail));
        }
        const decoded = decodeLaunchRequest(request);
        if (Result.isFailure(decoded)) {
          return Result.fail(refusal("invalid_request", decoded.failure.message));
        }
        const accepted = decoded.success;
        if (accepted.kind !== "single") {
          return Result.fail(
            refusal(
              "not_supported",
              accepted.kind === "fanout"
                ? "a group needs the coordinator"
                : `A "${accepted.kind}" launch is not available through this router yet.`,
            ),
          );
        }
        const planned = yield* planLaunch(accepted, options.catalogue, host).pipe(Effect.result);
        if (Result.isFailure(planned)) {
          return Result.fail(refusal("definition", failureMessage(planned.failure)));
        }
        const definition = planned.success.definition;
        // A workflow run executes a script, so its two preconditions belong here, where
        // the resolved definition and the script are both in hand: a definition without
        // `codemode: "runs"` cannot run one, and a script past the size limit is refused
        // before a claim, a store or a process exists.
        if (claimOptions.mode === "workflow") {
          if (definition.codemode !== "runs") {
            return Result.fail(
              refusal(
                "codemode",
                `Definition "${definition.name}" does not enable code mode; a workflow ` +
                  `launch needs codemode: "runs" on the registered definition.`,
              ),
            );
          }
          const bytes = new TextEncoder().encode(accepted.task).length;
          if (bytes > MAX_SCRIPT_BYTES) {
            return Result.fail(
              refusal(
                "script_size",
                `The script is ${bytes} bytes; a workflow script may be at most ${MAX_SCRIPT_BYTES} bytes.`,
              ),
            );
          }
        }
        // The policy the run inherits: the config pair at depth 1, the parent run's
        // recorded pair in a nested launch, so a child cannot widen what it was given
        // (D23, D24, D25).
        const nested = claimOptions.parentRunId !== undefined;
        const inherited = nested
          ? yield* recordedPolicy(plane, shipped, options.policy, claimOptions.parentRunId ?? "")
          : options.policy;
        const policied = yield* withFs(
          launchPolicy(
            inherited,
            definition.policy?.paths ?? { deny: [], allow: [] },
            { agentDir: options.identity.agentDir },
            nested,
          ),
        );
        if (Result.isFailure(policied)) {
          // The entry never parsed, so no path was inspected: naming `path`
          // would say a check ran that did not.
          logPolicyRefusal(policied.failure.rule, policied.failure.kind, claimOptions.parentRunId);
          return Result.fail(refusal("policy", policied.failure.detail));
        }
        const policy = policied.success;
        const bound = yield* bindToolkit(
          definition,
          resolverFor({
            registry: options.registry.snapshot(),
            skills: options.skills,
            presence: options.presence,
          }),
        ).pipe(Effect.result);
        if (Result.isFailure(bound)) {
          return Result.fail(refusal("toolkit", bound.failure.message));
        }
        const lane = claimOptions.lane ?? "default";
        const room = yield* admission.check(lane);
        if (Result.isFailure(room)) {
          return Result.fail(refusal("admission", room.failure.message, room.failure.retryAt));
        }
        const model = definition.model;
        if (model === undefined) {
          return Result.fail(refusal("model", `Definition "${definition.name}" has no model.`));
        }
        const provider = yield* options.providerFor(model).pipe(Effect.result);
        if (Result.isFailure(provider)) {
          return Result.fail(refusal("provider", provider.failure.message));
        }

        const at = now();
        const runId = randomUUID();
        const storePath = join(options.identity.sessionDir, "runs", `${runId}.sqlite`);
        const lockPath = `${storePath}.lock`;
        const generation = `${runId}-${at}`;
        const plan = planRecord(accepted, definition, bound.success, runId, options, policy);
        const planJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          plan,
        ).pipe(Effect.orDie);
        const row: RunRow = {
          runId,
          sessionId: options.identity.sessionId,
          lane,
          definition: definition.name,
          mode: claimOptions.mode ?? "single",
          execution: claimOptions.execution ?? accepted.execution ?? "wait",
          status: "claimed",
          generation,
          feedCursor: 0,
          appliedControl: 0,
          createdAt: at,
          updatedAt: at,
          ...(claimOptions.parentRunId === undefined
            ? {}
            : { parentRunId: claimOptions.parentRunId }),
        };

        yield* plane
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.upsertRun(row);
              yield* tx.upsertStore({ runId, storePath, lockPath, generation });
              // The plan travels in the bootstrap frame after a restart, so the row
              // that names the run and the plan that describes it commit together.
              yield* tx.upsertPlan(runId, planJson, at);
            }),
          )
          .pipe(Effect.orDie);
        yield* catalogue.put(runId, { plan, provider: provider.success });
        log.write("info", "run.claimed", {
          runId,
          lane,
          definition: definition.name,
          policyEnv: policy.env,
          policyDenied: policy.paths.deny.length,
        });

        const identity: SpawnIdentity = {
          version: 1,
          runId,
          sessionId: options.identity.sessionId,
          token: generation,
          cwd: options.identity.cwd,
          storePath,
          lockPath,
        };
        const spawned = yield* children.ensure(identity, policy.env).pipe(Effect.result);
        if (Result.isFailure(spawned)) {
          log.write("error", "run.spawn_failed", { runId });
          const failedAt = now();
          // The row is terminal even though no child ran: a claim left in the plane
          // would read as `queued` forever with no process to answer it.
          yield* plane
            .upsertRun({
              ...row,
              status: "failed",
              diagnostic: "spawn_failed",
              updatedAt: failedAt,
              terminalAt: failedAt,
            })
            .pipe(Effect.orDie);
          return Result.fail(refusal("spawn", `The child for run ${runId} did not start.`));
        }
        return Result.succeed({ runId, storePath, lockPath, generation });
      });

      const read = Effect.fn("RunRouter.read")(function* (runId: string) {
        const row = yield* plane.run(runId);
        if (Option.isNone(row)) return Option.none<RunView>();
        // A claim with no folded state is reconciled before it is answered: the
        // plane still holds the row, and the child that owes the handshake is
        // re-spawned from its recorded store. A read never wakes any other run.
        if (row.value.status === "claimed") {
          const recorded = yield* recordedPolicy(plane, shipped, options.policy, runId);
          yield* children.reconcile(runId, recorded.env);
        }
        // A group's children are its member rows; a single run has none.
        const group = yield* plane.groupByRun(runId);
        const members = Option.isNone(group) ? [] : yield* plane.membersOf(group.value.groupId);
        return Option.some(viewOfRow(row.value, members));
      }, Effect.orDie);

      // A restarted supervisor's catalogue is empty, so the frame is rebuilt from
      // the plan the claim persisted and the provider the host resolves now. The
      // provider configuration never reaches the row or the file: only the plan does.
      const rehydrate = Effect.fn("RunRouter.rehydrate")(function* (runId: string) {
        const stored = yield* plane.readPlan(runId).pipe(Effect.orDie);
        if (Option.isNone(stored)) return Option.none<LaunchEntry>();
        // A row written before the field existed decodes into the resolved shipped
        // list, never into "nothing denied" and never from a config read now (D27, D32).
        const decoded = Schema.decodeOption(Schema.fromJsonString(PersistedPlan))(stored.value);
        if (Option.isNone(decoded)) return Option.none<LaunchEntry>();
        const plan = withRecordedPolicy(decoded.value, shipped);
        const model = plan.definition.model;
        if (model === undefined) return Option.none<LaunchEntry>();
        const provider = yield* options.providerFor(model).pipe(Effect.result);
        if (Result.isFailure(provider)) return Option.none<LaunchEntry>();
        const entry: LaunchEntry = { plan, provider: provider.success };
        yield* catalogue.put(runId, entry);
        return Option.some(entry);
      });

      const act = Effect.fn("RunRouter.act")(function* (runId: string, verb: ControlVerb) {
        const row = yield* plane.run(runId).pipe(Effect.orDie);
        if (Option.isNone(row)) {
          return Result.fail(refusal("not_found", `Run ${runId} is not in the plane.`));
        }
        const store = yield* plane.store(runId).pipe(Effect.orDie);
        if (Option.isNone(store)) {
          return Result.fail(refusal("no_store", `Run ${runId} has no recorded store.`));
        }
        const recorded = yield* recordedPolicy(plane, shipped, options.policy, runId);
        // An action on a stale claim reconciles it before anything is queued: a
        // claim the child never acknowledged is a failure, not a live process.
        if (row.value.status === "claimed") {
          const reconciled = yield* children.reconcile(runId, recorded.env);
          if (reconciled === "failed") {
            return Result.fail(
              refusal("handshake_timeout", `Run ${runId} never answered its handshake.`),
            );
          }
        }
        const at = now();
        const verdict = yield* verdictOf(plane, runId, verb, at);
        if (Option.isSome(verdict)) return Result.fail(verdict.value);
        const requestId = `${runId}:${verb.kind}:${at}`;
        if (!isTerminalLifecycle(row.value.status)) {
          const live = yield* children.live(runId);
          if (!live) {
            // Resuming reads the recorded store first, through the reader: a
            // store this build cannot read is a refusal, not a spawn.
            const readable = yield* Effect.isSuccess(
              reader.readStoredRun(store.value.storePath, (read) => read.inspect),
            );
            if (!readable) {
              return Result.fail(
                refusal("no_store", `The recorded store for run ${runId} is not readable.`),
              );
            }
            const identity: SpawnIdentity = {
              version: 1,
              runId,
              sessionId: options.identity.sessionId,
              token: store.value.generation,
              cwd: options.identity.cwd,
              storePath: store.value.storePath,
              lockPath: store.value.lockPath,
            };
            yield* children.ensure(identity, recorded.env).pipe(Effect.result);
          }
        }
        // A resume holds no message: the spawn above is the action, and the row
        // is already the state the child resumes from its own store.
        if (verb.kind === "resume") {
          if (isTerminalLifecycle(row.value.status)) {
            return Result.fail(
              refusal("terminal", `Run ${runId} is ${row.value.status}; it cannot resume.`),
            );
          }
          log.write("info", "control.resumed", { runId });
          return Result.succeed({ controlId: 0, kind: verb.kind });
        }
        const draft: ControlDraft =
          verb.kind === "steer"
            ? { kind: "steer", runId, requestId, message: verb.message }
            : verb.kind === "gate"
              ? { kind: "gate", runId, requestId, gate: verb.gate, decision: verb.decision }
              : verb.kind === "answer"
                ? { kind: "answer", runId, requestId, askId: verb.askId, answer: verb.answer }
                : verb.kind === "decline"
                  ? { kind: "decline", runId, requestId, askId: verb.askId }
                  : { kind: verb.kind, runId, requestId };
        const queued = yield* outbox.enqueue(draft);
        if (Result.isFailure(queued)) {
          return Result.fail(refusal(queued.failure.code, queued.failure.detail));
        }
        yield* recordDecision(plane, runId, verb, at);
        log.write("info", "control.enqueued", { runId, kind: verb.kind });
        return Result.succeed({ controlId: queued.success, kind: verb.kind });
      });

      return RunRouter.of({ claim, read, rehydrate, act });
    }),
  );

/** A router double for a surface test: the claim, read and action answers are the subject. */
export const RunRouterTestLayer = (handler: RunRouter["Service"]): Layer.Layer<RunRouter> =>
  Layer.succeed(RunRouter, handler);

/**
 * The plane's own verdict on a decision: a decided or expired gate or request
 * refuses as a value before anything is spawned or queued. A row that has not
 * folded yet leaves the decision to the child, which owns the document.
 */
const verdictOf = (
  plane: ControlPlane["Service"],
  runId: string,
  verb: ControlVerb,
  at: number,
): Effect.Effect<Option.Option<LaunchRefusal>> =>
  Effect.gen(function* () {
    if (verb.kind === "gate") {
      const row = yield* plane.gateOf(runId, verb.gate);
      if (Option.isNone(row)) return Option.none();
      const gate = row.value;
      if (gate.status !== "pending") {
        return Option.some(
          refusal("decided", `Gate ${verb.gate} of run ${runId} is already ${gate.status}.`),
        );
      }
      if (gate.deadline > 0 && at >= gate.deadline) {
        yield* plane.upsertGate({ ...gate, status: "expired", expiredAt: at }).pipe(Effect.orDie);
        return Option.some(
          refusal("expired", `Gate ${verb.gate} of run ${runId} expired before a decision.`),
        );
      }
      return Option.none();
    }
    if (verb.kind === "answer" || verb.kind === "decline") {
      const row = yield* plane.requestOf(runId, verb.askId);
      if (Option.isNone(row)) return Option.none();
      const request = row.value;
      if (request.status !== "pending") {
        return Option.some(
          refusal("decided", `Request ${verb.askId} of run ${runId} is already ${request.status}.`),
        );
      }
      if (request.deadline > 0 && at >= request.deadline) {
        yield* plane.upsertRequest({ ...request, status: "expired", expiredAt: at });
        return Option.some(
          refusal("expired", `Request ${verb.askId} of run ${runId} expired before an answer.`),
        );
      }
      return Option.none();
    }
    return Option.none();
  }).pipe(Effect.orDie);

/** The decision the supervisor queued is the row's state until the child reports its own. */
const recordDecision = (
  plane: ControlPlane["Service"],
  runId: string,
  verb: ControlVerb,
  at: number,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (verb.kind === "gate") {
      const row = yield* plane.gateOf(runId, verb.gate);
      if (Option.isNone(row)) return;
      yield* plane.upsertGate({
        ...row.value,
        status: verb.decision === "approve" ? "approved" : "denied",
        decidedAt: at,
      });
    }
    if (verb.kind === "answer" || verb.kind === "decline") {
      const row = yield* plane.requestOf(runId, verb.askId);
      if (Option.isNone(row)) return;
      yield* plane.upsertRequest({
        ...row.value,
        status: verb.kind === "answer" ? "answered" : "cancelled",
        ...(verb.kind === "answer" ? { answer: verb.answer } : {}),
        decidedAt: at,
      });
    }
  }).pipe(Effect.orDie);

/**
 * A persisted plan row. `policy` is optional here and nowhere else: the frame requires
 * it, and a row written before the field existed is filled from the resolved
 * shipped list (D27, D32).
 */
const PersistedPlan = Schema.Struct({
  ...LaunchPlan.fields,
  policy: Schema.optional(ResolvedPolicy),
});

/** One stored row as a plan, with the resolved shipped policy when the row carries none. */
const withRecordedPolicy = (
  stored: typeof PersistedPlan.Type,
  shipped: ResolvedPolicy,
): LaunchPlan => ({ ...stored, policy: stored.policy ?? shipped });

/**
 * The policy a run records in its plan (or a nested launch inherits from its parent):
 * the recorded pair; a group run keeps its opening policy in its plan row, a legacy
 * group row without one inherits the router's resolved policy, and a plan row that
 * predates `policy` uses the shipped list. A config edit applies to new runs only (D25).
 */
const recordedPolicy = (
  plane: ControlPlane["Service"],
  shipped: ResolvedPolicy,
  fallback: ResolvedPolicy,
  parentRunId: string,
): Effect.Effect<ResolvedPolicy> =>
  Effect.gen(function* () {
    const stored = yield* plane.readPlan(parentRunId).pipe(Effect.orDie);
    if (Option.isNone(stored)) return fallback;
    const group = decodeGroupAccessPolicy(stored.value);
    if (Option.isSome(group)) return group.value;
    const decoded = Schema.decodeOption(Schema.fromJsonString(PersistedPlan))(stored.value);
    return Option.isNone(decoded) ? shipped : (decoded.value.policy ?? shipped);
  });

const failureMessage = (failure: { readonly message?: string; readonly _tag?: string }): string =>
  failure.message ?? failure._tag ?? "The launch was refused.";

const planRecord = (
  request: Extract<LaunchRequest, { readonly kind: "single" }>,
  definition: Parameters<typeof bindToolkit>[0],
  bound: BoundToolkit,
  runId: string,
  options: RouterOptions,
  policy: ResolvedPolicy,
): LaunchPlan => ({
  request,
  definition,
  toolkit: {
    definition: definition.name,
    runId,
    runTaskId: 0,
    childRunId: runId,
    approval: bound.approval,
    skills: bound.names.skills,
  },
  maxTurns: request.maxTurns ?? definition.maxTurns ?? options.defaultMaxTurns,
  prompt: request.task,
  policy,
});
