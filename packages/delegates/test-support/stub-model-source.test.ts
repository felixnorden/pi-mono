/* oxlint-disable effecttsgo/async-function -- drives the `Models` facade's promise members through the stubbed host source */
import type { Context, Message } from "@earendil-works/pi-ai";
import { Array as EffectArray, String as EffectString } from "effect";
import { assert, it } from "@effect/vitest";
import { stubHostSource, stubModel } from "./stub-model-source.ts";

const contextOf = (system: string, user: string): Context =>
  ({
    messages: [
      { role: "system", content: system, timestamp: 0 },
      {
        role: "user",
        content: [{ type: "text", text: user }],
        timestamp: 0,
      },
    ],
  }) as unknown as Context;

const answerOf = async (
  source: ReturnType<typeof stubHostSource>,
  context: Context,
): Promise<string> => {
  const message = await source.stream(stubModel, context).result();
  return EffectArray.join(
    EffectArray.map(message.content, (part) =>
      part.type === "text" ? part.text : part.type === "toolCall" ? part.name : "",
    ),
    "",
  );
};

it("each conversation gets its own scripted step", async () => {
  const source = stubHostSource({
    respond: ({ systemPrompt, messages }) => {
      if (EffectString.includes(systemPrompt, "alpha")) return { text: "A" };
      const user = EffectArray.filter(
        messages,
        (message: Message) => message.role === "user",
      ).length;
      return { text: EffectString.includes(systemPrompt, "beta") ? `b${user}` : "other" };
    },
  });
  const alpha = contextOf("alpha", "one");
  const beta = contextOf("beta", "one");

  assert.strictEqual(await answerOf(source, alpha), "A");
  assert.strictEqual(await answerOf(source, beta), "b1");
  assert.strictEqual(await answerOf(source, alpha), "A");
  assert.strictEqual(await answerOf(source, beta), "b1");
});

it("toolCall, toolCallAt and texts keep their behavior", async () => {
  const calls = stubHostSource({
    toolCall: { name: "read", arguments: { path: "a" } },
  });
  assert.strictEqual(await answerOf(calls, contextOf("one", "one")), "read");
  assert.strictEqual(await answerOf(calls, contextOf("one", "two")), "hello");

  const at = stubHostSource({
    toolCallAt: [2],
    toolCall: { name: "read", arguments: { path: "a" } },
    texts: ["first", "second"],
  });
  assert.strictEqual(await answerOf(at, contextOf("one", "one")), "first");
  assert.strictEqual(await answerOf(at, contextOf("one", "two")), "read");
});
