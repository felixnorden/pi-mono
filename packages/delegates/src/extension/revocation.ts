/* oxlint-disable effecttsgo/global-timers, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LogSink } from "../runtime/log.ts";
import type { CoexistenceVerdict } from "./guard.ts";

export type RefusedVerdict = Extract<CoexistenceVerdict, { kind: "refused" }>;

export const OWN_TOOL_NAMES = ["delegate_launch", "delegate_control", "delegate_status"] as const;
const OWN: ReadonlySet<string> = new Set(OWN_TOOL_NAMES);

/** How long a refusal waits for the old runtime before the start carries on. */
export const REVOCATION_CLOSE_MS = 2_000;

export const withoutOwn = (active: readonly string[]): string[] =>
  active.filter((name) => !OWN.has(name));

/** The names the filter removes; the report logs exactly these. */
export const droppedOwn = (active: readonly string[]): string[] =>
  active.filter((name) => OWN.has(name));

export const revokeTools = (pi: ExtensionAPI): readonly string[] => {
  const active = pi.getActiveTools();
  pi.setActiveTools(withoutOwn(active));
  return droppedOwn(active);
};

export interface RevocationState {
  verdict?: RefusedVerdict;
}

export const noticeFor = (verdict: RefusedVerdict): string =>
  `${verdict.message}\n` +
  "Delegates is shutting down. Runs committed before this refusal stay readable and " +
  "resume in a session without the conflict.";

/** The notice as one stderr line: a non-TUI consumer reads exactly one. */
export const stderrLineFor = (verdict: RefusedVerdict): string =>
  noticeFor(verdict).replaceAll("\n", " ");

export interface RefusalReport {
  readonly ctx: ExtensionContext;
  readonly verdict: RefusedVerdict;
  /** The tools this refusal removed from the active set; empty in the first-start shape. */
  readonly removed: readonly string[];
  readonly log: LogSink;
}

/** The one user-visible report: a notice, an stderr line off-TUI, and a log line. */
export const reportRefusal = ({ ctx, verdict, removed, log }: RefusalReport): void => {
  const message = noticeFor(verdict);
  ctx.ui.notify(message, "error");
  if (ctx.mode === "print" || ctx.mode === "json") {
    process.stderr.write(`${stderrLineFor(verdict)}\n`);
  }
  log.write("error", "coexistence.revoked", {
    conflict: verdict.conflict,
    ...(removed.length === 0 ? {} : { removed: removed.join(",") }),
  });
};

/**
 * Waits at most `ms` for `close`. A close that misses the bound or fails calls
 * `onOverdue` and the start carries on; a late rejection is caught here.
 */
export const closeWithin = async (
  close: () => Promise<void>,
  ms: number,
  onOverdue: (error?: unknown) => void,
): Promise<void> => {
  const settling = close().then(
    () => "closed" as const,
    (error: unknown) => {
      onOverdue(error);
      return "failed" as const;
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  const outcome = await Promise.race([settling, late]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome !== "late") return;
  onOverdue();
};
