import { Schema } from "effect";

/** The ten durable reasons plus `internal` for package-native failures. */
export const FailureReason = Schema.Literals([
  "model_error",
  "no_model",
  "aborted",
  "reset",
  "faulted",
  "orphaned",
  "interrupted",
  "restart_limit",
  "nothing_to_answer",
  "turn_limit",
  "internal",
]);
export type FailureReason = typeof FailureReason.Type;
export const FAILURE_REASONS = FailureReason.literals;

/** The settle outcome, one per task. A stopped or denied run records it and no failure fact. */
export const Resolution = Schema.Literals(["answered", "failed", "denied", "stopped"]);
export type Resolution = typeof Resolution.Type;

/** How a launch was asked to run: wait for the answer, or return at claim. */
export const Execution = Schema.Literals(["wait", "detached"]);
export type Execution = typeof Execution.Type;

/** Evidence only: `retryable` and `remedy` are derived at read and log time. */
export const FailureFact = Schema.Struct({
  reason: FailureReason,
  detail: Schema.NullOr(Schema.String),
});
export type FailureFact = typeof FailureFact.Type;
