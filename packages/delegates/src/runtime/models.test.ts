/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Schema, String as EffectString, Option } from "effect";
import {
  stubHostSource,
  stubModel,
  STUB_MODEL_ID,
  STUB_PROVIDER,
} from "../../test-support/stub-model-source.ts";
import {
  HostModelAdapter,
  UnsupportedModelCapability,
  type UnsupportedCapability,
} from "./models.ts";

const answerText = async (harness: Harness, conversationId: number): Promise<string> => {
  const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  const view = await conversation.context(BACKGROUND_CONTEXT);
  const last = Option.getOrUndefined(
    EffectArray.findFirst([...view.messages].reverse(), (message) => message.role === "assistant"),
  ) as AssistantMessage | undefined;
  return EffectArray.join(
    EffectArray.map(last?.content ?? [], (part) => (part.type === "text" ? part.text : "")),
    "",
  );
};

it("a durable run is answered by the host registry's model", async () => {
  const host = stubHostSource({ text: "hello" });
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: new HostModelAdapter(host), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: STUB_PROVIDER, modelId: STUB_MODEL_ID } },
    });
    const settled = await (
      await root.submit({ type: "input", content: "hi" }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT);
    assert.strictEqual(settled.status, "done");
    assert.strictEqual(await answerText(harness, root.id as unknown as number), "hello");
    assert.deepStrictEqual(host.calls, [{ provider: STUB_PROVIDER, modelId: STUB_MODEL_ID }]);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

it("simple completion is served from the streamed result", async () => {
  const host = stubHostSource({ text: "short" });
  const adapter = new HostModelAdapter(host);
  const message = await adapter.completeSimple(stubModel, { messages: [] });
  assert.strictEqual(message.content[0]?.type, "text");
  assert.strictEqual(message.content[0]?.type === "text" ? message.content[0].text : "", "short");
  assert.strictEqual(host.streamSimpleCalls, 1);
  assert.strictEqual(host.completeSimpleCalls, 0);
});

const unsupportedMembers: ReadonlyArray<{
  readonly capability: UnsupportedCapability;
  readonly call: (adapter: HostModelAdapter) => unknown;
}> = [
  { capability: "providerEnumeration", call: (adapter) => adapter.getProviders() },
  { capability: "providerSignIn", call: (adapter) => adapter.login() },
  { capability: "providerSignOut", call: (adapter) => adapter.logout("stub") },
  { capability: "deferredStream", call: (adapter) => adapter.streamDeferred() },
  { capability: "deferredFetch", call: (adapter) => adapter.fetchDeferred(stubModel) },
  { capability: "deferredCancel", call: (adapter) => adapter.cancelDeferred(stubModel) },
];

it("each unsupported capability names itself", async () => {
  const host = stubHostSource();
  const adapter = new HostModelAdapter(host);
  for (const { capability, call } of unsupportedMembers) {
    let caught: unknown;
    try {
      await call(adapter);
    } catch (error) {
      caught = error;
    }
    assert.ok(Schema.is(UnsupportedModelCapability)(caught), capability);
    assert.strictEqual(caught.capability, capability);
    assert.ok(EffectString.includes(caught.message, capability), caught.message);
    const namesProvider =
      capability === "providerSignOut" ||
      capability === "deferredFetch" ||
      capability === "deferredCancel";
    if (namesProvider) assert.ok(EffectString.includes(caught.message, "stub"), caught.message);
  }
  assert.deepStrictEqual(host.calls, []);
});

it("catalogue and auth reads come from the facade", async () => {
  const host = stubHostSource();
  const adapter = new HostModelAdapter(host);
  assert.deepStrictEqual(adapter.getModelsOfType("chat"), [stubModel]);
  assert.deepStrictEqual(await adapter.getAvailableOfType("chat"), [stubModel]);
  assert.deepStrictEqual(await adapter.getAuth("stub"), { auth: {}, source: "api-key" });
  assert.deepStrictEqual(await adapter.checkAuth("stub"), {
    type: "api_key",
    source: "environment",
  });
  assert.strictEqual(adapter.getModel(STUB_PROVIDER, STUB_MODEL_ID)?.id, STUB_MODEL_ID);
});

it("an unknown model produces the host's error, not a substitute", async () => {
  const host = stubHostSource();
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: new HostModelAdapter(host), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: STUB_PROVIDER, modelId: "missing" } },
    });
    const settled = await (
      await root.submit({ type: "input", content: "hi" }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT);
    assert.strictEqual(settled.status, "unanswered");
    assert.strictEqual(settled.status === "unanswered" ? settled.reason : undefined, "no_model");
    assert.deepStrictEqual(host.calls, []);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

it("getAvailable filters by provider and forwards auth options", async () => {
  const other = { ...stubModel, id: "other-1", provider: "other" };
  const host = stubHostSource({
    models: [stubModel, other],
    available: [stubModel, other] as never,
  });
  const calls: unknown[][] = [];
  const original = host.getAvailableOfType;
  host.getAvailableOfType = (async (...args: unknown[]) => {
    calls.push(args);
    return (original as (...inner: unknown[]) => unknown)(...args);
  }) as typeof host.getAvailableOfType;
  const adapter = new HostModelAdapter(host);
  const options = { signal: new AbortController().signal };
  assert.deepStrictEqual(await adapter.getAvailable("stub", options), [stubModel]);
  assert.deepStrictEqual(await adapter.getAvailable(), [stubModel, other]);
  assert.deepStrictEqual(calls[0], ["chat", "stub", options]);
});
