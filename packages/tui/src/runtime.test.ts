import { afterEach, assert, it, vi } from "@effect/vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRuntimeInfo } from "./runtime.ts";

// Env-based runtimes (no marker file) would leak the host environment into
// the "no marker matches" case, so that test clears them.
const ENV_KEYS = [
  "MESON_DEVENV",
  "IN_NIX_SHELL",
  "GUIX_ENVIRONMENT",
  "CONDA_DEFAULT_ENV",
  "PIXI_ENVIRONMENT_NAME",
  "SPACK_ENV",
] as const;

const dirs: string[] = [];

/** The environment the runner started with; a stub must not outlive its test. */
const ENV_AT_MODULE_LOAD = new Map(ENV_KEYS.map((key) => [key, process.env[key]] as const));

/** The instant the cache test installs, so its marker moves by a known amount. */
const FIXED_CLOCK = Date.parse("2021-03-04T05:06:07.000Z");

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-tui-runtime-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("returns every matching runtime in table order", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "CMakeLists.txt"), "");
  const runtimes = await readRuntimeInfo(dir);
  assert.deepStrictEqual(
    runtimes.map((r) => r.name),
    ["cpp", "c", "cmake"],
  );
});

it("returns an empty list when no marker matches", async () => {
  const dir = tempDir();
  for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
  assert.deepStrictEqual(await readRuntimeInfo(dir), []);
});

it("the runtime keys are restored without a finally", () => {
  for (const key of ENV_KEYS) assert.strictEqual(process.env[key], ENV_AT_MODULE_LOAD.get(key));
});

it("matches env-based runtimes without a marker file", async () => {
  const dir = tempDir();
  const key = "CONDA_DEFAULT_ENV";
  vi.stubEnv(key, "pi-tui-test");
  const runtimes = await readRuntimeInfo(dir);
  assert.deepStrictEqual(
    runtimes.map((r) => r.name),
    ["conda"],
  );
});

it("reuses the cached entry until the marker fingerprint changes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_CLOCK);
  const dir = tempDir();
  const marker = join(dir, "settings.gradle.kts");
  writeFileSync(marker, "");
  const first = await readRuntimeInfo(dir);
  const second = await readRuntimeInfo(dir);
  // A cache hit returns the same object, not a rebuilt one.
  assert.strictEqual(first[0], second[0]);
  assert.strictEqual(first[0]?.name, "kotlin");

  // Touching the marker changes the fingerprint, so the next read rebuilds.
  const future = new Date(FIXED_CLOCK + 60_000);
  utimesSync(marker, future, future);
  const third = await readRuntimeInfo(dir);
  assert.strictEqual(Date.now(), FIXED_CLOCK);
  assert.notStrictEqual(third[0], first[0]);
  assert.strictEqual(third[0]?.name, "kotlin");
});
