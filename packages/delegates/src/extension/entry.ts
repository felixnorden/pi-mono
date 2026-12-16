/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createCatalogue, type AgentDefinition } from "../domain/definitions.ts";
import { Array as Arr, Effect } from "effect";
import type { SessionView } from "../domain/view.ts";
import { fileLogSink, errorFields, nullLogSink, type LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import {
  openSupervisorRuntime,
  readPlaneParks,
  readPlaneView,
  supervisorControlPlanePath,
} from "../layers.ts";
import { McpHostService } from "../runtime/mcp.ts";
import type {
  SupervisorConfig,
  SupervisorHandle,
  SupervisorRuntime,
} from "../runtime/supervisor.ts";
import { DEFAULTS } from "../runtime/config.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { scanSkills } from "./skills-host.ts";
import { startGateAlerts, type GateAlertWatch } from "./gate-alerts.ts";
import { coexistenceVerdict } from "./guard.ts";
import { hostFor, type InspectorOverrides } from "./inspector-command.ts";
import { readHostSignals } from "./host-signals.ts";
import { registerPromptSection } from "./prompt.ts";
import { requestHostFor, startRequestAlerts, type RequestAlertWatch } from "./request-alerts.ts";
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
  /** Observes the supervisor runtime for host integration and reload tests. */
  readonly onRuntime?: (runtime: SupervisorRuntime | undefined) => void;
  /** Overrides the version verdict in tests. */
  readonly version?: VersionVerdict;
  /** Reserved: the inspector's observation, clock and view doubles. */
  readonly inspector?: InspectorOverrides;
  /** Overrides the resolved overlay shortcut; defaults to `ctrl+space`. */
  readonly inspectorShortcut?: string;
  /** How long a refusal waits for the previous runtime; default `REVOCATION_CLOSE_MS`. */
  readonly revocationCloseMs?: number;
}

/** One activation's watchers, closed together: the gate alert and the request alert. */
interface AlertWatch {
  readonly close: () => Promise<void>;
}

/**
 * The only place that registers Pi surfaces: the three delegate tools, the
 * prompt section and `/delegates`. Pass custom definitions in
 * `options.definitions`. The host keeps no delegate store and no execution
 * path: `session_start` opens the supervisor graph, and every read and action
 * goes through its control plane.
 *
 * Both guards gate registration: the version guard runs at load, the
 * coexistence guard runs at every session start until it refuses. A refusal
 * latches for this instance: before registration it keeps only the commands,
 * after registration it withdraws its tools and closes its runtime.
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
    const inspectShortcut = resolveInspectShortcut(options.inspectorShortcut);
    let handle: SupervisorHandle | undefined;
    /** The two park watchers of this activation; they read the plane, never a store. */
    let alerts: AlertWatch | undefined;
    const state: RevocationState = {};
    let surface: "none" | "commands" | "full" = "none";
    /** Runtimes whose close outlived the bound; `session_shutdown` drains them. */
    const closing: SupervisorHandle[] = [];

    const logFor = (ctx: ExtensionContext): LogSink =>
      fileLogSink(join(ctx.sessionManager.getSessionDir(), "delegates.log"));

    /**
     * The gate and request watchers of one activation. Each polls the
     * supervisor's plane, so a parked row is announced whether or not the child
     * that parked it is still running, and whether or not the inspector is on.
     */
    const startAlerts = (
      ctx: ExtensionContext,
      log: LogSink,
      controlPlanePath: string,
    ): AlertWatch => {
      const host = hostFor(pi, ctx, () => log);
      const read = (): ReturnType<typeof readPlaneParks> => readPlaneParks(controlPlanePath);
      // oxlint-disable-next-line effecttsgo/global-date -- the watcher's own wall clock: this host callback runs outside any Effect runtime
      const now = (): number => Date.now();
      const gate: GateAlertWatch = startGateAlerts({
        read,
        host,
        shortcut: inspectShortcut,
        now,
        log,
      });
      const request: RequestAlertWatch = startRequestAlerts({
        read,
        host: requestHostFor(ctx.mode, host, log),
        now,
        log,
      });
      return {
        close: async () => {
          await gate.close();
          await request.close();
        },
      };
    };

    /** Stops both watchers before the graph they read closes. */
    const stopAlerts = async (): Promise<void> => {
      const watch = alerts;
      alerts = undefined;
      if (watch !== undefined) await watch.close();
    };

    /** The refused-session read: the control plane opened for reads only (D3). */
    const readStore = async (ctx: ExtensionContext): Promise<SessionView | undefined> => {
      const identity = {
        sessionId: ctx.sessionManager.getSessionId(),
        sessionDir: ctx.sessionManager.getSessionDir(),
        cwd: ctx.cwd,
        agentDir: options.agentDir ?? getAgentDir(),
      };
      const controlPlanePath = supervisorControlPlanePath({ identity });
      if (!existsSync(controlPlanePath)) return undefined;
      return readPlaneView(controlPlanePath);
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
        supervisor: () => handle,
        log: () => nullLogSink,
        revoked: () => state.verdict,
        reader: readStore,
      });
      registerPromptSection(pi, {
        catalogue,
        revoked: () => state.verdict !== undefined,
      });

      registerDelegateTools(pi, {
        supervisor: () => handle,
        catalogue,
        host: { model: { provider: "", modelId: "" }, thinkingLevel: "low" },
        launchWaitMs: () => handle?.runtime.config.launchWaitMs ?? DEFAULTS.launchWaitMs,
        log: () => nullLogSink,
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
      const previous = handle;
      handle = undefined;
      await stopAlerts();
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

    pi.on("session_start", async (_event, ctx) => {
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
      // must tear the previous activation down before its graph closes.
      currentHost = hostFrom(ctx, fallbackHost);
      const previous = handle;
      if (previous !== undefined) {
        handle = undefined;
        await stopAlerts();
        options.onRuntime?.(undefined);
        await previous.close();
      }
      const log = logFor(ctx);
      if (version.kind === "clear" && version.note === "unverified") {
        log.write("warn", "version.unverified", {
          detail: "The pi-ai version could not be read; the identity check did not run.",
        });
      }
      const identity = {
        sessionId: ctx.sessionManager.getSessionId(),
        sessionDir: ctx.sessionManager.getSessionDir(),
        cwd: ctx.cwd,
        agentDir: options.agentDir ?? getAgentDir(),
      };
      const config: SupervisorConfig = {
        log,
        identity,
        models: new HostModelAdapter(ctx.modelRegistry),
        catalogue,
        host: () => currentHost,
        projectTrusted: ctx.isProjectTrusted(),
        notify: (message) => ctx.ui.notify(message, "warning"),
        // The consumer supplies the metadata: only this host-side entry can import
        // Pi's scanner, and a later child receives its declared subset in the frame.
        skills: scanSkills({
          cwd: identity.cwd,
          agentDir: identity.agentDir,
          skillPaths: pi.getSettings().skills ?? [],
        }),
      };
      handle = await openSupervisorRuntime(config);
      alerts = startAlerts(ctx, log, supervisorControlPlanePath(config));
      options.onRuntime?.(handle.runtime);
      const failures = await Effect.runPromise(
        handle.run(Effect.map(McpHostService, (mcp) => mcp.failures)),
      );
      if (failures.length > 0) {
        ctx.ui.notify(
          `MCP servers are not connected: ${Arr.join(
            Arr.map(failures, (failure) => failure.server),
            ", ",
          )}. ` + "The log has the reason; a definition that selects their tools fails at launch.",
          "warning",
        );
      }
    });

    // A discovered package can register its tools after the start event, so the
    // guard reads the host once more before the first turn and refuses there.
    pi.on("before_agent_start", async (_event, ctx) => {
      if (state.verdict !== undefined) return;
      const verdict = coexistenceVerdict(readHostSignals(pi));
      if (verdict.kind === "refused") await refuse(ctx, verdict);
    });

    pi.on("session_shutdown", async () => {
      await stopAlerts();
      await handle?.close();
      handle = undefined;
      options.onRuntime?.(undefined);
      // A close that settled after the bound was never retried by `closeWithin`.
      for (const overdue of closing.splice(0)) await overdue.close();
    });
  };
