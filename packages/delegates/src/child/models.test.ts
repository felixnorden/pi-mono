/* oxlint-disable effecttsgo/async-function -- the auth read is a promise API, and the test keeps it as one */
import { assert, it } from "@effect/vitest";
import type { Context } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { Array as EffectArray, Effect, Option, Redacted, Result } from "effect";
import { startModelStub } from "../../test-support/model-stub.ts";
import { childModels } from "./models.ts";

const provider = getBuiltinProviders()[0] ?? "anthropic";
const model = getBuiltinModels(provider as "anthropic")[0];
const endpointProvider = "deepseek" as const;
const endpointModel = getBuiltinModels(endpointProvider)[0];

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

it("the frame's endpoint reaches the model it names", async () => {
  const { provider: id, modelId } = known();
  const resolved = childModels({
    provider: id,
    model: modelId,
    apiKey: Redacted.make("sk-live-SECRET"),
    baseUrl: "http://127.0.0.1:9/v1",
    headers: { "x-gateway": "on" },
  });
  assert.ok(Result.isSuccess(resolved));
  const found = resolved.success.getModel(id, modelId);
  assert.ok(found !== undefined);
  // A gateway host resolves its endpoint into the frame; without this the child
  // would call the provider's public endpoint with the same key.
  assert.strictEqual(found.baseUrl, "http://127.0.0.1:9/v1");
  assert.strictEqual(found.headers?.["x-gateway"], "on");
  // The model stays available to the harness that asks for it by type.
  const available = await Effect.runPromise(
    Effect.promise(() => resolved.success.getAvailableOfType("chat")),
  );
  assert.ok(
    Option.isSome(EffectArray.findFirst(available, (entry) => String(entry.id) === modelId)),
    `available: ${available.length}`,
  );
});

it("a frame with no endpoint leaves the catalogue's own baseUrl alone", () => {
  const { provider: id, modelId } = known();
  const plain = childModels({ provider: id, model: modelId, apiKey: Redacted.make("sk-live") });
  assert.ok(Result.isSuccess(plain));
  const found = plain.success.getModel(id, modelId);
  assert.ok(found !== undefined);
  const catalogue = getBuiltinModels(id as "anthropic");
  const builtin = Option.getOrUndefined(
    EffectArray.findFirst(catalogue, (entry) => String(entry.id) === modelId),
  );
  assert.strictEqual(found.baseUrl, builtin?.baseUrl);
});

it("the frame's endpoint reaches the stub and streams an openai-completions turn", async () => {
  const stub = await startModelStub({ turns: [{ text: "hello from the stub" }] });
  try {
    const modelId = endpointModel === undefined ? undefined : String(endpointModel.id);
    if (modelId === undefined) throw new Error("the built-in catalogue has no deepseek chat model");
    const resolved = childModels({
      provider: endpointProvider,
      model: modelId,
      apiKey: Redacted.make("sk-live-SECRET"),
      baseUrl: stub.url,
    });
    assert.ok(Result.isSuccess(resolved));
    const found = resolved.success.getModel(endpointProvider, modelId);
    assert.ok(found !== undefined);
    const context = {
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
    } as unknown as Context;
    const message = await Effect.runPromise(
      Effect.promise(() => resolved.success.streamSimple(found, context).result()),
    );
    assert.strictEqual(message.stopReason, "stop");
    assert.strictEqual(
      EffectArray.join(
        EffectArray.map(message.content, (part) => (part.type === "text" ? part.text : "")),
        "",
      ),
      "hello from the stub",
    );
    assert.strictEqual(stub.requests.length, 1);
    assert.strictEqual(stub.requests[0]?.body?.model, modelId);
    assert.strictEqual(stub.requests[0]?.authorization, "Bearer sk-live-SECRET");
  } finally {
    await stub.close();
  }
});
