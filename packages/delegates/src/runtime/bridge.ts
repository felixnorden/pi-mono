import type { Context } from "@earendil-works/chord/context";
import { ReadOnlySession, SessionFailed } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { Context as EffectContext, Effect, Layer, Ref, Schema } from "effect";

export type HarnessCalls = {
  readonly call: <A>(
    operation: (context: Context) => Promise<A>,
    signal?: AbortSignal,
  ) => Promise<A>;
  /** A host hook for the one failure that closes the bridge; never throws. */
  readonly report?: (error: unknown) => void;
};

export class HarnessClosed extends Schema.TaggedError<HarnessClosed>()("HarnessClosed", {
  reason: Schema.String,
}) {}

/** A rejection that leaves the harness usable: the call failed, the bridge did not close. */
export class HarnessFailure extends Schema.TaggedError<HarnessFailure>()("HarnessFailure", {
  reason: Schema.String,
  cause: Schema.Unknown,
}) {}

/**
 * The two fatal durable errors: `SessionFailed` ends the session and `ReadOnlySession` refuses
 * writes. Every other rejection, `StorageRequestError` included, fails only that call.
 */
const isFatal = (error: unknown): boolean =>
  error instanceof SessionFailed || error instanceof ReadOnlySession;

const reasonOf = (error: unknown): string => {
  if (error instanceof SessionFailed && error.cause !== undefined) return reasonOf(error.cause);
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
};

/**
 * The single asynchronous seam between the Effect domain and the durable
 * harness. Nothing else calls the harness directly.
 */
export class DurableBridge extends EffectContext.Service<
  DurableBridge,
  {
    readonly call: <A>(
      operation: (context: Context) => Promise<A>,
    ) => Effect.Effect<A, HarnessClosed | HarnessFailure>;
    readonly closed: Effect.Effect<HarnessClosed | undefined>;
    readonly report: (error: unknown) => Effect.Effect<void>;
  }
>()("delegates/DurableBridge") {
  static readonly layer = (
    calls: HarnessCalls,
    options: { readonly signal?: AbortSignal } = {},
  ): Layer.Layer<DurableBridge> =>
    Layer.effect(
      DurableBridge,
      Effect.gen(function* () {
        const closedRef = yield* Ref.make<HarnessClosed | undefined>(undefined);

        const call = <A>(
          operation: (context: Context) => Promise<A>,
        ): Effect.Effect<A, HarnessClosed | HarnessFailure> =>
          Effect.gen(function* () {
            const alreadyClosed = yield* Ref.get(closedRef);
            if (alreadyClosed !== undefined) return yield* Effect.fail(alreadyClosed);

            const controller = new AbortController();
            const signal =
              options.signal === undefined
                ? controller.signal
                : AbortSignal.any([options.signal, controller.signal]);

            const attempt: Effect.Effect<A, HarnessClosed | HarnessFailure> = Effect.tryPromise({
              try: () => calls.call(operation, signal),
              catch: (error): HarnessClosed | HarnessFailure =>
                isFatal(error)
                  ? new HarnessClosed({ reason: reasonOf(error) })
                  : new HarnessFailure({ reason: reasonOf(error), cause: error }),
            }).pipe(
              Effect.matchEffect({
                onFailure: (failure): Effect.Effect<never, HarnessClosed | HarnessFailure> =>
                  failure instanceof HarnessClosed
                    ? Effect.gen(function* () {
                        const current = yield* Ref.modify(closedRef, (value) =>
                          value === undefined ? [failure, failure] : [value, value],
                        );
                        if (current === failure) calls.report?.(failure);
                        return yield* Effect.fail(current);
                      })
                    : Effect.fail(failure),
                onSuccess: (value) => Effect.succeed(value),
              }),
              Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
              Effect.ensuring(Effect.sync(() => controller.abort())),
            );
            return yield* attempt;
          });

        const closed: Effect.Effect<HarnessClosed | undefined> = Ref.get(closedRef);

        const report = (error: unknown): Effect.Effect<void> =>
          Effect.sync(() => {
            calls.report?.(error);
          });

        return DurableBridge.of({ call, closed, report });
      }),
    );
}

/** Canonical JSON: object keys sorted, arrays in order. */
export const stableJson = (value: unknown): string => {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.keys(input as Record<string, unknown>)
          .sort()
          .map((key) => [key, canonical((input as Record<string, unknown>)[key])]),
      );
    }
    return input;
  };
  return JSON.stringify(canonical(value));
};

/**
 * Content-addressed: the same request in the same session maps to one
 * identity. The attempt number is added by `claimLaunch`, which reuses an
 * unfinished run and starts a new attempt once the run is terminal.
 */
export const requestId = (sessionId: string, request: object): string =>
  `run:${sessionId}:${createHash("sha256").update(stableJson(request)).digest("hex").slice(0, 16)}`;
