import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { createCatalogue, type AgentDefinition } from "../domain/definitions.ts";
import { fileLogSink, nullLogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSessionRuntime, type SessionRuntime } from "../runtime/session.ts";
import { DEFAULTS } from "../runtime/config.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { coexistenceVerdict } from "./guard.ts";
import { startGateAlerts, type GateAlertWatch } from "./gate-alerts.ts";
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
}

/**
 * The only place that registers Pi surfaces: the three delegate tools, the
 * prompt section, `/delegates` and the inspector. Pass custom definitions in
 * `options.definitions`; each definition's toolkit is committed at launch.
 *
 * Both guards gate registration: the version guard runs at load, the
 * coexistence guard runs at the first session start.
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
    let runtime: SessionRuntime | undefined;
    let gateAlerts: GateAlertWatch | undefined;
    let registered = false;

    const inspectorDeps = (): InspectorCommandDeps => ({
      runtime: () => runtime,
      host: (ctx) => hostFor(pi, ctx, () => runtime?.log ?? nullLogSink),
      shortcut: inspectorShortcut,
      ...(options.inspector === undefined ? {} : { inspector: options.inspector }),
    });

    const stopGateAlerts = async (): Promise<void> => {
      const current = gateAlerts;
      gateAlerts = undefined;
      await current?.close();
    };

    const register = (): void => {
      if (registered) return;
      const coexistence = coexistenceVerdict(readHostSignals(pi));
      if (coexistence.kind === "refused") throw new Error(coexistence.message);
      registered = true;

      registerDelegatesCommand(pi, {
        definitions: catalogue.all,
        runtime: () => runtime,
        log: () => runtime?.log ?? nullLogSink,
        inspector: (ctx) => runDelegatesCommand(inspectorDeps(), ctx),
      });
      registerInspectorOverlay(pi, inspectorDeps());
      registerPromptSection(pi, { catalogue });

      registerDelegateTools(pi, {
        runtime: () => {
          if (runtime === undefined) {
            throw new Error("The delegation runtime is not ready; start a session first.");
          }
          return runtime;
        },
        catalogue,
        host: { model: { provider: "", modelId: "" }, thinkingLevel: "low" },
        launchWaitMs: () => runtime?.config.launchWaitMs ?? DEFAULTS.launchWaitMs,
        log: () => runtime?.log ?? nullLogSink,
        onRunCreated: (ctx) => ensureInspector(inspectorDeps(), ctx),
      });
    };

    pi.on("model_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    pi.on("thinking_level_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    pi.on("session_start", async (event, ctx) => {
      register();
      // A second start without a shutdown (a reload the host did not announce)
      // must tear the previous activation down before its runtime closes.
      await stopGateAlerts();
      await teardownInspector({ markOff: false });
      currentHost = hostFrom(ctx, fallbackHost);
      const previous = runtime;
      if (previous !== undefined) {
        runtime = undefined;
        options.onRuntime?.(undefined);
        await previous.close();
      }
      const log = fileLogSink(join(ctx.sessionManager.getSessionDir(), "delegates.log"));
      if (version.kind === "clear" && version.note === "unverified") {
        log.write("warn", "version.unverified", {
          detail: "The pi-ai version could not be read; the identity check did not run.",
        });
      }
      runtime = await openSessionRuntime({
        identity: {
          sessionId: ctx.sessionManager.getSessionId(),
          sessionDir: ctx.sessionManager.getSessionDir(),
          cwd: ctx.cwd,
          agentDir: options.agentDir ?? getAgentDir(),
        },
        models: new HostModelAdapter(ctx.modelRegistry),
        catalogue,
        host: () => currentHost,
        log,
        skills: {
          cwd: ctx.cwd,
          agentDir: options.agentDir ?? getAgentDir(),
          skillPaths: pi.getSettings().skills ?? [],
        },
      });
      options.onRuntime?.(runtime);
      try {
        gateAlerts = startGateAlerts({
          runtime,
          host: inspectorDeps().host(ctx),
          shortcut: inspectorShortcut,
        });
      } catch (error) {
        runtime.log.write("warn", "inspector.gate_alert_failed", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      await restoreInspector(inspectorDeps(), ctx, {
        reason: event.reason,
      });
    });

    pi.on("session_tree", async (_event, ctx) => {
      await syncInspectorBranch(inspectorDeps(), ctx);
    });

    pi.on("session_shutdown", async () => {
      await stopGateAlerts();
      await teardownInspector({ markOff: false });
      await runtime?.close();
      runtime = undefined;
      options.onRuntime?.(undefined);
    });
  };
