import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- a slash-command viewer runs outside the Effect runtime */
import { join } from "node:path";
import type { AgentDefinition } from "../domain/definitions.ts";
import { viewSession, type RunView, type SessionView } from "../domain/view.ts";
import {
  answerRequest,
  declineRequest,
  pendingRequests,
  requestState,
  type RequestRecord,
} from "../domain/orchestration/requests.ts";
import { detachedPart, laneLine, runStatusLine } from "../presentation/wording.ts";
import { errorFields, fileLogSink, type LogSink } from "../runtime/log.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { CommitService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { Array as EffectArray, DateTime, Effect, Ref, String as EffectString } from "effect";
import { noticeFor, type RefusedVerdict } from "./revocation.ts";

export interface CommandDeps {
  readonly definitions: readonly AgentDefinition[];
  /** The current handle; absent before a session opens or after it closes. */
  readonly session?: Ref.Ref<HandleAccessor | undefined>;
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

const TYPE_SOMETHING = "Type something.";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The answer a chosen request takes: a label, free text, or `undefined` for a cancelled dialog. */
const pickAnswer = async (
  ctx: ExtensionContext,
  record: RequestRecord,
): Promise<string | undefined> => {
  if (record.options.length === 0) {
    return ctx.ui.input(`Answer request ${record.requestId}`, "Type the answer");
  }
  const labels = EffectArray.map(record.options, (option) => option.label);
  const chosen = await ctx.ui.select(`Answer request ${record.requestId}`, [
    ...labels,
    ...(record.allowOther ? [TYPE_SOMETHING] : []),
  ]);
  if (chosen === undefined) return undefined;
  if (chosen !== TYPE_SOMETHING) return chosen;
  return ctx.ui.input(`Answer request ${record.requestId}`, "Type the answer");
};

/** One crossing for the command surface: read through the harness service. */
const readThrough = <A>(
  runtime: SessionRuntime,
  effect: Effect.Effect<A, never, DurableHarness>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
    ),
  );

/** One crossing for the command surface's writes: the harness and the commit service both. */
const writeThrough = <A, E>(
  runtime: SessionRuntime,
  effect: Effect.Effect<A, E, DurableHarness | CommitService>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(DurableHarness, DurableHarness.make(runtime.harness, runtime.bridge)),
      Effect.provideService(CommitService, CommitService.make(runtime.bridge)),
    ),
  );

/** Both paths call the same write: an answer, or a decline when the dialog is cancelled. */
const answerFromCommand = async (
  ctx: ExtensionContext,
  deps: CommandDeps,
  text: string,
): Promise<void> => {
  const runtime = deps.session === undefined ? undefined : Ref.getUnsafe(deps.session)?.runtime;
  if (runtime === undefined) {
    ctx.ui.notify("The delegation runtime is not ready.", "error");
    return;
  }
  const sessionId = runtime.sessionId;
  const parsed = parseAnswerArgs(text);
  if (parsed !== undefined) {
    try {
      await writeThrough(runtime, answerRequest({ ...parsed, sessionId }, runtime));
      ctx.ui.notify(`answer ${parsed.run}: answered`, "info");
    } catch (error) {
      deps.log().write("warn", "command.answer_failed", errorFields(error));
      ctx.ui.notify(messageOf(error), "error");
    }
    return;
  }
  try {
    const pending = await readThrough(runtime, pendingRequests(runtime.now()));
    if (pending.length === 0) {
      ctx.ui.notify("No delegation request is waiting.", "info");
      return;
    }
    const labels = EffectArray.map(
      pending,
      (record) => `${record.runId} · ${record.requestId} · ${record.prompt}`,
    );
    const chosen = await ctx.ui.select("Answer which delegation request?", labels);
    if (chosen === undefined) return;
    const record = pending[labels.indexOf(chosen)];
    if (record === undefined) return;
    const answer = await pickAnswer(ctx, record);
    if (answer === undefined) {
      await writeThrough(
        runtime,
        declineRequest({ run: record.runId, request: record.requestId, sessionId }, runtime),
      );
      ctx.ui.notify(`decline ${record.runId}: cancelled`, "info");
      return;
    }
    await writeThrough(
      runtime,
      answerRequest({ run: record.runId, request: record.requestId, answer, sessionId }, runtime),
    );
    ctx.ui.notify(`answer ${record.runId}: answered`, "info");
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
  const runtime = deps.session === undefined ? undefined : Ref.getUnsafe(deps.session)?.runtime;
  if (runtime !== undefined) {
    try {
      const session = await readThrough(runtime, viewSession(runtime));
      if (session.runs.length > 0) lines.push("", ...runLines(session.runs));
      for (const lane of session.lanes) lines.push(laneLine(lane));
      for (const gate of session.gates) {
        lines.push(`gate ${gate.gate} pending for ${gate.runId}`);
      }
      lines.push(...requestLines(session.requests, runtime.now()));
      for (const diagnostic of Effect.runSync(runtime.skills.diagnostics)) {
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
