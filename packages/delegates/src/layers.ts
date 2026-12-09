/* oxlint-disable effecttsgo/async-function -- `openSessionRuntime`, `openReadOnlyRuntime` and the viewer's `close` are the promise-shaped session entry the host and the extension call */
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
import { Context, Effect, Exit, Fiber, Layer, ManagedRuntime, Ref, Scope } from "effect";
import { createCatalogue, type DefinitionCatalogue } from "./domain/definitions.ts";
import { ModelSourceService } from "./domain/model-source.ts";
import type { HostDefaults } from "./domain/orchestration/launch.ts";
import { SkillsCatalogue, type SkillRoots } from "./domain/skills.ts";
import type { ViewPort } from "./domain/view.ts";
import { refusingSandbox } from "./domain/orchestration/workflow-section.ts";
import type { DelegatesConfig } from "./runtime/config.ts";
import { ClockService, systemTimers, TimersService, type Timers } from "./runtime/clock.ts";
import { LogSinkService, nullLogSink, type LogSink } from "./runtime/log.ts";
import { McpHostService, type McpClientFactory, type McpHost } from "./runtime/mcp.ts";
import { DurableBridge, type HarnessCalls } from "./runtime/bridge.ts";
import { CommitService } from "./runtime/commit.ts";
import { DurableHarness } from "./runtime/harness.ts";
import { makeRuntimeState } from "./runtime/runtime-state.ts";
import { operationContext } from "./runtime/context.ts";
import { reasonOf } from "./runtime/log.ts";
import type { AdmissionHost } from "./domain/orchestration/admission.ts";
import { readDelegatesConfig } from "./runtime/config.ts";
import { conversationEnv } from "./runtime/execution-env.ts";
import { logReport } from "./runtime/log.ts";
import { makeSettleSignal } from "./domain/settlement.ts";
import { WorkflowService } from "./domain/orchestration/workflow.ts";
import { createDelegatesRegistry } from "./runtime/extensions.ts";
import {
  buildSessionRuntime,
  isFamilyToken,
  SessionRuntimeTag,
  setTimerFrom,
  storePathFor,
  type HarnessParts,
  type RuntimeHolder,
  type SessionIdentity,
} from "./runtime/session.ts";
import type {
  HandleAccessor,
  SessionGraph,
  SessionGraphLayer,
  SessionHandle,
  SessionSeams,
} from "./runtime/handle.ts";
import { SessionCore } from "./runtime/handle.ts";
import { StorageError, StorageService } from "./runtime/storage.ts";
import {
  Inspector,
  type InspectorDeps,
  type InspectorReadFailed,
} from "./presentation/inspector.ts";

/**
 * The production inputs the session graph needs. Not an alias for the old
 * override bag: no seam field (`storage`, `now`, `timers`, `log`, `skills`,
 * `mcp`) lives here, so a test double has exactly one way in, and it is a
 * layer.
 */
export interface SessionConfig {
  readonly identity: SessionIdentity;
  readonly models: Models;
  readonly config?: DelegatesConfig;
  readonly catalogue?: DefinitionCatalogue;
  /** Read at each launch, as today. */
  readonly host?: () => HostDefaults;
  /** Extra skill paths; the seam layer builds the roots from the identity. */
  readonly skillsRoots?: readonly string[];
  readonly sandbox?: CodemodeSandboxBase;
  /** The runtime reads `.pi/mcp.json` only when the project is trusted. */
  readonly projectTrusted?: boolean;
  readonly mcpFactory?: McpClientFactory;
  readonly notify?: (message: string) => void;
}

/** The roots Pi scans for skills, from the identity and the config's extra paths. */
const rootsFor = (config: SessionConfig): SkillRoots => ({
  cwd: config.identity.cwd,
  agentDir: config.identity.agentDir,
  skillPaths: config.skillsRoots ?? [],
});

/** The named doubles a seam layer may replace: one field per seam, and nothing else. */
export interface SeamDoubles {
  /** A storage instance instead of the session's sqlite file. */
  readonly storage?: Storage | undefined;
  readonly now?: (() => number) | undefined;
  readonly timers?: Timers | undefined;
  readonly log?: LogSink | undefined;
  /** The full roots, when a test scans a directory that is not the identity's. */
  readonly skills?: SkillRoots | undefined;
  /** A connected host instead of the `mcp.json` scan. */
  readonly mcp?: McpHost | undefined;
}

/**
 * Every ambient seam the session reads; nothing that needs the opened harness.
 * A doubled seam replaces the production default in place, so a test builds the
 * same graph the entry does and every other seam stays production.
 */
export const makeSessionSeams = (
  config: SessionConfig,
  doubles: SeamDoubles = {},
): Layer.Layer<SessionSeams, StorageError> => {
  const storage = doubles.storage;
  const base = Layer.mergeAll(
    StorageService.layer(
      storage === undefined
        ? () => openNodeSqliteStorage(storePathFor(config.identity))
        : () => Promise.resolve(storage),
    ),
    ClockService.layer(doubles.now ?? Date.now),
    TimersService.layer(doubles.timers ?? systemTimers),
    LogSinkService.layer(doubles.log ?? nullLogSink),
    ModelSourceService.layer(config.models, config.host),
    SkillsCatalogue.layer(doubles.skills ?? rootsFor(config)),
  );
  const mcp =
    doubles.mcp === undefined
      ? McpHostService.layer({
          agentDir: config.identity.agentDir,
          cwd: config.identity.cwd,
          sessionDir: config.identity.sessionDir,
          projectTrusted: config.projectTrusted ?? false,
          catalogue: config.catalogue ?? createCatalogue([]),
          mcpFactory: config.mcpFactory,
          notify: config.notify,
        })
      : McpHostService.adopt(doubles.mcp);
  return mcp.pipe(Layer.provideMerge(base));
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
    const now = yield* ClockService;
    const timers = yield* TimersService;
    const log = yield* LogSinkService;
    const skills = yield* SkillsCatalogue;
    const modelSource = yield* ModelSourceService;
    const mcp = yield* McpHostService;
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
    const admission: AdmissionHost = {
      inspect: () => {
        if (holder.runtime === undefined) {
          return Promise.reject(new Error("the harness is not open"));
        }
        return holder.runtime.harness.inspect(BACKGROUND_CONTEXT);
      },
      caps: () => ({
        laneCap: delegatesConfig.laneCap,
        sessionCeiling: delegatesConfig.sessionCeiling,
      }),
      pollMs: 1000,
    };
    const installed = createDelegatesRegistry({
      admission,
      skills,
      ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
      mcp,
      log,
      timers,
      mcpPresence: () => holder.runtime?.mcpPresence,
      session: current,
      settle,
    });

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
                setState({ kind: "failing", reason: reasonOf(report.error) });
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
      tasks: installed.tasks,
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
export const makeSessionGraph = (
  config: SessionConfig,
  current: Ref.Ref<HandleAccessor | undefined>,
  seams?: Layer.Layer<SessionSeams, StorageError>,
  overlay: GraphOverlay = {},
): SessionGraphLayer => {
  const BridgeLayer = Layer.unwrap(
    Effect.map(SessionCore, (core) => DurableBridge.layer(core.calls)),
  );
  // The read service and the commit service are graph-internal: no seam field
  // names them, and a test substitutes the harness binding through the overlay.
  const HarnessServiceLayer =
    overlay.harness ??
    Layer.unwrap(Effect.map(SessionCore, (core) => DurableHarness.layer(core.harness)));
  const ServicesLayer = Layer.mergeAll(
    BridgeLayer,
    // Memoised per layer value: one `BridgeLayer`, one build, one bridge.
    HarnessServiceLayer.pipe(Layer.provide(BridgeLayer)),
    // Built after the bridge, composed beside the harness service.
    CommitService.layer.pipe(Layer.provide(BridgeLayer)),
  );
  const RuntimeLayer = Layer.effect(
    SessionRuntimeTag,
    // The assembly reads the bridge and the harness service from the graph.
    Effect.flatMap(SessionCore, (core) => buildSessionRuntime(core)),
  );
  return Layer.merge(
    RuntimeLayer,
    (overlay.workflow ?? WorkflowService.layer).pipe(Layer.provide(RuntimeLayer)),
  ).pipe(
    Layer.provideMerge(ServicesLayer),
    Layer.provideMerge(HarnessLayer(config, current)),
    // replaced, never merged: `Layer.mergeAll` would build both sides and open the real store
    Layer.provideMerge(seams ?? makeSessionSeams(config)),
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
  const managed = ManagedRuntime.make(makeSessionGraph(config, current, seams, overlay));
  const resolved = await managed.runPromise(SessionRuntimeTag);
  const handle: SessionHandle = {
    runtime: resolved,
    run: (effect) =>
      Effect.flatMap(Effect.orDie(managed.contextEffect), (context) =>
        Effect.provide(effect, context),
      ),
    close: () => managed.dispose(),
  };
  // Filled before the entry can observe a half-open session.
  Effect.runSync(Ref.set(current, handle));
  return handle;
};

/**
 * The read-only viewer: a viewer reads runs and cannot start or control one.
 * It carries the port's values and one promise mirror of `SessionHandle.run`,
 * bound to the viewer's own `DurableHarness` service.
 */
export type ReadOnlyRuntime = ViewPort & {
  readonly run: <A, E>(effect: Effect.Effect<A, E, DurableHarness | DurableBridge>) => Promise<A>;
  readonly close: () => Promise<void>;
};

/**
 * The read-only viewer path: it opens an existing store, exposes only reads and
 * runs no task. The registry gets no session runtime, so it installs no run
 * tools. The refused `/delegates` reader opens it; `session.test.ts` proves reads
 * succeed and writes are refused.
 */
export const openReadOnlyRuntime = async (options: {
  readonly storePath: string;
  readonly models: Models;
  /** Overrides the refusing sandbox in tests. */
  readonly sandbox?: CodemodeSandboxBase;
}): Promise<ReadOnlyRuntime> => {
  const storage = await openNodeSqliteStorage(options.storePath);
  const skills = SkillsCatalogue.make();
  const installed = createDelegatesRegistry({
    admission: {
      inspect: () => Promise.reject(new Error("a read-only viewer runs no task")),
      caps: () => ({ laneCap: 0, sessionCeiling: 0 }),
      pollMs: 1000,
    },
    skills,
    sandbox: options.sandbox ?? refusingSandbox(),
  });
  const harness = await Harness.open(
    storage,
    {
      models: options.models,
      registry: installed.registry,
      readOnly: true,
    },
    BACKGROUND_CONTEXT,
  );
  // A fresh bridge and harness service per call: a read-only refusal is fatal
  // to the bridge it crosses, so it must close that call's bridge and no other.
  // The calls pass the background context straight through.
  const run = <A, E>(effect: Effect.Effect<A, E, DurableHarness | DurableBridge>): Promise<A> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bridge = DurableBridge.layer({
          call: (operation) => operation(BACKGROUND_CONTEXT),
        });
        const context = yield* DurableHarness.layer(harness).pipe(
          Layer.provide(bridge),
          Layer.merge(bridge),
          Layer.build,
        );
        return yield* Effect.provide(effect, context);
      }).pipe(Effect.scoped),
    );
  return {
    registry: installed.registry,
    skills,
    run,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      await installed.sandbox.close();
    },
  };
};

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
  handle: SessionHandle,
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
  handle: SessionHandle,
  deps: Omit<InspectorDeps, "runtime">,
): Effect.Effect<InspectorActivation, InspectorReadFailed> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make("sequential");
    const context = yield* handle.run(
      Effect.provideService(
        Inspector.layer({ runtime: handle.runtime, ...deps }).pipe(Layer.fresh, Layer.build),
        Scope.Scope,
        scope,
      ),
    );
    return activationOf(handle, scope, Context.get(context, Inspector));
  });
