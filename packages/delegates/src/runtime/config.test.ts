/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { DEFAULTS, readDelegatesConfig } from "./config.ts";

it("delegates.json overrides the caps and default turn limit", async () => {
  const agentDir = await makeTempDir("delegates-config-");
  await writeText(
    join(agentDir, "delegates.json"),
    jsonText({
      caps: { laneCap: 2, sessionCeiling: 3 },
      defaults: { maxTurns: 7, launchWaitMs: 1000 },
    }),
  );
  assert.deepStrictEqual(readDelegatesConfig(agentDir), {
    laneCap: 2,
    sessionCeiling: 3,
    maxTurns: 7,
    maxTurnsCeiling: 400,
    launchWaitMs: 1000,
    process: DEFAULTS.process,
    retention: DEFAULTS.retention,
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
  const agentDir = await makeTempDir("delegates-config-");
  const path = join(agentDir, "delegates.json");
  await writeText(path, "{ not json");
  const config = readDelegatesConfig(agentDir);
  assert.strictEqual(config.laneCap, DEFAULTS.laneCap);
  assert.strictEqual(config.sessionCeiling, DEFAULTS.sessionCeiling);
  assert.strictEqual(config.maxTurns, DEFAULTS.maxTurns);
  assert.strictEqual(config.launchWaitMs, DEFAULTS.launchWaitMs);
  assert.strictEqual(config.diagnostics.length, 1);
  assert.strictEqual(config.diagnostics[0]?.code, "config.invalid_json");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(config.diagnostics[0]?.detail.includes(path), String(config.diagnostics[0]?.detail));
});

it("the default budget is 120 and the ceiling 400", () => {
  const config = readDelegatesConfig("/does/not/exist");
  assert.strictEqual(config.maxTurns, 120);
  assert.strictEqual(config.maxTurnsCeiling, 400);
  assert.deepStrictEqual(config.diagnostics, []);
});

it("an unusable caps value falls back with one diagnostic", () => {
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ caps: { maxTurns: 0 }, defaults: { maxTurns: "many" } }),
  );
  assert.strictEqual(config.maxTurnsCeiling, DEFAULTS.maxTurnsCeiling);
  assert.strictEqual(config.maxTurns, DEFAULTS.maxTurns);
  const invalid = EffectArray.filter(
    config.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 2);
  const details = EffectArray.join(
    EffectArray.map(invalid, (entry) => entry.detail),
    "\n",
  );
  assert.ok(EffectString.includes(details, "caps.maxTurns"), details);
  assert.ok(EffectString.includes(details, "defaults.maxTurns"), details);
});

it("the heartbeat interval comes from config when config names a value", () => {
  const named = readDelegatesConfig("/agent", () => jsonText({ process: { heartbeatMs: 1_000 } }));
  assert.strictEqual(named.process.heartbeatMs, 1_000);

  const malformed = readDelegatesConfig("/agent", () =>
    jsonText({ process: { heartbeatMs: "fast" } }),
  );
  assert.strictEqual(malformed.process.heartbeatMs, DEFAULTS.process.heartbeatMs);
  const invalid = EffectArray.filter(
    malformed.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  assert.ok(EffectString.includes(invalid[0]?.detail ?? "", "process.heartbeatMs"));
});

it("the idle window comes from config when config names a value", () => {
  const named = readDelegatesConfig("/agent", () => jsonText({ process: { idleMs: 30_000 } }));
  assert.strictEqual(named.process.idleMs, 30_000);

  const malformed = readDelegatesConfig("/agent", () => jsonText({ process: { idleMs: 0 } }));
  assert.strictEqual(malformed.process.idleMs, DEFAULTS.process.idleMs);
  const invalid = EffectArray.filter(
    malformed.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  assert.ok(EffectString.includes(invalid[0]?.detail ?? "", "process.idleMs"));
});

it("the child runtime names the host's executable unless config says otherwise", () => {
  const absent = readDelegatesConfig("/agent", () => undefined);
  assert.strictEqual(absent.process.childRuntime, "inherit");
  assert.strictEqual(absent.diagnostics.length, 0);

  for (const named of ["inherit", "node", "bun"] as const) {
    const read = readDelegatesConfig("/agent", () =>
      jsonText({ process: { childRuntime: named } }),
    );
    assert.strictEqual(read.process.childRuntime, named, `${named} is read back`);
    assert.strictEqual(read.diagnostics.length, 0, `${named} raises no diagnostic`);
  }

  const malformed = readDelegatesConfig("/agent", () =>
    jsonText({ process: { childRuntime: "deno" } }),
  );
  assert.strictEqual(malformed.process.childRuntime, DEFAULTS.process.childRuntime);
  const invalid = EffectArray.filter(
    malformed.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  const detail = invalid[0]?.detail ?? "";
  assert.ok(EffectString.includes(detail, "process.childRuntime"), "the diagnostic names the knob");
  assert.ok(EffectString.includes(detail, '"inherit", "node", "bun"'), "it lists every value");
});

it("the retention window comes from config when config names a value", () => {
  const named = readDelegatesConfig("/agent", () => jsonText({ retention: { windowMs: 60_000 } }));
  assert.strictEqual(named.retention.windowMs, 60_000);

  const malformed = readDelegatesConfig("/agent", () =>
    jsonText({ retention: { windowMs: "a week" } }),
  );
  assert.strictEqual(malformed.retention.windowMs, DEFAULTS.retention.windowMs);
  const invalid = EffectArray.filter(
    malformed.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  assert.ok(EffectString.includes(invalid[0]?.detail ?? "", "retention.windowMs"));
});
