/* oxlint-disable effecttsgo/async-function -- `ManagedRuntime`'s promise API is the shape under test */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, ManagedRuntime } from "effect";

/**
 * The model claim the layer slices rest on: a managed runtime's dispose is
 * idempotent and re-awaitable, so one scope closes exactly once no matter how
 * many callers await the close.
 */
class Probe extends Context.Service<Probe, { readonly value: number }>()(
  "@ftrdotdev/pi-delegates/test-support/platform-layer.test/Probe",
) {}

it("a layer runs its finalizer once when the runtime is disposed twice", async () => {
  let finalizers = 0;
  const layer = Layer.effect(
    Probe,
    Effect.acquireRelease(
      Effect.sync(() => Probe.of({ value: 1 })),
      () =>
        Effect.sync(() => {
          finalizers += 1;
        }),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  try {
    const probe = await runtime.runPromise(Probe);
    assert.strictEqual(probe.value, 1);
    await runtime.dispose();
    await runtime.dispose();
    assert.strictEqual(finalizers, 1);
  } finally {
    await runtime.dispose();
  }
});
