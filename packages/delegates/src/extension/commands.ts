import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../domain/definitions.ts";
import { viewSession } from "../domain/view.ts";
import { laneLine } from "../presentation/wording.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";
import type { SessionRuntime } from "../runtime/session.ts";

export interface CommandDeps {
  readonly definitions: readonly AgentDefinition[];
  readonly runtime?: () => SessionRuntime | undefined;
  readonly log: () => LogSink;
  /** The TUI toggle; every other mode prints the listing below. */
  readonly inspector?: (ctx: ExtensionContext) => Promise<void>;
}

/** The catalogue, the session's runs, lanes and pending gates, in one text block. */
export const printDelegatesListing = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
): Promise<void> => {
  const lines = deps.definitions.map(
    (definition) =>
      `${definition.name} — ${definition.role} — tools: ${definition.tools.join(", ")}` +
      ` — gates: ${definition.approval.gates.map((gate) => gate.name).join(", ") || "none"}`,
  );
  const runtime = deps.runtime?.();
  if (runtime !== undefined) {
    try {
      const session = await viewSession(runtime);
      if (session.runs.length > 0) lines.push("");
      for (const run of session.runs) {
        lines.push(
          `${run.runId} ${run.definition} ${run.status}` +
            (run.diagnostic === null ? "" : ` (${run.diagnostic})`),
        );
      }
      for (const lane of session.lanes) lines.push(laneLine(lane));
      for (const gate of session.gates) {
        lines.push(`gate ${gate.gate} pending for ${gate.runId}`);
      }
    } catch (error) {
      deps.log().write("warn", "command.viewer_failed", errorFields(error));
      // A viewer never fails the command; the registry is always printed.
    }
  }
  ctx.ui.notify(lines.join("\n"), "info");
};

/**
 * `/delegates` toggles the inspector in TUI and prints the listing in every
 * other mode; `/delegates:list` prints the listing in every mode.
 */
export const registerDelegatesCommand = (pi: ExtensionAPI, deps: CommandDeps): void => {
  pi.registerCommand("delegates", {
    description: "Toggle the live inspector, or print the run listing outside TUI",
    handler: async (_args, ctx) => {
      if (ctx.mode === "tui" && deps.inspector !== undefined) {
        await deps.inspector(ctx);
        return;
      }
      await printDelegatesListing(ctx, deps);
    },
  });
  pi.registerCommand("delegates:list", {
    description: "List delegation agents, runs, lanes and pending gates",
    handler: async (_args, ctx) => {
      await printDelegatesListing(ctx, deps);
    },
  });
};
