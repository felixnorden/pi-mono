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
import { readHostSignals } from "./host-signals.ts";
import { registerPromptSection } from "./prompt.ts";
import { registerDelegateTools, hostFrom } from "./tools.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import {
  readVersionSignals,
  resolveFromPackage,
  versionVerdict,
  type VersionVerdict,
} from "./version.ts";

export interface CreateDelegatesOptions {
  readonly definitions?: readonly AgentDefinition[];
  /** The Pi agent directory; default `getAgentDir()` in a real host. */
  readonly agentDir?: string;
  /** Observes the session runtime for host integration and reload tests. */
  readonly onRuntime?: (runtime: SessionRuntime | undefined) => void;
  /** Overrides the version verdict in tests. */
  readonly version?: VersionVerdict;
}

/**
 * The only place that registers Pi surfaces. Both guards gate it: the version
 * guard runs at load, the coexistence guard runs at the first session start.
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
    let runtime: SessionRuntime | undefined;
    let registered = false;

    const register = (): void => {
      if (registered) return;
      const coexistence = coexistenceVerdict(readHostSignals(pi));
      if (coexistence.kind === "refused") throw new Error(coexistence.message);
      registered = true;

      registerDelegatesCommand(pi, {
        definitions: catalogue.all,
        runtime: () => runtime,
        log: () => runtime?.log ?? nullLogSink,
      });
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
      });
    };

    pi.on("model_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    pi.on("thinking_level_select", (_event, ctx) => {
      currentHost = hostFrom(ctx, currentHost);
    });

    pi.on("session_start", async (_event, ctx) => {
      register();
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
    });

    pi.on("session_shutdown", async () => {
      await runtime?.close();
      runtime = undefined;
      options.onRuntime?.(undefined);
    });
  };
