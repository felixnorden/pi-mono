import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a slash-command viewer runs outside the Effect runtime */
import { join } from "node:path";
import type { AgentDefinition } from "../domain/definitions.ts";
import { sessionViewOf, type RunView, type SessionView } from "../domain/view.ts";
import { requestState, type RequestRecord } from "../domain/orchestration/requests.ts";
import { detachedPart, laneLine, runStatusLine } from "../presentation/wording.ts";
import { errorFields, fileLogSink, type LogSink } from "../runtime/log.ts";
import type { SupervisorHandle } from "../runtime/supervisor.ts";
import { RunRouter } from "../runtime/router.ts";
import { ControlPlane } from "../control/plane.ts";
import { SkillsCatalogue } from "../domain/skills.ts";
import { Array as EffectArray, DateTime, Effect, Result, String as EffectString } from "effect";
import { noticeFor, type RefusedVerdict } from "./revocation.ts";

export interface CommandDeps {
  readonly definitions: readonly AgentDefinition[];
  /** The current supervisor; absent before a session opens or after it closes. */
  readonly supervisor?: () => SupervisorHandle | undefined;
  readonly log: () => LogSink;
  /** The TUI toggle; every other mode prints the listing below. */
  readonly inspector?: (ctx: ExtensionContext) => Promise<void>;
  /** Present and non-undefined: the package refused coexistence; print this instead. */
  readonly revoked?: () => RefusedVerdict | undefined;
  /** Opens the store for reading; `undefined` when it does not exist. */
  readonly reader?: (ctx: ExtensionContext) => Promise<SessionView | undefined>;
}

/** The direct form: `<run> <request> <answer…>`; fewer tokens open the picker instead. */
export const parseAnswerArgs = (
  text: string,
): { readonly run: string; readonly request: string; readonly answer: string } | undefined => {
  const tokens = EffectArray.filter(
    EffectString.split(EffectString.trim(text), /\s+/),
    (token) => token.length > 0,
  );
  if (tokens.length < 3) return undefined;
  const [run, request, ...rest] = tokens;
  if (run === undefined || request === undefined) return undefined;
  return { run, request, answer: EffectArray.join(rest, " ") };
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The answer verb: one outbox row for the run, never a store write. */
const answerFromCommand = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
  text: string,
): Promise<void> => {
  const handle = deps.supervisor?.();
  if (handle === undefined) {
    ctx.ui.notify("The delegation runtime is not ready.", "error");
    return;
  }
  const parsed = parseAnswerArgs(text);
  if (parsed === undefined) {
    // The plane carries no request rows until the request feed lands, so no picker can open.
    ctx.ui.notify("No delegation request is waiting.", "info");
    return;
  }
  try {
    const acted = await Effect.runPromise(
      handle.run(
        Effect.flatMap(RunRouter, (router) =>
          router.act(parsed.run, {
            kind: "answer",
            askId: parsed.request,
            answer: parsed.answer,
          }),
        ),
      ),
    );
    if (Result.isFailure(acted)) throw new Error(acted.failure.detail);
    ctx.ui.notify(`answer ${parsed.run}: answered`, "info");
  } catch (error) {
    deps.log().write("warn", "command.answer_failed", errorFields(error));
    ctx.ui.notify(messageOf(error), "error");
  }
};

/** The live text for one run; the refused listing prints the same lines. */
const runLines = (runs: readonly RunView[]): string[] =>
  EffectArray.map(
    runs,
    (run) =>
      `${run.runId} ${runStatusLine(run)}` +
      (run.diagnostic === null ? "" : ` (${run.diagnostic})`) +
      detachedPart(run.execution),
  );

/** The wall clock in epoch millis for the viewers, which run outside an Effect. */
const nowMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());

/** Pending requests as list lines, oldest first; a viewer derives expiry from the deadline. */
const requestLines = (requests: readonly RequestRecord[], now: number): string[] =>
  EffectArray.map(
    EffectArray.filter(requests, (record) => requestState(record, now) === "pending").sort(
      (left, right) => left.requestedAt - right.requestedAt,
    ),
    (record) => `request ${record.requestId} pending for ${record.runId}`,
  );

/** The refusal message, then the runs and requests committed before it; never throws. */
const printRefusedListing = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
  verdict: RefusedVerdict,
): Promise<void> => {
  const lines = [noticeFor(verdict)];
  try {
    const session = await deps.reader?.(ctx);
    if (session !== undefined) {
      if (session.runs.length > 0) lines.push("", ...runLines(session.runs));
      lines.push(...requestLines(session.requests, nowMillis()));
    }
  } catch (error) {
    fileLogSink(join(ctx.sessionManager.getSessionDir(), "delegates.log")).write(
      "warn",
      "command.viewer_failed",
      errorFields(error),
    );
    lines.push("The stored runs could not be read.");
  }
  ctx.ui.notify(EffectArray.join(lines, "\n"), "error");
};

/** The catalogue, the session's runs, lanes, pending gates and requests, in one text block. */
export const printDelegatesListing = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
): Promise<void> => {
  const refused = deps.revoked?.();
  if (refused !== undefined) {
    await printRefusedListing(ctx, deps, refused);
    return;
  }
  const lines = EffectArray.map(
    deps.definitions,
    (definition) =>
      `${definition.name} — ${definition.role} — tools: ${EffectArray.join(definition.tools, ", ")}` +
      ` — skills: ${EffectArray.join(definition.skills ?? [], ", ") || "none"}` +
      ` — gates: ${
        EffectArray.join(
          EffectArray.map(definition.approval.gates, (gate) => gate.name),
          ", ",
        ) || "none"
      }`,
  );
  const handle = deps.supervisor?.();
  if (handle !== undefined) {
    try {
      const rows = await Effect.runPromise(
        handle.run(Effect.flatMap(ControlPlane, (plane) => plane.allRuns())),
      );
      const session = sessionViewOf(rows);
      if (session.runs.length > 0) lines.push("", ...runLines(session.runs));
      for (const lane of session.lanes) lines.push(laneLine(lane));
      const diagnostics = await Effect.runPromise(
        handle.run(Effect.flatMap(SkillsCatalogue, (skills) => skills.diagnostics)),
      );
      for (const diagnostic of diagnostics) {
        lines.push(`${diagnostic.code}: ${diagnostic.detail}`);
      }
    } catch (error) {
      deps.log().write("warn", "command.viewer_failed", errorFields(error));
      // A viewer never fails the command; the registry is always printed.
    }
  }
  ctx.ui.notify(EffectArray.join(lines, "\n"), "info");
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
    description: "List delegation agents, runs, lanes, pending gates and requests",
    handler: async (_args, ctx) => {
      await printDelegatesListing(ctx, deps);
    },
  });
  pi.registerCommand("delegates:answer", {
    description: "Answer a delegate's pending question, or open a picker",
    handler: async (args, ctx) => {
      await answerFromCommand(ctx, deps, args);
    },
  });
};
