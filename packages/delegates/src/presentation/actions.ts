/* oxlint-disable effecttsgo/async-function -- runInspectorAction is the inspector's promise seam */
import { Effect } from "effect";
import { control, type ControlRequest } from "../domain/orchestration/control.ts";
import { CommitService } from "../runtime/commit.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { errorFields, reasonOf } from "../runtime/log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { OverlayVerb } from "./overlay.ts";

/** The pinned status lines; every one names its target. */
export const actionLine = {
  stopped: (runId: string) => `stopped run ${runId}`,
  approved: (gate: string, runId: string) => `approved gate ${gate} on run ${runId}`,
  denied: (gate: string, runId: string) => `denied gate ${gate} on run ${runId}`,
  notApplicable: (verb: OverlayVerb, target: string) => `${verb} does not apply to ${target}`,
  refused: (target: string, message: string) => `${target}: ${message}`,
} as const;

export interface ActionTarget {
  readonly rowId: string;
  readonly runId: string;
  readonly gate?: string;
}

/** `run r1`, or `gate deploy on run r1` — the target every line names. */
export const targetLabel = (target: ActionTarget): string =>
  target.gate === undefined ? `run ${target.runId}` : `gate ${target.gate} on run ${target.runId}`;

/**
 * The one map from an activation to one existing write: `stop` on a run row,
 * `approve` or `deny` on a gate row.
 */
export const requestFor = (target: ActionTarget, verb: OverlayVerb): ControlRequest | undefined => {
  if (verb === "stop") {
    return target.gate === undefined ? { action: "stop", run: target.runId } : undefined;
  }
  return target.gate === undefined
    ? undefined
    : { action: verb, run: target.runId, gate: target.gate };
};

export interface ActionResult {
  readonly ok: boolean;
  /** The status line: names the target on success, the target and the refusal on failure. */
  readonly message: string;
}

const successLine = (target: ActionTarget, verb: OverlayVerb): string => {
  if (target.gate === undefined) return actionLine.stopped(target.runId);
  return verb === "deny"
    ? actionLine.denied(target.gate, target.runId)
    : actionLine.approved(target.gate, target.runId);
};

/**
 * One activation, one existing write. The control call commits and returns;
 * the owner's refresh runs immediately after, so the row settles on the next
 * push without the keypress waiting for settlement. A refusal is one line and
 * never a chat notification.
 */
export const runInspectorAction = async (input: {
  readonly runtime: SessionRuntime;
  readonly target: ActionTarget;
  readonly verb: OverlayVerb;
  /** The owner's refresh effect, run by the host after the write: not a settlement wait. */
  readonly refresh: () => Promise<void>;
}): Promise<ActionResult> => {
  const request = requestFor(input.target, input.verb);
  if (request === undefined) {
    return {
      ok: false,
      message: actionLine.notApplicable(input.verb, targetLabel(input.target)),
    };
  }
  try {
    // The control action is an effect; this promise seam crosses it once, for the two tags.
    await Effect.runPromise(
      control(request, { runtime: input.runtime, wait: { policy: "commit" } }).pipe(
        Effect.provideService(
          DurableHarness,
          DurableHarness.make(input.runtime.harness, input.runtime.bridge),
        ),
        Effect.provideService(CommitService, CommitService.make(input.runtime.bridge)),
      ),
    );
  } catch (error) {
    input.runtime.log.write("warn", "inspector.action_failed", {
      target: targetLabel(input.target),
      ...errorFields(error),
    });
    return {
      ok: false,
      message: actionLine.refused(targetLabel(input.target), reasonOf(error)),
    };
  }
  await input.refresh();
  return { ok: true, message: successLine(input.target, input.verb) };
};
