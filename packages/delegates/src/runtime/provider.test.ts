/* oxlint-disable effecttsgo/async-function, effecttsgo/global-json, effecttsgo/prefer-effect-string -- the assertion reads the plain string and its JSON form, and it drives Effect.runPromise */
import { assert, it } from "@effect/vitest";
import type { Models } from "@earendil-works/pi-ai/models";
import { Effect, Redacted, Result } from "effect";
import { providerFor } from "./provider.ts";

/** Only the two members the seam reads; the rest of `Models` is never called. */
const models = (options: { readonly known: boolean; readonly apiKey?: string }): Models =>
  ({
    getModel: () => (options.known ? ({ provider: "demo", id: "demo-model" } as never) : undefined),
    getAuth: async () => ({
      auth: options.apiKey === undefined ? {} : { apiKey: options.apiKey },
    }),
  }) as unknown as Models;

it("the resolved credential and base url become the frame configuration", async () => {
  const provider = await Effect.runPromise(
    providerFor(models({ known: true, apiKey: "sk-live-SECRET" }))({
      provider: "demo",
      modelId: "demo-model",
    }),
  );

  assert.strictEqual(provider.provider, "demo");
  assert.strictEqual(provider.model, "demo-model");
  assert.strictEqual(Redacted.value(provider.apiKey), "sk-live-SECRET");
  // The value never stringifies its secret.
  assert.ok(!JSON.stringify(provider).includes("sk-live"));
});

it("an unknown model refuses by name", async () => {
  const result = await Effect.runPromise(
    providerFor(models({ known: false }))({ provider: "demo", modelId: "absent" }).pipe(
      Effect.result,
    ),
  );

  assert.ok(Result.isFailure(result));
  assert.ok(result.failure.message.includes("demo/absent"));
});

it("a provider with no configured key refuses", async () => {
  const result = await Effect.runPromise(
    providerFor(models({ known: true }))({ provider: "demo", modelId: "demo-model" }).pipe(
      Effect.result,
    ),
  );

  assert.ok(Result.isFailure(result));
  assert.ok(result.failure.message.includes("no configured credential"));
});
