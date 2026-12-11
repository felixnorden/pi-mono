import type { Context } from "@earendil-works/chord/context";
import { Array as EffectArray, String as EffectString } from "effect";
import { ReadOnlySession, SessionFailed } from "@earendil-works/pi-durable";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the run-id hash is computed on a sync path with no Effect runtime */
import { createHash } from "node:crypto";
import {
  Context as EffectContext,
  Effect,
  Layer,
  Predicate,
  Ref,
  Result,
  Schema,
  Record as EffectRecord,
} from "effect";

export type HarnessCalls = {
  readonly call: <A>(
    operation: (context: Context) => Promise<A>,
    signal?: AbortSignal,
  ) => Promise<A>;
  /** A host hook for the one failure that closes the bridge; never throws. */
  readonly report?: (error: unknown) => void;
};

export class HarnessClosed extends Schema.TaggedError<
  HarnessClosed,
  { readonly brand: unique symbol }
>()("HarnessClosed", {
  reason: Schema.String,
}) {}

/** A rejection that leaves the harness usable: the call failed, the bridge did not close. */
export class HarnessFailure extends Schema.TaggedError<
  HarnessFailure,
  { readonly brand: unique symbol }
>()("HarnessFailure", {
  reason: Schema.String,
  cause: Schema.Unknown,
}) {}

/**
 * The two fatal durable errors: `SessionFailed` ends the session and `ReadOnlySession` refuses
 * writes. Every other rejection, `StorageRequestError` included, fails only that call.
 */
const isFatal = (error: unknown): boolean =>
  error instanceof SessionFailed || error instanceof ReadOnlySession;

const fatalReason = (error: unknown): string => {
  if (error instanceof SessionFailed && error.cause !== undefined) return fatalReason(error.cause);
  if (error instanceof Error) return error.message;
  if (Predicate.isObject(error)) {
    const message = error.message;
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
  }
>()("@ftrdotdev/pi-delegates/runtime/bridge/DurableBridge") {
  static readonly layer = (calls: HarnessCalls): Layer.Layer<DurableBridge> =>
    Layer.effect(DurableBridge, DurableBridge.make(calls));

  /**
   * The service value itself, for the read-only reader: it opens one store for
   * one read and has no layer to build, so it takes the same bridge program the
   * layer does without asking the composition root for a binding.
   */
  static readonly make = (calls: HarnessCalls): Effect.Effect<DurableBridge["Service"]> =>
    makeBridge(calls);
}

/** The bridge's program; `layer` is the only public way to build it. */
const makeBridge = (calls: HarnessCalls): Effect.Effect<DurableBridge["Service"]> =>
  Effect.gen(function* () {
    const closedRef = yield* Ref.make<HarnessClosed | undefined>(undefined);

    const call = <A>(
      operation: (context: Context) => Promise<A>,
    ): Effect.Effect<A, HarnessClosed | HarnessFailure> =>
      Effect.scoped(
        Effect.gen(function* () {
          const alreadyClosed = yield* Ref.get(closedRef);
          if (alreadyClosed !== undefined) return yield* alreadyClosed;

          // The enclosing scope owns the controller: it aborts when the call settles or interrupts.
          const signal = yield* Effect.abortSignal;

          const attempt: Effect.Effect<A, HarnessClosed | HarnessFailure> = Effect.tryPromise({
            try: () => calls.call(operation, signal),
            catch: (error): HarnessClosed | HarnessFailure =>
              isFatal(error)
                ? HarnessClosed.make({ reason: fatalReason(error) })
                : HarnessFailure.make({ reason: fatalReason(error), cause: error }),
          }).pipe(
            Effect.catchTag("HarnessClosed", (failure) =>
              Effect.gen(function* () {
                const current = yield* Ref.modify(closedRef, (value) =>
                  value === undefined ? [failure, failure] : [value, value],
                );
                if (current === failure) calls.report?.(failure);
                return yield* current;
              }),
            ),
          );
          return yield* attempt;
        }),
      );

    const closed: Effect.Effect<HarnessClosed | undefined> = Ref.get(closedRef);

    return DurableBridge.of({ call, closed });
  });
/** Canonical JSON: object keys sorted, arrays in order. */
export const stableJson = (value: unknown): string => {
  const canonical = (input: unknown): unknown => {
    if (EffectArray.isArray(input)) return EffectArray.map(input, canonical);
    if (Predicate.isObject(input)) {
      return EffectRecord.fromEntries(
        EffectArray.map(EffectRecord.keys(input).sort(), (key) => [key, canonical(input[key])]),
      );
    }
    return input;
  };
  return Result.getOrThrow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown))(canonical(value)),
  );
};

/**
 * Content-addressed: the same request in the same session maps to one
 * identity. The attempt number is added by `claimLaunch`, which reuses an
 * unfinished run and starts a new attempt once the run is terminal.
 */
export const requestId = (sessionId: string, request: object): string =>
  `run:${sessionId}:${EffectString.slice(createHash("sha256").update(stableJson(request)).digest("hex"), 0, 16)}`;
