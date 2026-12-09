/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createCatalogue, type AgentDefinition } from "../domain/definitions.ts";
import { Array as EffectArray, Effect, Ref } from "effect";
import { viewSession, type SessionView } from "../domain/view.ts";
import { fileLogSink, errorFields, nullLogSink, type LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { storePathFor, type SessionRuntime } from "../runtime/session.ts";
import {
  makeSessionSeams,
  openReadOnlyRuntime,
  openSessionRuntime,
  type SessionConfig,
} from "../layers.ts";
import type { HandleAccessor, SessionHandle } from "../runtime/handle.ts";
import { DEFAULTS } from "../runtime/config.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { coexistenceVerdict } from "./guard.ts";
import { startGateAlerts, type GateAlertWatch } from "./gate-alerts.ts";
import { requestHostFor, startRequestAlerts, type RequestAlertWatch } from "./request-alerts.ts";
import { startRetryObserver, type RetryObserverWatch } from "./retry-observer.ts";
import { settleHostFor, startSettleAlerts, type SettleAlertWatch } from "./settle-alerts.ts";
import { startUsageReporter, type UsageReporterWatch } from "./usage-reporter.ts";
import { recordAnnouncement } from "../domain/run-records.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { CommitService } from "../runtime/commit.ts";
import {
  ensureInspector,
  hostFor,
  registerInspectorOverlay,
  restoreInspector,
  runDelegatesCommand,
  syncInspectorBranch,
  teardownInspector,
  type InspectorCommandDeps,
  type InspectorOverrides,
} from "./inspector-command.ts";
import { readHostSignals } from "./host-signals.ts";
import { registerPromptSection } from "./prompt.ts";
import {
  closeWithin,
  reportRefusal,
  revokeTools,
  REVOCATION_CLOSE_MS,
  type RefusedVerdict,
  type RevocationState,
} from "./revocation.ts";
import { resolveInspectShortcut } from "./shortcut.ts";
import { registerDelegateTools, hostFrom } from "./tools.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import {
  readVersionSignals,
  resolveFromPackage,
  versionVerdict,
  type VersionVerdict,
} from "./version.ts";

/**
 * Options for the extension factory. `definitions` is the production option;
 * the rest are host overrides and test seams.
 */
export interface CreateDelegatesOptions {
  /**
   * Definitions registered in addition to the built-in presets. A definition
   * whose name matches a preset overrides that preset.
   */
  readonly definitions?: readonly AgentDefinition[];
  /** The Pi agent directory; default `getAgentDir()` in a real host. */
  readonly agentDir?: string;
  /** Observes the session runtime for host integration and reload tests. */
  readonly onRuntime?: (runtime: SessionRuntime | undefined) => void;
  /** Overrides the version verdict in tests. */
  readonly version?: VersionVerdict;
  /** Test seam: the inspector's observation, clock and view doubles. */
  readonly inspector?: InspectorOverrides;
  /** Overrides the resolved overlay shortcut; defaults to `ctrl+space`. */
  readonly inspectorShortcut?: string;
  /** How long a refusal waits for the previous runtime; default `REVOCATION_CLOSE_MS`. */
  readonly revocationCloseMs?: number;
}

/**
 * The only place that registers Pi surfaces: the three delegate tools, the
 * prompt section, `/delegates` and the inspector. Pass custom definitions in
 * `options.definitions`; each definition's toolkit is committed at launch.
 *
 * Both guards gate registration: the version guard runs at load, the
 * coexistence guard runs at every session start until it refuses. A refusal
 * latches for this instance: before registration it keeps only the commands,
 * after registration it withdraws its tools and closes its runtime.
 * Pi rejects host reads until the factory returns, so the coexistence signals
 * are only readable from an event handler. The runtime is composed once per
 * session and torn down on shutdown.
 */
export const createDelegatesExtension =
  (options: CreateDelegatesOptions = {}) =>
  (pi: ExtensionAPI): void => {
    const version = options.version ?? versionVerdict(readVersionSignals(resolveFromPackage));
    if (version.kind === "refused") throw new Error(version.message);

    const catalogue = createCatalogue(options.definitions);
    const fallbackHost: HostDefaults = {
      model: { provider: "", modelId: "" },
      thinkingLevel: "low",
    };
    let currentHost: HostDefaults = fallbackHost;
    const inspectorShortcut = resolveInspectShortcut(options.inspectorShortcut);
    let handle: SessionHandle | undefined;
    /** One source for the current handle: the entry fills it as a session opens. */
    const current = Ref.makeUnsafe<HandleAccessor | undefined>(undefined);
    let gateAlerts: GateAlertWatch | undefined;
    let requestAlerts: RequestAlertWatch | undefined;
    let retryObserver: RetryObserverWatch | undefined;
    let settleAlerts: SettleAlertWatch | undefined;
    let usageReporter: UsageReporterWatch | undefined;
    const state: RevocationState = {};
    let surface: "none" | "commands" | "full" = "none";
    /** Runtimes whose close outlived the bound; `session_shutdown` drains them. */
    const closing: SessionHandle[] = [];

    const inspectorDeps = (): InspectorCommandDeps => ({
      session: current,
      host: (ctx) => hostFor(pi, ctx, () => handle?.runtime.log ?? nullLogSink),
      shortcut: inspectorShortcut,
      ...(options.inspector === undefined ? {} : { inspector: options.inspector }),
    });

    const stopGateAlerts = async (): Promise<void> => {
      const current = gateAlerts;
      gateAlerts = undefined;
      await current?.close();
    };

    const stopRequestAlerts = async (): Promise<void> => {
      const current = requestAlerts;
      requestAlerts = undefined;
      await current?.close();
    };

    const stopRetryObserver = async (): Promise<void> => {
      const current = retryObserver;
      retryObserver = undefined;
      await current?.close();
    };

    const stopSettleAlerts = async (): Promise<void> => {
      const current = settleAlerts;
      settleAlerts = undefined;
      await current?.close();
    };

    const stopUsageReporter = async (): Promise<void> => {
      const current = usageReporter;
      usageReporter = undefined;
      await current?.close();
    };

    const logFor = (ctx: ExtensionContext): LogSink =>
      fileLogSink(join(ctx.sessionManager.getSessionDir(), "delegates.log"));

    /** The store behind a refused session, opened for reading only. */
    const readStore = async (ctx: ExtensionContext): Promise<SessionView | undefined> => {
      const storePath = storePathFor({
        sessionId: ctx.sessionManager.getSessionId(),
        sessionDir: ctx.sessionManager.getSessionDir(),
        cwd: ctx.cwd,
        agentDir: options.agentDir ?? getAgentDir(),
      });
      if (!existsSync(storePath)) return undefined;
      const viewer = await openReadOnlyRuntime({
        storePath,
        models: new HostModelAdapter(ctx.modelRegistry),
      });
      try {
        return await viewer.run(viewSession(viewer));
      } finally {
        await viewer.close();
      }
    };

    const registerCommands = (): void => {
      if (surface !== "none") return;
      surface = "commands";
      registerDelegatesCommand(pi, {
        definitions: catalogue.all,
        log: () => nullLogSink,
        revoked: () => state.verdict,
        reader: readStore,
      });
    };

    const registerFull = (): void => {
      if (surface === "full") return;
      surface = "full";

      registerDelegatesCommand(pi, {
        definitions: catalogue.all,
        session: current,
        log: () => handle?.runtime.log ?? nullLogSink,
        inspector: (ctx) => runDelegatesCommand(inspectorDeps(), ctx),
        revoked: () => state.verdict,
        reader: readStore,
      });
      registerInspectorOverlay(pi, inspectorDeps());
      registerPromptSection(pi, {
        catalogue,
        revoked: () => state.verdict !== undefined,
      });

      registerDelegateTools(pi, {
        session: current,
        catalogue,
        host: { model: { provider: "", modelId: "" }, thinkingLevel: "low" },
        launchWaitMs: () =>
          Ref.getUnsafe(current)?.runtime.config.launchWaitMs ?? DEFAULTS.launchWaitMs,
        log: () => Ref.getUnsafe(current)?.runtime.log ?? nullLogSink,
        onRunCreated: (ctx) => ensureInspector(inspectorDeps(), ctx),
      });
    };

    pi.on("model_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    pi.on("thinking_level_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    const refuse = async (ctx: ExtensionContext, verdict: RefusedVerdict): Promise<void> => {
      state.verdict = verdict;
      const removed = revokeTools(pi);
      reportRefusal({ ctx, verdict, removed, log: logFor(ctx) });
      if (surface !== "full") {
        registerCommands();
        return;
      }
      await stopGateAlerts();
      await stopRequestAlerts();
      await stopRetryObserver();
      await stopSettleAlerts();
      await stopUsageReporter();
      await teardownInspector({ markOff: false });
      const previous = handle;
      handle = undefined;
      if (previous === undefined) return;
      options.onRuntime?.(undefined);
      await closeWithin(
        () => previous.close(),
        options.revocationCloseMs ?? REVOCATION_CLOSE_MS,
        (error) => {
          const log = logFor(ctx);
          if (error === undefined) {
            // The handle stays owned: a provider that ignores its abort keeps close pending.
            closing.push(previous);
            log.write("warn", "revocation.close_timeout", {
              detail: "the runtime did not close within the bound; the shutdown retries it",
            });
          } else {
            log.write("error", "revocation.close_failed", errorFields(error));
          }
        },
      );
    };

    pi.on("session_start", async (event, ctx) => {
      if (state.verdict !== undefined) {
        // The host builds a set per session; keep the tools out of it.
        revokeTools(pi);
        return;
      }
      const verdict = coexistenceVerdict(readHostSignals(pi));
      if (verdict.kind === "refused") {
        await refuse(ctx, verdict);
        return;
      }
      registerFull();
      // A second start without a shutdown (a reload the host did not announce)
      // must tear the previous activation down before its runtime closes.
      await stopGateAlerts();
      await stopRequestAlerts();
      await stopRetryObserver();
      await stopSettleAlerts();
      await stopUsageReporter();
      await teardownInspector({ markOff: false });
      currentHost = hostFrom(ctx, fallbackHost);
      const previous = handle;
      if (previous !== undefined) {
        handle = undefined;
        options.onRuntime?.(undefined);
        await previous.close();
      }
      const log = logFor(ctx);
      if (version.kind === "clear" && version.note === "unverified") {
        log.write("warn", "version.unverified", {
          detail: "The pi-ai version could not be read; the identity check did not run.",
        });
      }
      const config: SessionConfig = {
        identity: {
          sessionId: ctx.sessionManager.getSessionId(),
          sessionDir: ctx.sessionManager.getSessionDir(),
          cwd: ctx.cwd,
          agentDir: options.agentDir ?? getAgentDir(),
        },
        models: new HostModelAdapter(ctx.modelRegistry),
        catalogue,
        host: () => currentHost,
        projectTrusted: ctx.isProjectTrusted(),
        notify: (message) => ctx.ui.notify(message, "warning"),
        skillsRoots: pi.getSettings().skills ?? [],
      };
      handle = await openSessionRuntime(config, current, makeSessionSeams(config, { log }));
      options.onRuntime?.(handle.runtime);
      const failures = handle.runtime.mcp.failures;
      if (failures.length > 0) {
        ctx.ui.notify(
          `MCP servers are not connected: ${EffectArray.join(
            EffectArray.map(failures, (failure) => failure.server),
            ", ",
          )}. ` + "The log has the reason; a definition that selects their tools fails at launch.",
          "warning",
        );
      }
      try {
        gateAlerts = startGateAlerts({
          runtime: handle.runtime,
          host: inspectorDeps().host(ctx),
          shortcut: inspectorShortcut,
        });
      } catch (error) {
        handle.runtime.log.write("warn", "inspector.gate_alert_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        requestAlerts = startRequestAlerts({
          runtime: handle.runtime,
          host: requestHostFor(ctx.mode, inspectorDeps().host(ctx), handle.runtime.log),
        });
      } catch (error) {
        handle.runtime.log.write("warn", "inspector.request_alert_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        retryObserver = startRetryObserver({
          runtime: handle.runtime,
          log: handle.runtime.log,
        });
      } catch (error) {
        handle.runtime.log.write("warn", "retry.observer_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      const runtime = handle.runtime;
      try {
        settleAlerts = startSettleAlerts({
          runtime,
          host: settleHostFor(ctx.mode, inspectorDeps().host(ctx), runtime.log),
          announce: (runId, taskId) =>
            Effect.runPromise(
              recordAnnouncement(runId, taskId).pipe(
                Effect.provideService(
                  DurableHarness,
                  DurableHarness.make(runtime.harness, runtime.bridge),
                ),
                Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
              ),
            ),
          log: runtime.log,
        });
      } catch (error) {
        runtime.log.write("warn", "inspector.settle_alert_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        usageReporter = startUsageReporter({
          runtime,
          appendUsage: (record) => pi.appendUsage(record),
          log: runtime.log,
        });
      } catch (error) {
        runtime.log.write("warn", "usage.report_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      await restoreInspector(inspectorDeps(), ctx, {
        reason: event.reason,
      });
    });

    // A discovered package can register its tools after the start event, so the
    // guard reads the host once more before the first turn and refuses there.
    pi.on("before_agent_start", async (_event, ctx) => {
      if (state.verdict !== undefined) return;
      const verdict = coexistenceVerdict(readHostSignals(pi));
      if (verdict.kind === "refused") await refuse(ctx, verdict);
    });

    pi.on("session_tree", async (_event, ctx) => {
      await syncInspectorBranch(inspectorDeps(), ctx);
    });

    pi.on("session_shutdown", async () => {
      await stopGateAlerts();
      await stopRequestAlerts();
      await stopRetryObserver();
      await stopSettleAlerts();
      await stopUsageReporter();
      await teardownInspector({ markOff: false });
      await handle?.close();
      handle = undefined;
      options.onRuntime?.(undefined);
      // A close that settled after the bound was never retried by `closeWithin`.
      for (const overdue of closing.splice(0)) await overdue.close();
    });
  };
