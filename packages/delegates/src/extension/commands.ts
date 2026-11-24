import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import type { AgentDefinition } from "../domain/definitions.ts";
import { viewSession, type RunView, type SessionView } from "../domain/view.ts";
import { laneLine, runStatusLine } from "../presentation/wording.ts";
import { errorFields, fileLogSink, type LogSink } from "../runtime/log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { noticeFor, type RefusedVerdict } from "./revocation.ts";

export interface CommandDeps {
  readonly definitions: readonly AgentDefinition[];
  readonly runtime?: () => SessionRuntime | undefined;
  readonly log: () => LogSink;
  /** The TUI toggle; every other mode prints the listing below. */
  readonly inspector?: (ctx: ExtensionContext) => Promise<void>;
  /** Present and non-undefined: the package refused coexistence; print this instead. */
  readonly revoked?: () => RefusedVerdict | undefined;
  /** Opens the store for reading; `undefined` when it does not exist. */
  readonly reader?: (ctx: ExtensionContext) => Promise<SessionView | undefined>;
}

/** The live text for one run; the refused listing prints the same lines. */
const runLines = (runs: readonly RunView[]): string[] =>
  runs.map(
    (run) =>
      `${run.runId} ${runStatusLine(run)}` +
      (run.diagnostic === null ? "" : ` (${run.diagnostic})`),
  );

/** The refusal message, then the runs committed before it; never throws. */
const printRefusedListing = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
  verdict: RefusedVerdict,
): Promise<void> => {
  const lines = [noticeFor(verdict)];
  try {
    const session = await deps.reader?.(ctx);
    if (session !== undefined && session.runs.length > 0) {
      lines.push("", ...runLines(session.runs));
    }
  } catch (error) {
    fileLogSink(join(ctx.sessionManager.getSessionDir(), "delegates.log")).write(
      "warn",
      "command.viewer_failed",
      errorFields(error),
    );
    lines.push("The stored runs could not be read.");
  }
  ctx.ui.notify(lines.join("\n"), "error");
};

/** The catalogue, the session's runs, lanes and pending gates, in one text block. */
export const printDelegatesListing = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
): Promise<void> => {
  const refused = deps.revoked?.();
  if (refused !== undefined) {
    await printRefusedListing(ctx, deps, refused);
    return;
  }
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
      if (session.runs.length > 0) lines.push("", ...runLines(session.runs));
      for (const lane of session.lanes) lines.push(laneLine(lane));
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
};

/**
 * `/delegates` toggles the inspector in TUI and prints the listing in every
 * other mode; `/delegates:list` prints the listing in every mode.
 */
export const registerDelegatesCommand = (pi: ExtensionAPI, deps: CommandDeps): void => {
  pi.registerCommand("delegates", {
    description: "Toggle the live inspector, or print the run listing outside TUI",
    handler: async (_args, ctx) => {
      const refused = deps.revoked?.();
      if (refused !== undefined) {
        await printRefusedListing(ctx, deps, refused);
        return;
      }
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
