import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { conversationEnv } from "./execution-env.ts";

it("a conversation reads the file its cwd names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "delegates-env-"));
  await writeFile(join(dir, "note.txt"), "hello\n", "utf8");
  const env = conversationEnv("/elsewhere")({ cwd: dir });
  const text = getOrThrow(await env.readTextFile(join(dir, "note.txt"), BACKGROUND_CONTEXT));
  assert.strictEqual(text, "hello\n");
});

it("a conversation without a cwd falls back to the session cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "delegates-env-"));
  await writeFile(join(dir, "note.txt"), "fallback\n", "utf8");
  const env = conversationEnv(dir)({});
  const text = getOrThrow(await env.readTextFile(join(dir, "note.txt"), BACKGROUND_CONTEXT));
  assert.strictEqual(text, "fallback\n");
});

it("a conversation runs a shell command in its cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "delegates-env-"));
  const env = conversationEnv("/elsewhere")({ cwd: dir });
  assert.strictEqual(env.cwd, dir);
  const chunks: string[] = [];
  const result = getOrThrow(
    await env.exec("echo hello", { onOutput: (text) => chunks.push(text) }, BACKGROUND_CONTEXT),
  );
  assert.strictEqual(result.exitCode, 0);
  assert.match(chunks.join(""), /hello/);
});
