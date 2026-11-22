import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../domain/definitions.ts";
import { viewSession } from "../domain/view.ts";
import { errorFields, type LogSink } from "../runtime/log.ts";
import type { SessionRuntime } from "../runtime/session.ts";

export interface CommandDeps {
  readonly definitions: readonly AgentDefinition[];
  readonly runtime?: () => SessionRuntime | undefined;
  readonly log: () => LogSink;
}

/** `/delegates` prints the full registry, then the session's runs, lanes and pending gates. */
export const registerDelegatesCommand = (pi: ExtensionAPI, deps: CommandDeps): void => {
  pi.registerCommand("delegates", {
    description: "List delegation agents, runs, lanes and pending gates",
    handler: async (_args, ctx) => {
      const lines = deps.definitions.map(
        (definition) =>
          `${definition.name} — ${definition.role} — tools: ${definition.tools.join(", ")}` +
          ` — skills: ${(definition.skills ?? []).join(", ") || "none"}` +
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
          for (const lane of session.lanes) {
            lines.push(
              `${lane.name}: running ${lane.running}, queued ${lane.queued}, answered ${lane.answered}`,
            );
          }
          for (const gate of session.gates) {
            lines.push(`gate ${gate.gate} pending for ${gate.runId}`);
          }
          for (const diagnostic of runtime.skills.diagnostics()) {
            lines.push(`${diagnostic.code}: ${diagnostic.detail}`);
          }
        } catch (error) {
          deps.log().write("warn", "command.viewer_failed", errorFields(error));
          // A viewer never fails the command; the registry is always printed.
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
};
