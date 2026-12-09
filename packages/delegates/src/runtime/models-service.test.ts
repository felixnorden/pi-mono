/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  stubHostSource,
  STUB_MODEL_ID,
  STUB_PROVIDER,
  stubModel,
} from "../../test-support/stub-model-source.ts";
import { HostModelAdapter, ModelsService } from "./models.ts";

it.effect("the host facade's three reads answer as effects", () => {
  const host = stubHostSource({ text: "hello" });
  const models = ModelsService.make(host);
  const adapter = new HostModelAdapter(host);
  return Effect.gen(function* () {
    const auth = yield* models.checkAuth(STUB_PROVIDER);
    const adapterAuth = yield* Effect.promise(() => adapter.checkAuth(STUB_PROVIDER));
    assert.deepStrictEqual(auth, adapterAuth);

    const available = yield* models.getAvailable();
    const adapterAvailable = yield* Effect.promise(() => adapter.getAvailable());
    assert.deepStrictEqual(available, adapterAvailable);

    const all = yield* models.getAllAvailable(STUB_PROVIDER);
    const adapterAll = yield* Effect.promise(() => adapter.getAllAvailable(STUB_PROVIDER));
    assert.deepStrictEqual(all, adapterAll);

    const scoped = yield* models.getAvailable(STUB_PROVIDER);
    assert.deepStrictEqual(scoped, [stubModel]);
    const everyType = yield* models.getAllAvailable();
    assert.strictEqual(everyType[0]?.id, STUB_MODEL_ID);
  });
});

it("a facade rejection stays the host's own error value", async () => {
  const hostError = new Error("the facade went away");
  const host = {
    ...stubHostSource(),
    getAvailableOfType: async () => Promise.reject(hostError),
  };
  const adapter = new HostModelAdapter(host);
  const received = await adapter.getAvailable().then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.strictEqual(received, hostError);
});
