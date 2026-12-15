import { Context, Effect, Layer } from "effect";

/** The guard's bad example: three ways to leave the composition root. */
class Probe extends Context.Service<Probe, { readonly value: number }>()(
  "@ftrdotdev/pi-delegates/test-support/fixtures/hygiene/hand-built-provider.fixture/Probe",
) {}
export const ProbeLayer = (value: number): Layer.Layer<Probe> => Layer.succeed(Probe, { value });

const legacy = { layer: (value: number) => ProbeLayer(value) };

const runtime = Effect.succeed(1);

export const bad = {
  runtime: () => runtime,
  built: Layer.build(ProbeLayer(2)),
  asked: legacy.layer(3),
};
