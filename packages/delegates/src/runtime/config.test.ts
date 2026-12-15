/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Option, Result, String as EffectString } from "effect";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { defineAgent } from "../domain/definitions.ts";
import { decodeLaunchRequest } from "../domain/orchestration/launch.ts";
import { parseRoot, PATH_ROOT } from "../domain/policy.ts";
import { CODING_EXTENSION } from "../domain/names.ts";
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
    policy: DEFAULTS.policy,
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

it("the policy's defaults are the shipped deny list and env inherit", () => {
  const config = readDelegatesConfig("/does/not/exist");
  assert.strictEqual(config.policy.env, "inherit");
  assert.deepStrictEqual(config.policy.paths.deny, DEFAULTS.policy.paths.deny);
  for (const root of [
    "~/.ssh/**",
    "~/.aws/**",
    "~/.kube/**",
    "~/.gnupg/**",
    "~/.netrc",
    "~/.git-credentials",
    "~/.npmrc",
    "~/.pypirc",
    "~/.docker/config.json",
    "~/.config/gh/**",
    "~/.cargo/credentials.toml",
    "~/.pgpass",
    "~/.config/gcloud/**",
    "~/.azure/**",
    "/**/.env",
    "/**/.env.*",
    "/**/.envrc",
    "/**/*.env",
    "/**/*.pem",
    "/**/*.key",
    "<agentDir>/*.json",
    "<agentDir>/**/*.json",
    "<agentDir>/sessions/**",
  ]) {
    assert.ok(config.policy.paths.deny.includes(root), `the shipped list holds ${root}`);
  }
  assert.strictEqual(config.policy.paths.deny.length, 23);
});

it("the shipped allow list is the three template names", () => {
  assert.deepStrictEqual(DEFAULTS.policy.paths.allow, [
    "/**/.env.example",
    "/**/.env.sample",
    "/**/.env.template",
  ]);
});

it("every documented env value parses and an unknown one is a named diagnostic", () => {
  for (const mode of ["inherit", "allowlist"] as const) {
    const read = readDelegatesConfig("/agent", () => jsonText({ policy: { env: mode } }));
    assert.strictEqual(read.policy.env, mode, `${mode} is read back`);
    assert.strictEqual(read.diagnostics.length, 0, `${mode} raises no diagnostic`);
  }

  const malformed = readDelegatesConfig("/agent", () => jsonText({ policy: { env: "deny-all" } }));
  assert.strictEqual(malformed.policy.env, DEFAULTS.policy.env);
  const invalid = EffectArray.filter(
    malformed.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  const detail = invalid[0]?.detail ?? "";
  assert.ok(EffectString.includes(detail, "policy.env"), "the diagnostic names the knob");
  assert.ok(EffectString.includes(detail, '"inherit", "allowlist"'), "it lists every value");
});

it("a malformed path entry fails with its own index named", () => {
  // `[unclosed` is refused for its missing `/`; `/repo/[ab` has the `/` and must
  // still be refused, or `Glob` reads the bracket as a literal and the root denies
  // nothing (D10). A closed class and a brace list are refused too.
  for (const root of ["[unclosed", "/repo/[ab", "/repo/a]b", "/repo/{a,b}"]) {
    const config = readDelegatesConfig("/agent", () =>
      jsonText({ policy: { paths: { deny: [root] } } }),
    );
    const invalid = EffectArray.filter(
      config.diagnostics,
      (diagnostic) => diagnostic.code === "config.invalid_value",
    );
    assert.strictEqual(invalid.length, 1, `${root} is refused`);
    assert.ok(
      EffectString.includes(invalid[0]?.detail ?? "", "policy.paths.deny[0]"),
      `${root} names its index`,
    );
    // The shipped list is untouched: a bad entry never narrows it.
    assert.deepStrictEqual(config.policy.paths.deny, DEFAULTS.policy.paths.deny);
  }
});

it("an unresolvable token in a root names its own index", () => {
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ policy: { paths: { allow: ["<$HOME>/.ssh/**"] } } }),
  );
  const invalid = EffectArray.filter(
    config.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  const detail = invalid[0]?.detail ?? "";
  assert.ok(EffectString.includes(detail, "policy.paths.allow[0]"), detail);
  assert.ok(EffectString.includes(detail, "<$HOME>"), detail);
  assert.deepStrictEqual(config.policy.paths.allow, DEFAULTS.policy.paths.allow);
});

it("a root refuses a second token and Windows traversal or trailing separators", () => {
  for (const root of ["<agentDir>/x/<HOME>", "C:\\repo\\..\\secret", "C:\\foo\\"]) {
    const config = readDelegatesConfig("/agent", () =>
      jsonText({ policy: { paths: { deny: [root] } } }),
    );
    const invalid = EffectArray.filter(
      config.diagnostics,
      (diagnostic) => diagnostic.code === "config.invalid_value",
    );
    assert.strictEqual(invalid.length, 1, `${root} is refused`);
    assert.ok(
      EffectString.includes(invalid[0]?.detail ?? "", "policy.paths.deny[0]"),
      `${root} names its index`,
    );
    assert.deepStrictEqual(config.policy.paths.deny, DEFAULTS.policy.paths.deny);
  }
});

it("config denies extend the defaults and config allows are kept", () => {
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ policy: { paths: { deny: ["/tmp/x"], allow: ["~/.aws/README"] } } }),
  );
  assert.deepStrictEqual(config.policy.paths.deny, [...DEFAULTS.policy.paths.deny, "/tmp/x"]);
  assert.deepStrictEqual(config.policy.paths.allow, [
    ...DEFAULTS.policy.paths.allow,
    "~/.aws/README",
  ]);
  assert.strictEqual(config.diagnostics.length, 0);
});

it("a root that is not absolute is refused by name, with the working form shown", () => {
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ policy: { paths: { deny: ["**/.env"] } } }),
  );
  const invalid = EffectArray.filter(
    config.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  const detail = invalid[0]?.detail ?? "";
  assert.ok(EffectString.includes(detail, "policy.paths.deny[0]"), detail);
  assert.ok(EffectString.includes(detail, "/**/.env"), detail);
});

it("a drive-relative root is shown its drive form, never a / prefix", () => {
  // `C:rel/x` is relative to the drive's own directory. A `/C:rel/x` root would
  // parse and then match nothing, because every win32 path matches as `/c:/…` (D36).
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ policy: { paths: { deny: ["C:rel/x"] } } }),
  );
  const invalid = EffectArray.filter(
    config.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 1);
  const detail = invalid[0]?.detail ?? "";
  assert.ok(EffectString.includes(detail, "policy.paths.deny[0]"), detail);
  assert.ok(EffectString.includes(detail, `"C:/rel/x"`), detail);
  assert.ok(!EffectString.includes(detail, `"/C:rel/x"`), detail);
});

it("a definition's policy parses through the same roots, and an inline one is refused by name", () => {
  const registered = defineAgent({
    name: "auditor",
    role: "reviewer",
    prompt: { role: "review" },
    tools: ["read"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [] },
    policy: { paths: { deny: [], allow: ["~/.aws/README"] } },
  });
  const allow = registered.policy?.paths.allow ?? [];
  assert.strictEqual(allow.length, 1);
  assert.ok(Result.isSuccess(parseRoot(allow[0] ?? "")), "the definition's root parses");

  // An inline definition owns no policy: the excess key is refused by name, so it
  // never disappears in silence on the way to the claim (D39).
  const inline = decodeLaunchRequest({
    kind: "single",
    agent: "nomad",
    task: "look",
    definition: {
      name: "nomad",
      role: "auditor",
      prompt: { role: "audit" },
      tools: ["read"],
      policy: { paths: { deny: [], allow: ["~/.aws/README"] } },
    },
  });
  assert.ok(Result.isFailure(inline));
  assert.ok(EffectString.includes(inline.failure.message, "policy"), inline.failure.message);
});

it("a root whose token or ~ does not end at a separator is refused", () => {
  // Both forms would expand into a path the writer did not name (`~home` becomes
  // `<home>home`, `<agentDir>x` becomes `<agentDir>x` with no slash), and a deny
  // root that names nothing denies nothing in silence (D35).
  for (const [entry, index] of [
    ["~home/.ssh/**", "policy.paths.deny[0]"],
    ["<agentDir>x/*.json", "policy.paths.deny[1]"],
  ] as const) {
    const config = readDelegatesConfig("/agent", () =>
      jsonText({
        policy: { paths: { deny: ["~home/.ssh/**", "<agentDir>x/*.json"] } },
      }),
    );
    const detail = Option.match(
      EffectArray.findFirst(config.diagnostics, (diagnostic) =>
        EffectString.includes(diagnostic.detail, entry),
      ),
      { onNone: () => "", onSome: (diagnostic) => diagnostic.detail },
    );
    assert.ok(EffectString.includes(detail, index), `no ${index} diagnostic: ${detail}`);
    // A `/` rewrite is offered only where it names a path someone could mean:
    // `/~home/.ssh/**` parses and then denies nothing (D35).
    assert.ok(
      !EffectString.includes(detail, `"/${entry}"`),
      `a dead "/" form for ${entry}: ${detail}`,
    );
    if (EffectString.startsWith(entry, "~")) {
      assert.ok(EffectString.includes(detail, `"~/${EffectString.slice(entry, 1)}"`), detail);
    } else {
      assert.ok(EffectString.includes(detail, `${PATH_ROOT}/`), detail);
    }
  }
});

it("a malformed policy or paths group refuses with a policy diagnostic", () => {
  for (const [label, config] of [
    ["array policy", { policy: [] }],
    ["string policy", { policy: "~/.ssh/**" }],
    ["array paths", { policy: { paths: [] } }],
    ["string paths", { policy: { paths: "~/.ssh/**" } }],
  ] as const) {
    const read = readDelegatesConfig("/agent", () => jsonText(config));
    const invalid = EffectArray.filter(
      read.diagnostics,
      (diagnostic) => diagnostic.code === "config.invalid_value",
    );
    assert.strictEqual(invalid.length, 1, label);
    assert.strictEqual(invalid[0]?.scope, "policy", label);
    assert.deepStrictEqual(read.policy, DEFAULTS.policy);
  }
});

it("a path list that is not an array keeps the shipped list and names itself", () => {
  const config = readDelegatesConfig("/agent", () =>
    jsonText({ policy: { paths: { deny: "x", allow: [42] } } }),
  );
  const invalid = EffectArray.filter(
    config.diagnostics,
    (entry) => entry.code === "config.invalid_value",
  );
  assert.strictEqual(invalid.length, 2);
  assert.ok(
    EffectString.includes(invalid[0]?.detail ?? "", "policy.paths.deny"),
    invalid[0]?.detail,
  );
  assert.ok(
    EffectString.includes(invalid[1]?.detail ?? "", "policy.paths.allow[0]"),
    invalid[1]?.detail,
  );
  // Neither entry can narrow or widen: the shipped lists stay whole (D13, D14).
  assert.deepStrictEqual(config.policy.paths.deny, DEFAULTS.policy.paths.deny);
  assert.deepStrictEqual(config.policy.paths.allow, DEFAULTS.policy.paths.allow);
});
