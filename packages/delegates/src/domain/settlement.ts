import type { Draft } from "@earendil-works/chord/delta";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Schema } from "effect";
import { failureDetailText, type LogSink } from "../runtime/log.ts";
import { FAILURE_REASONS, FailureReason, type FailureFact, type Resolution } from "./failure.ts";
import type { RunMetadata } from "./run-records.ts";

export { Execution, FAILURE_REASONS, FailureFact, FailureReason, Resolution } from "./failure.ts";

export const Remedy = Schema.Literals(["relaunch", "narrow", "fix_config"]);
export type Remedy = typeof Remedy.Type;

/** Exhaustive: a new reason fails the type-check here, before any test runs. */
const REMEDIES: Readonly<Record<FailureReason, Remedy>> = {
  model_error: "relaunch",
  interrupted: "relaunch",
  faulted: "relaunch",
  orphaned: "relaunch",
  restart_limit: "relaunch",
  aborted: "relaunch",
  reset: "relaunch",
  internal: "relaunch",
  turn_limit: "narrow",
  nothing_to_answer: "narrow",
  no_model: "fix_config",
};

export const remedyOf = (reason: FailureReason): Remedy => REMEDIES[reason];

/** Retryability is observed evidence, never a classification of the text. */
export const retryableOf = (retryCount: number): boolean => retryCount > 0;

/** A durable settlement reason; anything the package did not observe is `internal`. */
export const reasonFor = (reason: string | undefined): FailureReason =>
  reason !== undefined && (FAILURE_REASONS as readonly string[]).includes(reason)
    ? (reason as FailureReason)
    : "internal";

export interface RecordedSettlement {
  readonly failure: FailureFact;
  readonly retryable: boolean;
  readonly remedy: Remedy;
}

export interface SettlementFact {
  readonly resolution: Resolution;
  readonly reason?: FailureReason;
  readonly rawDetail?: string;
}

/**
 * The settle outcome of one task, and no failure fact: a group ends with a
 * resolution but writes no failure, so the notice still names it.
 */
export const recordResolution = (
  doc: Draft<RunMetadata & JsonObject>,
  resolution: Resolution,
): void => {
  doc.resolution = resolution;
  doc.failure = null;
};

/**
 * The only writer of terminal facts: one document write per settlement, no log
 * line. The caller already holds the run's draft, so this module never reads the
 * store and the module graph stays acyclic. Returns the failure evidence for the
 * log line, or `undefined` when the run did not fail.
 */
export const recordSettlement = async (
  doc: Draft<RunMetadata & JsonObject>,
  fact: SettlementFact,
): Promise<RecordedSettlement | undefined> => {
  recordResolution(doc, fact.resolution);
  if (fact.resolution !== "failed") return undefined;
  const failure: FailureFact = {
    reason: fact.reason ?? "internal",
    detail: failureDetailText(fact.rawDetail),
  };
  doc.failure = failure;
  return {
    failure,
    retryable: retryableOf(doc.retryCount),
    remedy: remedyOf(failure.reason),
  };
};

/** Exactly one error line per failed run. */
export const logRunFailed = (
  log: LogSink,
  runId: string,
  failure: FailureFact,
  retryable: boolean,
): void => {
  log.write("error", "run.failed", {
    runId,
    reason: failure.reason,
    detail: failure.detail,
    retryable,
    remedy: remedyOf(failure.reason),
  });
};

/** One settlement, announced in-process after its commit landed. */
export interface SettleEvent {
  readonly runId: string;
}

/**
 * The in-process carrier between the recorder (inside a run task) and the
 * batcher (a session-level observer). One per session, so it cannot leak
 * across sessions. A caller that marks a run which had already settled emits
 * the same event, because the recorder's event was spent on the unmarked
 * document.
 */
export interface SettleSignal {
  readonly emit: (event: SettleEvent) => void;
  readonly on: (listener: (event: SettleEvent) => void) => () => void;
}

export const makeSettleSignal = (): SettleSignal => {
  const listeners = new Set<(event: SettleEvent) => void>();
  return {
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    on: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** The signal a runtime without one uses: no settlement is announced. */
export const nullSettleSignal: SettleSignal = {
  emit: () => {},
  on: () => () => {},
};
