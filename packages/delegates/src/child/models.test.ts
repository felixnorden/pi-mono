/* oxlint-disable effecttsgo/async-function -- the auth read is a promise API, and the test keeps it as one */
import { assert, it } from "@effect/vitest";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { Effect, Redacted, Result } from "effect";
import { childModels } from "./models.ts";

const provider = getBuiltinProviders()[0] ?? "anthropic";
const model = getBuiltinModels(provider as "anthropic")[0];

const known = (): { readonly provider: string; readonly modelId: string } => {
  if (model === undefined) throw new Error("the built-in catalogue has no chat model");
  return { provider, modelId: String(model.id) };
};

it("a built-in provider and model resolve from the catalogue", () => {
  const { provider: id, modelId } = known();
  const resolved = childModels({
    provider: id,
    model: modelId,
    apiKey: Redacted.make("sk-live-SECRET"),
  });
  assert.ok(Result.isSuccess(resolved));
  assert.ok(resolved.success.getModel(id, modelId) !== undefined);
});

it("the frame's key is the only credential the model layer resolves", async () => {
  const { provider: id, modelId } = known();
  const resolved = childModels({
    provider: id,
    model: modelId,
    apiKey: Redacted.make("sk-live-SECRET"),
  });
  assert.ok(Result.isSuccess(resolved));
  const found = resolved.success.getModel(id, modelId);
  assert.ok(found !== undefined);
  const auth = await Effect.runPromise(Effect.promise(() => resolved.success.getAuth(found)));
  assert.strictEqual(auth?.auth.apiKey, "sk-live-SECRET");
});

it("an unknown provider or model refuses with a named value", () => {
  const resolved = childModels({
    provider: "absent-provider",
    model: "absent-model",
    apiKey: Redacted.make("sk-live-SECRET"),
  });
  assert.ok(Result.isFailure(resolved));
  assert.match(resolved.failure.message, /absent-provider\/absent-model/);
});
