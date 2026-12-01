import { Context, Effect, Layer } from "effect";

/** The guard's bad example: three ways to leave the composition root. */
class Probe extends Context.Service<Probe, number>()(
  "@ftrdotdev/pi-delegates/test-support/fixtures/hygiene/hand-built-provider.fixture/Probe",
) {
  static layer(value: number): Layer.Layer<Probe> {
    return Layer.succeed(Probe, value);
  }
}

const runtime = Effect.succeed(1);

export const bad = {
  runtime: () => runtime,
  built: Layer.build(Probe.layer(2)),
  asked: Probe.layer(3),
};
