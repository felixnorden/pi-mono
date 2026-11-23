import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "vitest";
import { DEFAULT_INSPECT_SHORTCUT } from "../presentation/shortcut.ts";
import {
  INSPECT_SHORTCUT_ENV,
  INSPECT_SHORTCUT_FILE,
  isValidInspectShortcut,
  resolveInspectShortcut,
} from "./shortcut.ts";

const agentDir = (): Promise<string> => mkdtemp(join(tmpdir(), "delegates-shortcut-"));

let previousEnv: string | undefined;

beforeEach(() => {
  previousEnv = process.env[INSPECT_SHORTCUT_ENV];
  delete process.env[INSPECT_SHORTCUT_ENV];
});

afterEach(() => {
  if (previousEnv === undefined) delete process.env[INSPECT_SHORTCUT_ENV];
  else process.env[INSPECT_SHORTCUT_ENV] = previousEnv;
});

it("accepts the documented key shapes", () => {
  for (const key of ["ctrl+space", "ctrl+alt+i", "ctrl+shift+i", "f2", "escape"]) {
    assert.strictEqual(isValidInspectShortcut(key), true, key);
  }
  for (const key of ["", "ctrl+", "ctrl+nope", "ctrl+ctrl+i", "f13"]) {
    assert.strictEqual(isValidInspectShortcut(key), false, key);
  }
});

it("defaults to ctrl+space", async () => {
  assert.strictEqual(resolveInspectShortcut(undefined, await agentDir()), DEFAULT_INSPECT_SHORTCUT);
});

it("reads inspectorShortcut from delegates.json", async () => {
  const dir = await agentDir();
  await writeFile(
    join(dir, INSPECT_SHORTCUT_FILE),
    JSON.stringify({ inspectorShortcut: "ctrl+alt+i" }),
  );
  assert.strictEqual(resolveInspectShortcut(undefined, dir), "ctrl+alt+i");
});

it("an explicit option beats the environment and the file", async () => {
  const dir = await agentDir();
  await writeFile(
    join(dir, INSPECT_SHORTCUT_FILE),
    JSON.stringify({ inspectorShortcut: "ctrl+alt+i" }),
  );
  const previous = process.env[INSPECT_SHORTCUT_ENV];
  try {
    process.env[INSPECT_SHORTCUT_ENV] = "f2";
    assert.strictEqual(resolveInspectShortcut("ctrl+shift+i", dir), "ctrl+shift+i");
  } finally {
    if (previous === undefined) delete process.env[INSPECT_SHORTCUT_ENV];
    else process.env[INSPECT_SHORTCUT_ENV] = previous;
  }
});

it("the environment beats the file", async () => {
  const dir = await agentDir();
  await writeFile(
    join(dir, INSPECT_SHORTCUT_FILE),
    JSON.stringify({ inspectorShortcut: "ctrl+alt+i" }),
  );
  const previous = process.env[INSPECT_SHORTCUT_ENV];
  try {
    process.env[INSPECT_SHORTCUT_ENV] = "f2";
    assert.strictEqual(resolveInspectShortcut(undefined, dir), "f2");
  } finally {
    if (previous === undefined) delete process.env[INSPECT_SHORTCUT_ENV];
    else process.env[INSPECT_SHORTCUT_ENV] = previous;
  }
});

it("an invalid file value falls back to the default", async () => {
  const dir = await agentDir();
  await writeFile(
    join(dir, INSPECT_SHORTCUT_FILE),
    JSON.stringify({ inspectorShortcut: "ctrl+nope" }),
  );
  assert.strictEqual(resolveInspectShortcut(undefined, dir), DEFAULT_INSPECT_SHORTCUT);
});
