/* oxlint-disable effecttsgo/async-function -- `openSessionRuntime`, `openSupervisorRuntime` and `openReadOnlyReader` are the promise-shaped entries the host and the extension call */
/* oxlint-disable effecttsgo/node-builtin-import -- the supervisor derives its socket and control-plane paths synchronously, before any Effect runtime exists */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type {
  JsonObject,
  SessionDocFamilyToken,
  SessionDocToken,
  Storage,
} from "@earendil-works/pi-durable";
import { Harness, SessionFailed } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Ref,
  Result,
  Schedule,
  Scope,
} from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as FileSystem from "effect/FileSystem";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { ControlPlane, ControlPlaneLayer } from "./control/plane.ts";
import { ProjectionLayer } from "./control/projection.ts";
import type { GateRow, RequestRow } from "./control/schema.ts";
import { SessionRpc, type ResolvedPolicy } from "./transport/contract.ts";
import { sessionPathFor, sweep } from "./transport/endpoint.ts";
import { SocketServerLayer } from "./transport/socket.ts";
import { ChildLink, ChildLinkLayer } from "./runtime/link.ts";
import { SessionServer, LaunchCatalogLayer, SessionServerLayer } from "./runtime/session-server.ts";
import { ControlOutboxLayer } from "./runtime/outbox.ts";
import { type SpawnInvocation, SpawnerLayer } from "./runtime/spawner.ts";
import { Children, ChildrenLayer } from "./runtime/children.ts";
import { AdmissionServiceLayer } from "./runtime/admission-service.ts";
import { RunRouterLayer } from "./runtime/router.ts";
import {
  bindReadOnlyReader,
  ReadOnlyReader,
  type ReadOnlyReaderHandle,
  ReadOnlyReaderLayer,
} from "./runtime/reader.ts";
import { BrokerLayer } from "./runtime/broker.ts";
import { SettleBus, SettleBusLayer } from "./runtime/settle-bus.ts";
import {
  RETENTION_DEBOUNCE_MS,
  Retention,
  RetentionSignal,
  RetentionSignalLayer,
  RetentionLayer,
} from "./runtime/retention.ts";
import { GroupCoordinator, GroupCoordinatorLayer } from "./domain/orchestration/group.ts";
import { providerFor, providerUnavailable, unavailableModels } from "./runtime/provider.ts";
import { StoreLock, StoreLockLayer } from "./child/lock.ts";
import { makeFeed } from "./child/feed.ts";
import { BootFailed, ChildGraphBuilder } from "./child/main.ts";
import { childModels } from "./child/models.ts";
import type {
  SupervisorConfig,
  SupervisorGraphLayer,
  SupervisorHandle,
  SupervisorRuntime,
} from "./runtime/supervisor.ts";
import { createCatalogue, type DefinitionCatalogue } from "./domain/definitions.ts";
import { ModelSourceService, ModelSourceServiceLayer } from "./domain/model-source.ts";
import type { HostDefaults } from "./domain/orchestration/launch.ts";
import {
  SkillsCatalogue,
  SkillsCatalogueLayer,
  type SkillScan,
  type SkillsSource,
} from "./domain/skills.ts";
import { sessionViewOf, type SessionView } from "./domain/view.ts";
import type { DelegatesConfig } from "./runtime/config.ts";
import {
  ClockService,
  systemTimers,
  TimersService,
  type Timers,
  ClockServiceLayer,
  TimersServiceLayer,
} from "./runtime/clock.ts";
import {
  LogSinkService,
  LogSinkServiceLayer,
  fileLogSink,
  logReport,
  nullLogSink,
  reasonOf,
  sessionLogPath,
  type LogSink,
} from "./runtime/log.ts";
import {
  McpHostService,
  type McpClientFactory,
  type McpHost,
  McpHostServiceLayer,
  McpHostServiceAdoptLayer,
} from "./runtime/mcp.ts";
import { DurableBridge, type HarnessCalls, DurableBridgeLayer } from "./runtime/bridge.ts";
import { CommitService, CommitServiceLayer } from "./runtime/commit.ts";
import { DurableHarness, DurableHarnessLayer } from "./runtime/harness.ts";
import { makeRuntimeState, RUNTIME_STATE } from "./runtime/runtime-state.ts";
import { operationContext } from "./runtime/context.ts";
import { policyDiagnostics, readDelegatesConfig } from "./runtime/config.ts";
import { resolveRoots } from "./domain/policy.ts";
import { conversationEnv } from "./runtime/execution-env.ts";
import { makeSettleSignal } from "./domain/settlement.ts";
import { WorkflowService, WorkflowServiceLayer } from "./domain/orchestration/workflow.ts";
import {
  createDelegatesRegistry,
  installRunTasks,
  type DelegatesTasks,
} from "./runtime/extensions.ts";
import {
  buildSessionRuntime,
  isFamilyToken,
  SessionRuntimeTag,
  setTimerFrom,
  storePathFor,
  type HarnessParts,
  type RuntimeHolder,
  type SessionIdentity,
  type SessionRuntime,
} from "./runtime/session.ts";
import type {
  HandleAccessor,
  RunnableAccessor,
  SessionGraph,
  SessionGraphLayer,
  SessionHandle,
  SessionSeams,
} from "./runtime/handle.ts";
import { SessionCore } from "./runtime/handle.ts";
import { StorageError, StorageService, StorageServiceLayer } from "./runtime/storage.ts";
import {
  Inspector,
  type InspectorDeps,
  type InspectorReadFailed,
  InspectorLayer,
} from "./presentation/inspector.ts";

/**
 * The production inputs the session graph needs. The consumer supplies the skill
 * metadata in `skills`; the remaining seams (`storage`, `now`, `timers`, `log`,
 * `mcp`) have one way in, and a test double replaces them through a layer.
 */
export interface SessionConfig {
  readonly identity: SessionIdentity;
  readonly models: Models;
  readonly config?: DelegatesConfig;
  readonly catalogue?: DefinitionCatalogue;
  /** Read at each launch, as today. */
  readonly host?: () => HostDefaults;
  /**
   * The skill metadata this graph exposes. Required: the consumer supplies it.
   * The host extension scans Pi's configured skill paths and hands the result
   * here. A child graph receives the run's subset in its bootstrap frame instead.
   */
  readonly skills: SkillsSource;
  readonly sandbox?: CodemodeSandboxBase;
  /** The runtime reads `.pi/mcp.json` only when the project is trusted. */
  readonly projectTrusted?: boolean;
  readonly mcpFactory?: McpClientFactory;
  readonly notify?: (message: string) => void;
  /**
   * The policy a delegated child was claimed under, handed to its registry; absent
   * in the host session, whose own tools are never refused (D18).
   */
  readonly policy?: ResolvedPolicy;
}

/** The named doubles a seam layer may replace: one field per seam, and nothing else. */
export interface SeamDoubles {
  /** A storage instance instead of the session's sqlite file. */
  readonly storage?: Storage | undefined;
  readonly now?: (() => number) | undefined;
  readonly timers?: Timers | undefined;
  readonly log?: LogSink | undefined;
  /** Replaces the metadata source, for a test that scans other roots or holds a fixed list. */
  readonly skills?: SkillsSource | undefined;
  /** A connected host instead of the `mcp.json` scan. */
  readonly mcp?: McpHost | undefined;
}

/**
 * Every ambient seam the session reads; nothing that needs the opened harness.
 * A doubled seam replaces the production default in place, so a test builds the
 * same graph the entry does and every other seam stays production.
 */
export type DomainSeams =
  | ClockService
  | TimersService
  | LogSinkService
  | ModelSourceService
  | SkillsCatalogue
  | McpHostService;

/**
 * The seams a graph reads without a store: the clock, the timers, the sink,
 * the model source, skills and MCP. The supervisor graph builds this alone, so
 * a host read never opens a store.
 */
export const DomainSeamsLayer = (
  config: SessionConfig,
  doubles: SeamDoubles = {},
): Layer.Layer<DomainSeams> => {
  const base = Layer.mergeAll(
    ClockServiceLayer(doubles.now ?? Date.now),
    TimersServiceLayer(doubles.timers ?? systemTimers),
    LogSinkServiceLayer(doubles.log ?? nullLogSink),
    ModelSourceServiceLayer(config.models, config.host),
    SkillsCatalogueLayer(doubles.skills ?? config.skills),
  );
  const mcp =
    doubles.mcp === undefined
      ? McpHostServiceLayer({
          agentDir: config.identity.agentDir,
          cwd: config.identity.cwd,
          sessionDir: config.identity.sessionDir,
          projectTrusted: config.projectTrusted ?? false,
          catalogue: config.catalogue ?? createCatalogue([]),
          mcpFactory: config.mcpFactory,
          notify: config.notify,
        })
      : McpHostServiceAdoptLayer(doubles.mcp);
  return mcp.pipe(Layer.provideMerge(base));
};

export const SessionSeamsLayer = (
  config: SessionConfig,
  doubles: SeamDoubles = {},
): Layer.Layer<SessionSeams, StorageError> => {
  const storage = doubles.storage;
  const storageLayer = StorageServiceLayer(
    storage === undefined
      ? () => openNodeSqliteStorage(storePathFor(config.identity))
      : () => Promise.resolve(storage),
  );
  // The platform pair is a seam of its own: a delegated tool call canonicalises its
  // path with the FileSystem the graph carries, never with one it builds (D11).
  return Layer.mergeAll(
    storageLayer,
    NodeFileSystem.layer,
    NodePath.layer,
    DomainSeamsLayer(config, doubles),
  );
};

/**
 * The open sequence up to the bridge: read the config, install the
 * registry, open the harness, create the root conversation. Storage, clock,
 * timers, the log sink, skills, models and the MCP host arrive as seams.
 */
const openParts = (
  config: SessionConfig,
  current: Ref.Ref<HandleAccessor | undefined>,
): Effect.Effect<HarnessParts, never, SessionSeams> =>
  Effect.gen(function* () {
    const storage = yield* StorageService;
    const { now } = yield* ClockService;
    const timers = yield* TimersService;
    const log = yield* LogSinkService;
    const skills = yield* SkillsCatalogue;
    const modelSource = yield* ModelSourceService;
    const mcp = yield* McpHostService;
    const fs = yield* FileSystem.FileSystem;
    const delegatesConfig = config.config ?? readDelegatesConfig(config.identity.agentDir);
    for (const diagnostic of delegatesConfig.diagnostics) {
      log.write("warn", diagnostic.code, { detail: diagnostic.detail });
    }
    for (const diagnostic of yield* skills.diagnostics) {
      log.write("warn", diagnostic.code, { detail: diagnostic.detail });
    }

    const { state, setState, onState } = makeRuntimeState();
    const settle = makeSettleSignal();

    const holder: RuntimeHolder = {};
    const catalogue = config.catalogue ?? createCatalogue([]);
    let installedTasks: DelegatesTasks | undefined;
    const installed = createDelegatesRegistry(
      {
        skills,
        ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
        mcp,
        log,
        timers,
        filesystem: fs,
        session: current,
        ...(config.policy === undefined ? {} : { policy: config.policy }),
      },
      (registry) => {
        installedTasks = installRunTasks(registry, {
          skills,
          session: current,
          mcpPresence: () => holder.runtime?.mcpPresence,
          log,
          settle,
        });
      },
    );
    const tasks =
      installedTasks ??
      (() => {
        throw new Error("the run task install did not run");
      })();

    let opened: Harness | undefined;
    const openedParts = yield* Effect.tryPromise({
      try: () =>
        Harness.open(
          storage,
          {
            models: modelSource.models,
            registry: installed.registry,
            env: conversationEnv(config.identity.cwd),
            now,
            setTimer: setTimerFrom(timers),
            onReport: (report) => {
              logReport(log, report);
              if (report.kind === "storage_failed") {
                setState(RUNTIME_STATE.failing(reasonOf(report.error)));
              }
            },
          },
          BACKGROUND_CONTEXT,
        ),
      catch: (cause) => reasonOf(cause),
    }).pipe(
      Effect.tap((harness) =>
        Effect.sync(() => {
          opened = harness;
        }),
      ),
      Effect.flatMap((harness) =>
        Effect.promise(() =>
          harness.root(BACKGROUND_CONTEXT, { agent: { extensions: [], tools: [] } }),
        ).pipe(Effect.map((root) => ({ harness, root }))),
      ),
      // Both the harness and the registry's sandbox must stop when the open fails.
      Effect.onError(() =>
        Effect.flatMap(
          Effect.promise(() =>
            (opened === undefined
              ? storage.close(BACKGROUND_CONTEXT)
              : opened.close(BACKGROUND_CONTEXT)
            ).catch(() => undefined),
          ),
          () => Effect.promise(() => installed.sandbox.close().catch(() => undefined)),
        ),
      ),
      Effect.orDie,
    );
    const openedHarness = openedParts.harness;
    const openedRoot = openedParts.root;
    const calls: HarnessCalls = {
      call: (operation, signal) => {
        const now = state();
        if (now.kind === "failing" || now.kind === "closed") {
          return Promise.reject(new SessionFailed(new Error(now.reason ?? "the harness closed")));
        }
        return operation(operationContext(signal));
      },
    };

    const snapshot = <T extends JsonObject, I extends JsonValue>(
      token: SessionDocToken<T> | SessionDocFamilyToken<T, I>,
      key?: string,
    ): Promise<Readonly<T> | undefined> => {
      if (isFamilyToken(token)) {
        if (key === undefined) {
          return Promise.reject(new Error("A family document token needs a key."));
        }
        return openedHarness.snapshot(token, key, BACKGROUND_CONTEXT);
      }
      return openedHarness.snapshot(token, BACKGROUND_CONTEXT);
    };

    // The three closes, in order, as one effect: the graph's scope runs it once.
    // It runs after the store's own close; the MCP host belongs to the seam
    // layer, which disposes after this layer.
    const close: Effect.Effect<void> = Effect.flatMap(
      Effect.promise(() => openedHarness.close(BACKGROUND_CONTEXT)),
      () => Effect.promise(() => installed.sandbox.close().catch(() => undefined)),
    );

    return {
      storePath: storePathFor(config.identity),
      sessionId: config.identity.sessionId,
      harness: openedHarness,
      root: openedRoot,
      calls,
      config: delegatesConfig,
      log,
      registry: installed.registry,
      tasks,
      catalogue,
      host: modelSource.host,
      sandbox: installed.sandbox,
      skills,
      mcp,
      mcpPresence: mcp.presence,
      now,
      timers,
      settle,
      state,
      setState,
      onState,
      snapshot,
      close,
      holder,
    };
  });

const HarnessLayer = (config: SessionConfig, current: Ref.Ref<HandleAccessor | undefined>) =>
  Layer.effect(
    SessionCore,
    // Layer.effect runs this in the layer's scope, so dispose runs the close effect.
    Effect.acquireRelease(openParts(config, current), (core) => core.close),
  );

/**
 * The two graph nodes a test may replace. The harness entry replaces the
 * production binding outright; it never merges with it, because two harness
 * bindings would open the real store twice.
 */
export interface GraphOverlay {
  /**
   * The workflow service layer unless a test counts its construction. It reads the
   * runtime and, since the script methods converted, the two graph-internal tags.
   */
  readonly workflow?: Layer.Layer<
    WorkflowService,
    never,
    SessionRuntimeTag | DurableHarness | CommitService
  >;
  /** Replaces the production `DurableHarness` binding; built after the bridge. */
  readonly harness?: Layer.Layer<DurableHarness, never, SessionCore | DurableBridge>;
}

/**
 * seams → harness → bridge → runtime → workflow: one scope, one owner, finalizers in
 * the runtime's own scope. The harness service and the commit service are
 * graph-internal nodes between the bridge and the runtime.
 */
export const SessionGraphFromConfigLayer = (
  config: SessionConfig,
  current: Ref.Ref<HandleAccessor | undefined>,
  seams?: Layer.Layer<SessionSeams, StorageError>,
  overlay: GraphOverlay = {},
): SessionGraphLayer => {
  const BridgeLayer = Layer.unwrap(
    SessionCore.pipe(Effect.map((core) => DurableBridgeLayer(core.calls))),
  );
  // The read service and the commit service are graph-internal: no seam field
  // names them, and a test substitutes the harness binding through the overlay.
  const HarnessServiceLayer =
    overlay.harness ??
    Layer.unwrap(SessionCore.pipe(Effect.map((core) => DurableHarnessLayer(core.harness))));
  const ServicesLayer = Layer.mergeAll(
    BridgeLayer,
    // Memoised per layer value: one `BridgeLayer`, one build, one bridge.
    HarnessServiceLayer.pipe(Layer.provide(BridgeLayer)),
    // Built after the bridge, composed beside the harness service.
    CommitServiceLayer.pipe(Layer.provide(BridgeLayer)),
  );
  const RuntimeLayer = Layer.effect(
    SessionRuntimeTag,
    // The assembly reads the bridge and the harness service from the graph.
    SessionCore.pipe(Effect.flatMap((core) => buildSessionRuntime(core))),
  );
  return Layer.merge(
    RuntimeLayer,
    (overlay.workflow ?? WorkflowServiceLayer).pipe(Layer.provide(RuntimeLayer)),
  ).pipe(
    Layer.provideMerge(ServicesLayer),
    Layer.provideMerge(HarnessLayer(config, current)),
    // replaced, never merged: `Layer.mergeAll` would build both sides and open the real store
    Layer.provideMerge(seams ?? SessionSeamsLayer(config)),
  );
};

/**
 * One session-scoped runtime of the graph; the handle closes through its finalizers.
 *
 * A build that fails releases everything it acquired first: the layer machinery
 * closes those finalizers, so there is nothing to dispose by hand. Nothing else
 * can fail between the build and the handle.
 */
export const openSessionRuntime = async (
  config: SessionConfig,
  current: Ref.Ref<HandleAccessor | undefined> = Ref.makeUnsafe<HandleAccessor | undefined>(
    undefined,
  ),
  seams?: Layer.Layer<SessionSeams, StorageError>,
  overlay?: GraphOverlay,
): Promise<SessionHandle> => {
  const managed = ManagedRuntime.make(SessionGraphFromConfigLayer(config, current, seams, overlay));
  const resolved = await managed.runPromise(SessionRuntimeTag);
  const handle: SessionHandle = {
    runtime: resolved,
    run: (effect) =>
      managed.contextEffect.pipe(
        Effect.orDie,
        Effect.flatMap((context) => Effect.provide(effect, context)),
      ),
    close: () => managed.dispose(),
  };
  // Filled before the entry can observe a half-open session.
  current.pipe(Ref.set<HandleAccessor | undefined>(handle), Effect.runSync);
  return handle;
};

/**
 * The read-only reader bound to one file: the refused session's control plane,
 * or one recorded run store. It is the only party that opens a store it does
 * not own, and it opens it read-only at the storage level.
 */
export const openReadOnlyReader = (path: string): ReadOnlyReaderHandle =>
  bindReadOnlyReader(ReadOnlyReader.make(), path);

/** One activation: a fresh inspector in its own scope, inside the session's graph. */
export interface InspectorActivation {
  readonly service: Inspector["Service"];
  /** Runs one effect inside the session graph, with the activation's scope still open. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, SessionGraph>) => Promise<A>;
  /** Forks into the activation's scope; the scope interrupts whatever it still holds. */
  readonly fork: (
    effect: Effect.Effect<void, never, SessionGraph>,
  ) => Promise<Fiber.Fiber<void, never>>;
  /** Interrupts one forked fiber before the scope closes, so teardown can order the steps. */
  readonly interrupt: (fiber: Fiber.Fiber<void, never>) => Promise<void>;
  /** Runs the scope's finalizers: every observation detaches, once. */
  readonly close: () => Promise<void>;
}

/** The activation's operations, all through the session graph and its one scope. */
const activationOf = (
  handle: RunnableAccessor,
  scope: Scope.Closeable,
  service: Inspector["Service"],
): InspectorActivation => ({
  service,
  run: (effect) => Effect.runPromise(handle.run(effect)),
  fork: (effect) => Effect.runPromise(handle.run(Effect.forkIn(effect, scope))),
  interrupt: (fiber) => Effect.runPromise(handle.run(Fiber.interrupt(fiber))),
  close: () => Effect.runPromise(handle.run(Scope.close(scope, Exit.void))),
});

/**
 * One activation of the inspector: `Layer.fresh` keeps a second press from
 * reusing the session's memoised instance, whose `finish` already ran.
 */
export const openInspectorActivation = (
  handle: RunnableAccessor,
  deps: Omit<InspectorDeps, "runtime">,
): Effect.Effect<InspectorActivation, InspectorReadFailed> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make("sequential");
    const context = yield* handle.run(
      Effect.provideService(
        InspectorLayer({ runtime: handle.runtime, ...deps }).pipe(Layer.fresh, Layer.build),
        Scope.Scope,
        scope,
      ),
    );
    return activationOf(handle, scope, Context.get(context, Inspector));
  });

/** The supervisor's generation: its pid unless a test names one. */
const supervisorGeneration = (config: Pick<SupervisorConfig, "identity" | "generation">): string =>
  config.generation ?? String(process.pid);

/** The one session socket path, derived from the session and the supervisor generation. */
export const supervisorSocketPath = (
  config: Pick<SupervisorConfig, "identity" | "generation">,
): string =>
  sessionPathFor({
    sessionId: config.identity.sessionId,
    sessionDir: config.identity.sessionDir,
    generation: supervisorGeneration(config),
  });

/** The supervisor's own control plane, beside the session's per-run stores. */
export const supervisorControlPlanePath = (config: Pick<SupervisorConfig, "identity">): string =>
  join(config.identity.sessionDir, "delegates-control.sqlite");

/**
 * The refused session's one read: the control plane opened read-only, its rows
 * as the unchanged session view. The layer is built here, so the extension
 * never builds one from its own scope.
 */
export const readPlaneView = async (path: string): Promise<SessionView> =>
  openReadOnlyReader(path)
    .readPlane((tx) => tx.allRuns().pipe(Effect.orDie))
    .pipe(Effect.map(sessionViewOf), Effect.runPromise);

/** The park rows one read returns: both kinds, from the one plane. */
export interface PlaneParks {
  readonly gates: readonly GateRow[];
  readonly requests: readonly RequestRow[];
}

/**
 * A park alert's one read: the control plane opened read-only and its gate and
 * request rows. The layer is built here, so a watcher in the extension never
 * builds one from its own scope and never opens the supervisor's graph.
 */
export const readPlaneParks = async (path: string): Promise<PlaneParks> =>
  Effect.runPromise(
    openReadOnlyReader(path).readPlane((tx) =>
      Effect.all({ gates: tx.allGates(), requests: tx.allRequests() }, { concurrency: 1 }).pipe(
        Effect.orDie,
      ),
    ),
  );

/**
 * The accessor a built graph hands to everything that reads the session later: the
 * runtime, and one crossing into the graph's own context. The child fills it too,
 * because its run task, gates and toolkit resolve the session through it.
 */
export const accessorOf = (
  context: Context.Context<SessionGraph>,
  runtime: SessionRuntime,
): HandleAccessor => ({
  runtime,
  run: (effect) => Effect.provide(effect, context),
});

/** The directory the per-run stores live in, and the sweep's lock registry. */
export const supervisorRunStoreDir = (config: Pick<SupervisorConfig, "identity">): string =>
  join(config.identity.sessionDir, "runs");

/** The child's graph builder: its store opens here, after the lock. */
export const ChildGraphBuilderFromInvocationLayer = (
  invocation: SpawnInvocation,
): Layer.Layer<ChildGraphBuilder, never, ChildLink | ClockService | LogSinkService> =>
  Layer.effect(
    ChildGraphBuilder,
    Effect.gen(function* () {
      const link = yield* ChildLink;
      const { now } = yield* ClockService;
      // The child's own sink, so a policy refusal reaches the session's log file: the
      // graph builds its seams below, and a fresh default sink would drop the line.
      const sink = yield* LogSinkService;
      const delegates = readDelegatesConfig(invocation.agentDir);
      const feed = yield* makeFeed({
        link,
        runId: invocation.runId,
        token: invocation.token,
        now,
      });
      return ChildGraphBuilder.of({
        // The store opens here, after the lock: the exclusive create is the writer's gate.
        build: Effect.fn("ChildGraphBuilder.build")(function* (frame) {
          const resolved = childModels(frame.provider);
          if (Result.isFailure(resolved)) {
            return yield* BootFailed.make({
              detail: resolved.failure.message,
              exitCode: 1,
            });
          }
          const config: SessionConfig = {
            identity: {
              sessionId: invocation.sessionId,
              sessionDir: dirname(invocation.storePath),
              cwd: invocation.cwd,
              agentDir: invocation.agentDir,
            },
            models: resolved.success,
            config: delegates,
            // The frame the supervisor answered with is the only policy source: a
            // file the child can edit widens nothing (D18, D24).
            policy: frame.policy,
            catalogue: createCatalogue([frame.plan.definition]),
            // The frame is the only skill source a child reads: it cannot import
            // Pi's host package, and the supervisor already selected this run's names.
            skills: { skills: frame.skills, diagnostics: [] } satisfies SkillScan,
            host: () => ({
              model: {
                provider: frame.provider.provider,
                modelId: frame.provider.model,
              },
              thinkingLevel: frame.plan.definition.thinkingLevel ?? "off",
            }),
          };
          const storage = yield* Effect.tryPromise({
            try: () => openNodeSqliteStorage(invocation.storePath),
            catch: () => BootFailed.make({ detail: "store open failed", exitCode: 1 }),
          });
          const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
          // The child's one link is provided by name: a workflow script's launch crosses it.
          const context = yield* Layer.build(
            SessionGraphFromConfigLayer(
              config,
              current,
              SessionSeamsLayer(config, { storage, log: sink }),
            ).pipe(Layer.provideMerge(Layer.succeed(ChildLink, link))),
          ).pipe(
            Effect.mapError(() => BootFailed.make({ detail: "graph open failed", exitCode: 1 })),
          );
          const runtime = Context.get(context, SessionRuntimeTag);
          // The run task, the gates and the toolkit read the session through this ref,
          // exactly as the host's open fills it. Without it every read dies "not ready",
          // and the run task faults before it reaches a model.
          yield* Ref.set(current, accessorOf(context as Context.Context<SessionGraph>, runtime));
          const session = yield* Ref.get(current);
          if (session === undefined) {
            return yield* BootFailed.make({
              detail: "graph opened without a session accessor",
              exitCode: 1,
            });
          }
          return {
            feed,
            frame,
            context,
            runtime,
            session,
            heartbeatMs: delegates.process.heartbeatMs,
          };
        }),
      });
    }),
  );

/** The child's graph: one link, one lock and the store the child opens for itself. */
export const ChildRuntimeLayer = (
  invocation: SpawnInvocation,
): Layer.Layer<ChildLink | StoreLock | ChildGraphBuilder | LogSinkService | ClockService> => {
  // The child logs to the session's own file, beside the supervisor's lines: a child
  // that fails must say so somewhere a person can read.
  const base = Layer.mergeAll(
    LogSinkServiceLayer(fileLogSink(sessionLogPath(invocation.storePath))),
    ClockServiceLayer(Date.now),
  );
  const link = ChildLinkLayer(invocation.socketPath);
  const lock = StoreLockLayer.pipe(Layer.provide(base));
  const builder = ChildGraphBuilderFromInvocationLayer(invocation).pipe(
    Layer.provideMerge(Layer.mergeAll(base, link)),
  );
  return Layer.mergeAll(link, lock, builder, base);
};

/**
 * The retention watch: the pass a closed run deserves, debounced on the Clock so
 * a burst of terminals inside one window is one pass. The first pass runs at
 * supervisor open; this one runs after the terminal reaction's quiet window.
 */
export const RetentionWatchLayer = (
  debounceMs: number,
): Layer.Layer<never, never, Retention | RetentionSignal> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const retention = yield* Retention;
      const signal = yield* RetentionSignal;
      yield* Effect.forever(signal.burst(debounceMs).pipe(Effect.andThen(retention.prune))).pipe(
        Effect.forkScoped,
      );
    }),
  );

/**
 * The idle watch: once per beat interval, ask the reap guard about every running
 * row. A child this supervisor holds and that stopped beating is reaped for
 * idleness; the row stays `running`, so a later action re-derives it.
 */
export const IdleWatchLayer = (
  heartbeatMs: number,
): Layer.Layer<never, never, Children | ControlPlane> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const children = yield* Children;
      const plane = yield* ControlPlane;
      yield* Effect.repeat(
        Effect.gen(function* () {
          const rows = yield* plane.allRuns().pipe(Effect.orDie);
          for (const row of rows) {
            if (row.status !== "running") continue;
            yield* children.evaluateIdle(row.runId).pipe(Effect.ignore);
          }
        }),
        Schedule.spaced(Duration.millis(heartbeatMs)),
      ).pipe(Effect.forkScoped);
    }),
  );

/**
 * The supervisor's graph: the control plane, the projection, the four handlers
 * served over the one session socket, the spawner and the seams. The child
 * graph is a sibling builder in this same file, never a second root.
 */
export const makeSupervisorGraph = (config: SupervisorConfig): SupervisorGraphLayer => {
  const log = config.log ?? nullLogSink;
  const socketPath = supervisorSocketPath(config);
  const controlPlanePath = supervisorControlPlanePath(config);
  const delegates = config.config ?? readDelegatesConfig(config.identity.agentDir);

  // The host reads skills and MCP through the same seams as a session, but no
  // storage layer exists here, so no run store can open.
  const domain = DomainSeamsLayer(
    {
      identity: config.identity,
      models: config.models ?? unavailableModels,
      ...(config.catalogue === undefined ? {} : { catalogue: config.catalogue }),
      ...(config.host === undefined ? {} : { host: config.host }),
      skills: config.skills,
      ...(config.projectTrusted === undefined ? {} : { projectTrusted: config.projectTrusted }),
      ...(config.notify === undefined ? {} : { notify: config.notify }),
    },
    { log },
  );
  const base = Layer.mergeAll(
    ControlPlaneLayer(controlPlanePath),
    ReadOnlyReaderLayer,
    LaunchCatalogLayer,
    domain,
    NodeFileSystem.layer,
    NodePath.layer,
  );
  const projection = ProjectionLayer.pipe(Layer.provideMerge(base));
  const outbox = ControlOutboxLayer({
    feedDepth: delegates.process.feedDepth,
    ackTimeoutMs: delegates.process.controlAckTimeoutMs,
  }).pipe(Layer.provideMerge(base));
  const spawner = SpawnerLayer(delegates.process.childRuntime, delegates.policy.env).pipe(
    Layer.provideMerge(base),
  );
  const children = ChildrenLayer({
    entry: join(import.meta.dirname, "child/launcher.mjs"),
    socketPath,
    agentDir: config.identity.agentDir,
    sessionId: config.identity.sessionId,
    cwd: config.identity.cwd,
    runStoreDir: supervisorRunStoreDir(config),
    handshakeTimeoutMs: delegates.process.handshakeTimeoutMs,
    spawnTimeoutMs: delegates.process.spawnTimeoutMs,
    heartbeatMs: delegates.process.heartbeatMs,
    idleMs: delegates.process.idleMs,
    log,
  }).pipe(Layer.provideMerge(Layer.mergeAll(spawner, base)));
  const broker = BrokerLayer(config.notify === undefined ? {} : { notify: config.notify }).pipe(
    Layer.provideMerge(base),
  );
  // The two tables the handlers read; the session server is built last, because it
  // requires the router and the settle bus rather than owning them.
  const tables = Layer.mergeAll(projection, outbox, spawner, children, broker, base);
  const admission = AdmissionServiceLayer({
    laneCap: delegates.laneCap,
    sessionCeiling: delegates.sessionCeiling,
    pollMs: 1_000,
  }).pipe(Layer.provideMerge(tables));
  const routing = Layer.unwrap(
    Effect.gen(function* () {
      const skills = yield* SkillsCatalogue;
      const mcp = yield* McpHostService;
      // The one resolve site: each root is canonicalised here once, and both the
      // router and the group coordinator use the pair it saw, so a child never
      // widens its own rules (D2, D18, D31).
      const policy = yield* resolveRoots(delegates.policy, {
        agentDir: config.identity.agentDir,
      });
      // The run tools are registered here so a workflow definition's toolkit binds:
      // the supervisor only records the names in a plan and never calls one, and the
      // empty session holder is what says so. No run task is installed either way.
      const session = yield* Ref.make<HandleAccessor | undefined>(undefined);
      const installed = createDelegatesRegistry({ skills, mcp, log, session });
      const host =
        config.host ?? (() => ({ model: { provider: "", modelId: "" }, thinkingLevel: "low" }));
      const router = RunRouterLayer({
        identity: config.identity,
        host,
        catalogue: config.catalogue ?? createCatalogue([]),
        skills,
        registry: installed.registry,
        presence: mcp.presence,
        childEntry: join(import.meta.dirname, "child/launcher.mjs"),
        socketPath,
        defaultMaxTurns: delegates.maxTurns,
        policy,
        // A policy entry that does not work refuses every claim, before a child exists (D33, D40).
        policyDiagnostics: policyDiagnostics(delegates),
        providerFor: config.models === undefined ? providerUnavailable : providerFor(config.models),
      });
      const groups = GroupCoordinatorLayer({ host, policy });
      return Layer.merge(router, groups.pipe(Layer.provide(router)));
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(tables, children, admission)));
  const settleBus = SettleBusLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(tables, routing, children)),
  );
  // The terminal reaction: a closed run notes the fact, and the debounced pass follows.
  const retentionSignal = RetentionSignalLayer;
  const sessionServer = SessionServerLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(tables, routing, settleBus, retentionSignal)),
  );
  const idleWatch = IdleWatchLayer(delegates.process.heartbeatMs).pipe(
    Layer.provideMerge(Layer.mergeAll(children, base)),
  );
  const retention = RetentionLayer({
    runStoreDir: supervisorRunStoreDir(config),
    windowMs: delegates.retention.windowMs,
    log,
  }).pipe(Layer.provideMerge(tables));
  const retentionWatch = RetentionWatchLayer(RETENTION_DEBOUNCE_MS).pipe(
    Layer.provideMerge(Layer.mergeAll(retention, retentionSignal)),
  );
  const seams = Layer.mergeAll(
    tables,
    children,
    admission,
    broker,
    routing,
    settleBus,
    sessionServer,
    idleWatch,
    retention,
    retentionSignal,
    retentionWatch,
  );

  const handlers = SessionRpc.toLayer(
    Effect.map(SessionServer, (server) => ({
      bootstrap: server.bootstrap,
      publish: server.publish,
      launchRun: server.launchRun,
      control: server.control,
    })),
  );
  const protocol = RpcServer.layerProtocolSocketServer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(SocketServerLayer(socketPath, log), RpcSerialization.layerSchemaBinary()),
    ),
  );
  const bound = RpcServer.layer(SessionRpc).pipe(
    Layer.provideMerge(protocol),
    Layer.provideMerge(handlers),
  );
  return bound.pipe(Layer.provideMerge(seams), Layer.orDie);
};

/**
 * One supervisor runtime: sweep what a dead supervisor left, bind the one
 * socket, open the plane, reclaim and kill what no live table holds, deliver
 * every settle the plane still owes, and expose the handle. The host calls this
 * at `session_start`; the start passes spawn nothing. The one exception is a
 * group this supervisor still owes work: its rows are its only memory, so a
 * queued member is claimed before the handle exists.
 */
export const openSupervisorRuntime = async (
  config: SupervisorConfig,
): Promise<SupervisorHandle> => {
  const log = config.log ?? nullLogSink;
  const delegates = config.config ?? readDelegatesConfig(config.identity.agentDir);
  for (const diagnostic of delegates.diagnostics) {
    log.write("warn", diagnostic.code, { detail: diagnostic.detail });
  }
  const runStoreDir = supervisorRunStoreDir(config);
  // The path the layout before the process boundary wrote: the session graph's own
  // store. Nothing reads it, nothing is migrated and nothing is deleted; one line
  // names it, and the fresh control plane below starts in its place.
  const legacyStorePath = storePathFor(config.identity);
  if (existsSync(legacyStorePath)) {
    log.write("info", "store.legacy", {
      path: legacyStorePath,
      layout: `${supervisorControlPlanePath(config)} + ${join(runStoreDir, "<runId>.sqlite")}`,
    });
  }
  // Owner-only: a run store holds the prompt, the answer and the tool output, and
  // the session directory is not this package's to narrow.
  mkdirSync(runStoreDir, { recursive: true, mode: 0o700 });
  // `mode` applies to a directory this call creates; an older build's directory is
  // already there, so narrow it explicitly. Best effort: a failure leaves it as is.
  try {
    chmodSync(runStoreDir, 0o700);
  } catch {
    // A directory this process cannot narrow still holds files only it can read.
  }

  const sweeper = ManagedRuntime.make(
    Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, LogSinkServiceLayer(log)),
  );
  await sweeper.runPromise(sweep([config.identity.sessionDir, runStoreDir]));
  await sweeper.dispose();

  const managed = ManagedRuntime.make(makeSupervisorGraph(config));
  // Open the plane first, then the start passes over it: the sweep reads the lock
  // files a dead supervisor's children left, the settle pass redelivers what an
  // applied-control cursor never reached, and the expiry pass marks what went past
  // its deadline. None of them starts a child. The group pass below does: an open
  // group is work this supervisor still owes, so a queued member is claimed now.
  await managed.runPromise(
    Effect.gen(function* () {
      yield* ControlPlane;
      yield* Effect.flatMap(Children, (children) => children.sweepOrphans);
      yield* Effect.flatMap(SettleBus, (bus) => bus.pass);
      // Expiry moves to the supervisor: a pending gate or request past its deadline
      // is marked at open, on the same clock the fold reads.
      const { now: clock } = yield* ClockService;
      const expired = yield* Effect.flatMap(ControlPlane, (plane) =>
        plane.sweepExpired(clock()).pipe(Effect.orDie),
      );
      if (expired > 0) log.write("info", "expiry.swept", { count: expired });
      // A group holds no process, so a restart re-derives every open one from its
      // rows: only a member the rows still call queued is claimed, never twice.
      const groups = yield* GroupCoordinator;
      for (const group of yield* Effect.flatMap(ControlPlane, (plane) =>
        plane.allGroups().pipe(Effect.orDie),
      )) {
        if (group.status !== "open") continue;
        yield* groups.resume(group.groupId);
        log.write("info", "group.resumed", { groupId: group.groupId });
      }
      // After the sweep and before the handle: a closed run whose window has
      // closed loses its store, its trace rows, its run-to-store row and its lock.
      yield* Effect.flatMap(Retention, (retention) => retention.prune);
    }),
  );

  const runtime: SupervisorRuntime = {
    sessionId: config.identity.sessionId,
    sessionDir: config.identity.sessionDir,
    socketPath: supervisorSocketPath(config),
    controlPlanePath: supervisorControlPlanePath(config),
    runStoreDir,
    log,
    config: delegates,
  };
  return {
    runtime,
    run: (effect) =>
      managed.contextEffect.pipe(
        Effect.orDie,
        Effect.flatMap((context) => Effect.provide(effect, context)),
      ),
    close: () => managed.dispose(),
  };
};
