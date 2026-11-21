import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { DEFAULTS, readDelegatesConfig } from "./config.ts";

it("delegates.json overrides the caps and default turn limit", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "delegates-config-"));
  await writeFile(
    join(agentDir, "delegates.json"),
    JSON.stringify({
      caps: { laneCap: 2, sessionCeiling: 3 },
      defaults: { maxTurns: 7, launchWaitMs: 1000 },
    }),
  );
  assert.deepStrictEqual(readDelegatesConfig(agentDir), {
    laneCap: 2,
    sessionCeiling: 3,
    maxTurns: 7,
    launchWaitMs: 1000,
    diagnostics: [],
  });
});

it("an absent file yields the defaults", () => {
  assert.deepStrictEqual(readDelegatesConfig("/does/not/exist"), {
    ...DEFAULTS,
    diagnostics: [],
  });
});

it("a malformed file yields the defaults plus one diagnostic naming the path", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "delegates-config-"));
  const path = join(agentDir, "delegates.json");
  await writeFile(path, "{ not json");
  const config = readDelegatesConfig(agentDir);
  assert.strictEqual(config.laneCap, DEFAULTS.laneCap);
  assert.strictEqual(config.sessionCeiling, DEFAULTS.sessionCeiling);
  assert.strictEqual(config.maxTurns, DEFAULTS.maxTurns);
  assert.strictEqual(config.launchWaitMs, DEFAULTS.launchWaitMs);
  assert.strictEqual(config.diagnostics.length, 1);
  assert.strictEqual(config.diagnostics[0]?.code, "config.invalid_json");
  assert.ok(config.diagnostics[0]?.detail.includes(path), String(config.diagnostics[0]?.detail));
});
