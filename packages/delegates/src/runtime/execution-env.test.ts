/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { conversationEnv } from "./execution-env.ts";
import { Array as EffectArray } from "effect";

it("a conversation reads the file its cwd names", async () => {
  const dir = await makeTempDir("delegates-env-");
  await writeText(join(dir, "note.txt"), "hello\n");
  const env = conversationEnv("/elsewhere")({ cwd: dir });
  const text = getOrThrow(await env.readTextFile(join(dir, "note.txt"), BACKGROUND_CONTEXT));
  assert.strictEqual(text, "hello\n");
});

it("a conversation without a cwd falls back to the session cwd", async () => {
  const dir = await makeTempDir("delegates-env-");
  await writeText(join(dir, "note.txt"), "fallback\n");
  const env = conversationEnv(dir)({});
  const text = getOrThrow(await env.readTextFile(join(dir, "note.txt"), BACKGROUND_CONTEXT));
  assert.strictEqual(text, "fallback\n");
});

it("a conversation runs a shell command in its cwd", async () => {
  const dir = await makeTempDir("delegates-env-");
  const env = conversationEnv("/elsewhere")({ cwd: dir });
  assert.strictEqual(env.cwd, dir);
  const chunks: string[] = [];
  const result = getOrThrow(
    await env.exec("echo hello", { onOutput: (text) => chunks.push(text) }, BACKGROUND_CONTEXT),
  );
  assert.strictEqual(result.exitCode, 0);
  assert.match(EffectArray.join(chunks, ""), /hello/);
});
