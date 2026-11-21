import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createCatalogue, type AgentDefinition } from "../domain/definitions.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openSessionRuntime, type SessionRuntime } from "../runtime/session.ts";
import { DEFAULTS } from "../runtime/config.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { coexistenceVerdict } from "./guard.ts";
import { readHostSignals } from "./host-signals.ts";
import { registerPromptSection } from "./prompt.ts";
import { registerDelegateTools } from "./tools.ts";
import { readVersionSignals, resolveFromPackage, versionVerdict } from "./version.ts";

export interface CreateDelegatesOptions {
  readonly definitions?: readonly AgentDefinition[];
  /** Observes the session runtime for host integration and reload tests. */
  readonly onRuntime?: (runtime: SessionRuntime | undefined) => void;
}

/**
 * The only place that registers Pi surfaces, so both guards gate everything.
 * The runtime is composed once per session and torn down on shutdown.
 */
export const createDelegatesExtension =
  (options: CreateDelegatesOptions = {}) =>
  (pi: ExtensionAPI): void => {
    const coexistence = coexistenceVerdict(readHostSignals(pi));
    if (coexistence.kind === "refused") throw new Error(coexistence.message);

    const version = versionVerdict(readVersionSignals(resolveFromPackage));
    if (version.kind === "refused") throw new Error(version.message);

    const catalogue = createCatalogue(options.definitions);
    let runtime: SessionRuntime | undefined;
    registerDelegatesCommand(pi, {
      definitions: catalogue.all,
      runtime: () => runtime,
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
    });

    pi.on("session_start", async (_event, ctx) => {
      const previous = runtime;
      if (previous !== undefined) {
        runtime = undefined;
        options.onRuntime?.(undefined);
        await previous.close();
      }
      runtime = await openSessionRuntime({
        identity: {
          sessionId: ctx.sessionManager.getSessionId(),
          sessionDir: ctx.sessionManager.getSessionDir(),
          cwd: ctx.cwd,
          agentDir: getAgentDir(),
        },
        models: new HostModelAdapter(ctx.modelRegistry),
      });
      options.onRuntime?.(runtime);
    });

    pi.on("session_shutdown", async () => {
      await runtime?.close();
      runtime = undefined;
      options.onRuntime?.(undefined);
    });
  };
