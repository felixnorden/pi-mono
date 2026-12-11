import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a slash-command viewer runs outside the Effect runtime */
import { join } from "node:path";
import type { AgentDefinition } from "../domain/definitions.ts";
import { sessionViewOf, type RunView, type SessionView } from "../domain/view.ts";
import { requestState, type RequestRecord } from "../domain/orchestration/requests.ts";
import type { RequestRow } from "../control/schema.ts";
import { Schema } from "effect";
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

const TYPE_SOMETHING = "Type something.";

/** The questions a request row carries, as the child's document held them. */
const Questions = Schema.Struct({
  prompt: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.NullOr(Schema.String),
      recommended: Schema.Boolean,
    }),
  ),
  allowOther: Schema.Boolean,
});

const questionsOf = (row: RequestRow): typeof Questions.Type | undefined => {
  const decoded = Schema.decodeOption(Schema.fromJsonString(Questions))(row.questions);
  return decoded._tag === "Some" ? decoded.value : undefined;
};

/** The answer a chosen row takes: a label, free text, or `undefined` for a cancelled dialog. */
const pickAnswer = async (ctx: ExtensionContext, row: RequestRow): Promise<string | undefined> => {
  const questions = questionsOf(row);
  if (questions === undefined || questions.options.length === 0) {
    return ctx.ui.input(`Answer request ${row.requestId}`, "Type the answer");
  }
  const labels = EffectArray.map(questions.options, (option) => option.label);
  const chosen = await ctx.ui.select(`Answer request ${row.requestId}`, [
    ...labels,
    ...(questions.allowOther ? [TYPE_SOMETHING] : []),
  ]);
  if (chosen === undefined) return undefined;
  if (chosen !== TYPE_SOMETHING) return chosen;
  return ctx.ui.input(`Answer request ${row.requestId}`, "Type the answer");
};

/** The plane's pending requests, oldest first; an expired row is not offered. */
const pendingRequests = async (handle: SupervisorHandle): Promise<readonly RequestRow[]> => {
  const rows = await Effect.runPromise(
    handle.run(Effect.flatMap(ControlPlane, (plane) => plane.allRequests().pipe(Effect.orDie))),
  );
  const now = nowMillis();
  return EffectArray.filter(
    rows,
    (row) => row.status === "pending" && !(row.deadline > 0 && now >= row.deadline),
  ).sort((left, right) => left.requestedAt - right.requestedAt);
};

const actOnRequest = async (
  handle: SupervisorHandle,
  runId: string,
  verb:
    | { readonly kind: "answer"; readonly askId: string; readonly answer: string }
    | { readonly kind: "decline"; readonly askId: string },
): Promise<void> => {
  const acted = await Effect.runPromise(
    handle.run(Effect.flatMap(RunRouter, (router) => router.act(runId, verb))),
  );
  if (Result.isFailure(acted)) throw new Error(acted.failure.detail);
};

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
  if (parsed !== undefined) {
    try {
      await actOnRequest(handle, parsed.run, {
        kind: "answer",
        askId: parsed.request,
        answer: parsed.answer,
      });
      ctx.ui.notify(`answer ${parsed.run}: answered`, "info");
    } catch (error) {
      deps.log().write("warn", "command.answer_failed", errorFields(error));
      ctx.ui.notify(messageOf(error), "error");
    }
    return;
  }
  try {
    const pending = await pendingRequests(handle);
    if (pending.length === 0) {
      ctx.ui.notify("No delegation request is waiting.", "info");
      return;
    }
    const labels = EffectArray.map(
      pending,
      (row) => `${row.runId} · ${row.requestId} · ${questionsOf(row)?.prompt ?? ""}`,
    );
    const chosen = await ctx.ui.select("Answer which delegation request?", labels);
    if (chosen === undefined) return;
    const row = pending[labels.indexOf(chosen)];
    if (row === undefined) return;
    const answer = await pickAnswer(ctx, row);
    if (answer === undefined) {
      // A cancelled dialog declines the request; the run settles denied.
      await actOnRequest(handle, row.runId, { kind: "decline", askId: row.requestId });
      ctx.ui.notify(`decline ${row.runId}: cancelled`, "info");
      return;
    }
    await actOnRequest(handle, row.runId, {
      kind: "answer",
      askId: row.requestId,
      answer,
    });
    ctx.ui.notify(`answer ${row.runId}: answered`, "info");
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
      const members = await Effect.runPromise(
        handle.run(Effect.flatMap(ControlPlane, (plane) => plane.allGroupMembers())),
      );
      const session = sessionViewOf(rows, members);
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
