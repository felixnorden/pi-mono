import type { Storage } from "@earendil-works/pi-durable";
import { Context, Effect, Layer, Schema } from "effect";

/** The session's durable store: one per session, opened and closed by the seam layer. */
// oxlint-disable-next-line @ftrdotdev/effect-conventions/inline-service-shape -- Storage is the released pi-durable interface this service provides directly
export class StorageService extends Context.Service<StorageService, Storage>()(
  "@ftrdotdev/pi-delegates/runtime/storage/StorageService",
) {
  /**
   * The store, opened once per build; a failed open fails the build here.
   * `Harness.close` owns the backend once the harness holds it, so this layer
   * adds no finalizer: the only other close is the graph's own failure path,
   * which releases a store the harness never received.
   */
}
export const StorageServiceLayer = (
  open: () => Promise<Storage>,
): Layer.Layer<StorageService, StorageError> =>
  Layer.effect(
    StorageService,
    Effect.tryPromise({
      try: open,
      catch: (cause) => StorageError.make({ cause }),
    }),
  );

/** The store could not be opened; the layer refuses the build rather than expose no store. */
export class StorageError extends Schema.TaggedError<
  StorageError,
  { readonly brand: unique symbol }
>()("StorageError", { cause: Schema.Defect() }) {}
