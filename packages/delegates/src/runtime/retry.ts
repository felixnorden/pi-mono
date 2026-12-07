import { Duration, Effect, Schedule, Schema } from "effect";

/** One attempt threw; the policy decides whether another attempt runs. */
export class RetryAttemptFailed extends Schema.TaggedError<
  RetryAttemptFailed,
  { readonly brand: unique symbol }
>()("RetryAttemptFailed", { cause: Schema.Defect() }) {}

/** How often to retry, and how many attempts in total. */
export interface RetryPolicy {
  /** Total attempts, including the first. A policy below 1 runs once. */
  readonly attempts: number;
  /** Spacing between attempts, in milliseconds. */
  readonly everyMs: number;
}

/** A failed read pass retries once, before the next push or backstop takes over. */
export const READ_ATTEMPTS = 2;
/** Short enough that a transient failure does not wait for the next poll. */
export const READ_RETRY_MS = 250;

/**
 * Retry a typed failure on the Effect `Clock`.
 *
 * The delay comes from the context's clock, so a test advances `TestClock`
 * instead of sleeping. A caller that runs outside Effect keeps its own timer
 * port; this helper is for the Effect side of a boundary.
 */
export const retryEffect = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  policy: RetryPolicy,
): Effect.Effect<A, E, R> =>
  Effect.retry(effect, {
    schedule: Schedule.spaced(Duration.millis(policy.everyMs)),
    times: Math.max(0, policy.attempts - 1),
  });

/**
 * A promise operation as one effect, so a rejection is a typed failure and
 * retries like any other. `SessionRuntime.retry` runs this on the session
 * clock, which keeps a Promise boundary on the same policy as the Effect side.
 */
export const retryPromise = <A>(
  operation: () => Promise<A>,
  policy: RetryPolicy,
): Effect.Effect<A, RetryAttemptFailed> =>
  retryEffect(
    Effect.tryPromise({ try: operation, catch: (cause) => RetryAttemptFailed.make({ cause }) }),
    policy,
  );
