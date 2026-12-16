/* oxlint-disable effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/unsafe-effect-type-assertion, effecttsgo/global-date -- a developer diagnostic: it owns its temp paths, writes real files, prints to the terminal and reads the log file it produced */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { Effect, Layer, Redacted } from "effect";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildGraphBuilder } from "../src/child/main.ts";
import { resolveRoots } from "../src/domain/policy.ts";
import { ChildGraphBuilderFromInvocationLayer } from "../src/layers.ts";
import { DEFAULTS } from "../src/runtime/config.ts";
import { ClockServiceLayer } from "../src/runtime/clock.ts";
import { fileLogSink, sessionLogPath, LogSinkServiceLayer } from "../src/runtime/log.ts";
import { ChildLinkTestLayer } from "../src/runtime/link.ts";
import type { SpawnInvocation } from "../src/runtime/spawner.ts";
import type { BootstrapFrame } from "../src/transport/contract.ts";
import { callingApi, guardedToolOf, resultText } from "../test-support/child-tools.ts";
import { fakeSessionEndpoint } from "../test-support/fake-session-endpoint.ts";

/**
 * The plan's tool-path checks, scripted against the child's own graph and a real
 * log file: a refused `read`, `write` and `edit`, the `@` prefix, a symlink into a
 * deny root, the shipped environment-file pair with the template it allows, an
 * allowed read, and a `bash` child the OS sandbox refuses a denied file under.
 * Every step asserts and the script exits non-zero on the first failure.
 */

const SECRET = "sk-policy-check-secret";
const root = mkdtempSync(join(tmpdir(), "pi-delegates-policy-"));
const sessionDir = join(root, "session");
const agentDir = join(root, "agent");
const storePath = join(sessionDir, "runs", "run-1.sqlite");
const secrets = join(sessionDir, "secrets");
mkdirSync(join(sessionDir, "runs"), { recursive: true });
mkdirSync(agentDir, { recursive: true });
mkdirSync(secrets, { recursive: true });
const pkg = join(sessionDir, "pkg");
mkdirSync(pkg, { recursive: true });
writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ key: SECRET }));
writeFileSync(join(sessionDir, "notes.md"), "an ordinary file");
writeFileSync(join(secrets, "key.pem"), SECRET);
// The `.env` pair the shipped list denies, and the template it carve-outs (D15, D34).
writeFileSync(join(pkg, ".env"), `TOKEN=${SECRET}`);
writeFileSync(join(pkg, ".env.local"), `TOKEN=${SECRET}`);
writeFileSync(join(pkg, ".env.example"), "TOKEN=");
// A workspace symlink into a deny root: the canonical target is what refuses it.
symlinkSync(secrets, join(sessionDir, "alias"));

const assert = (condition: boolean, message: string): void => {
  if (!condition) throw new Error(message);
};

/** The shipped environment-file pair and its template allow, read from the defaults so they cannot drift. */
const shippedEnvDeny = DEFAULTS.policy.paths.deny.filter((root) => root.includes(".env"));
const shippedEnvAllow = DEFAULTS.policy.paths.allow.filter((root) => root.includes(".env"));
const dotEnvRoot = shippedEnvDeny.find((root) => root.endsWith("/.env")) ?? "";
const dotEnvVariantRoot = shippedEnvDeny.find((root) => root.endsWith("/.env.*")) ?? "";

/** The roots as a config writes them: the supervisor resolves and canonicalises this pair (D31). */
const policy: BootstrapFrame["policy"] = await Effect.runPromise(
  resolveRoots(
    {
      env: "inherit",
      paths: {
        deny: [
          `${agentDir}/*.json`,
          secrets,
          "/**/*.pem",
          // The shipped any-depth pair, and the shipped template allow beside them.
          ...shippedEnvDeny,
        ],
        allow: [...shippedEnvAllow],
      },
    },
    { agentDir },
  ).pipe(Effect.provide(NodeFileSystem.layer)),
);

const invocation: SpawnInvocation = {
  entry: "/tmp/launcher.mjs",
  socketPath: join(root, "supervisor.sock"),
  token: "gen-1",
  runId: "run-1",
  sessionId: "s-1",
  cwd: sessionDir,
  agentDir,
  storePath,
  lockPath: `${storePath}.lock`,
};

const frame: BootstrapFrame = {
  plan: {
    request: { kind: "single", agent: "policy-check", task: "inspect" },
    definition: {
      name: "policy-check",
      role: "checker",
      prompt: { role: "check" },
      tools: ["read", "write", "edit", "bash"],
      extensions: ["coding-tools"],
      approval: { gates: [] },
    },
    toolkit: {
      definition: "policy-check",
      runId: "run-1",
      runTaskId: 1,
      childRunId: "run-1",
      approval: { gates: [] },
      skills: [],
    },
    maxTurns: 40,
    prompt: "inspect",
    policy,
  },
  // A catalogue provider: the child resolves the model object even though no turn runs.
  provider: {
    provider: getBuiltinProviders()[0] ?? "anthropic",
    model: String(
      getBuiltinModels(getBuiltinProviders()[0] ?? "anthropic")[0]?.id ?? "claude-sonnet-4-5",
    ),
    apiKey: Redacted.make("check-key"),
  },
  policy,
  skills: [],
  resumeFrom: 0,
  lastAppliedControl: 0,
};

const layers = ChildGraphBuilderFromInvocationLayer(invocation).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ChildLinkTestLayer(fakeSessionEndpoint({ frame, messages: [] })),
      ClockServiceLayer(() => 1_000),
      // The child's own sink, writing the file a person reads after a run (D5).
      LogSinkServiceLayer(fileLogSink(sessionLogPath(storePath))),
    ),
  ),
);

/** The graph layers, typed as complete: the script builds one child graph per call. */
const provided = layers as unknown as Layer.Layer<ChildGraphBuilder>;

interface Line {
  readonly code: string;
  readonly level: string;
  readonly rule?: string;
  readonly tool?: string;
  readonly reason?: string;
}

const logLines = (): readonly (Line & Record<string, unknown>)[] =>
  Effect.runSync(
    Effect.sync(() => {
      if (!existsSync(sessionLogPath(storePath))) return [];
      return readFileSync(sessionLogPath(storePath), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Line & Record<string, unknown>);
    }),
  );

const check = async (): Promise<void> => {
  const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const builder = yield* ChildGraphBuilder;
        const graph = yield* builder.build(frame, invocation);
        const tool = guardedToolOf(graph.runtime, name);
        return yield* Effect.promise(() =>
          tool.execute(args, callingApi(sessionDir), BACKGROUND_CONTEXT),
        );
      }).pipe(Effect.scoped, Effect.provide(provided)),
    );
    const text = resultText(result);
    assert(
      "isError" in result && result.isError === true,
      `${name} ${JSON.stringify(args)} was not refused: ${text}`,
    );
    assert(text.includes("The path policy refuses"), `${name} text: ${text}`);
    return text;
  };

  const toolResult = async (name: string, args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const builder = yield* ChildGraphBuilder;
        const graph = yield* builder.build(frame, invocation);
        const tool = guardedToolOf(graph.runtime, name);
        return yield* Effect.promise(() =>
          tool.execute(args, callingApi(sessionDir), BACKGROUND_CONTEXT),
        );
      }).pipe(Effect.scoped, Effect.provide(provided)),
    );

  const allowed = async (name: string, args: Record<string, unknown>): Promise<string> =>
    resultText(await toolResult(name, args));

  // 1. A delegated read of the agent directory's credential file is refused, and the
  // refusal names the canonical root the frame carries, not the lexical one (D31).
  const canonicalAgent = realpathSync(agentDir);
  const readText = await refused("read", { path: join(agentDir, "auth.json") });
  assert(readText.includes(`${canonicalAgent}/*.json`), `the refusal names no root: ${readText}`);
  assert(!readText.includes(SECRET), "the refusal carried the file");
  console.log("read=refused");

  // 2. The `@` form the tool strips is refused too (D30, D41).
  await refused("read", { path: `@${join(agentDir, "auth.json")}` });
  console.log("read-at-prefix=refused");

  // 3. A symlink into a deny root is refused where the kernel would open it (D38).
  await refused("read", { path: join(sessionDir, "alias", "key.pem") });
  console.log("read-symlink=refused");

  // 4. A write and an edit inside a denied root are refused, and nothing is written.
  await refused("write", { path: join(agentDir, "new.json"), content: "{}" });
  await refused("edit", { path: join(agentDir, "auth.json"), oldText: SECRET, newText: "x" });
  assert(!existsSync(join(agentDir, "new.json")), "a refused write created the file");
  assert(
    readFileSync(join(agentDir, "auth.json"), "utf8").includes(SECRET),
    "a refused edit changed the file",
  );
  console.log("write=refused edit=refused");

  // 5. An allowed path is unchanged: the same policy lets an ordinary file through.
  const allowedText = await allowed("read", { path: join(sessionDir, "notes.md") });
  assert(allowedText.includes("an ordinary file"), `the allowed read returned: ${allowedText}`);
  console.log("read-allowed=content");

  // 6. The any-depth `.env` pair is refused with the root it came from, and the shipped
  // template allow still opens `.env.example` beside them (D15, D34).
  assert(dotEnvRoot !== "" && dotEnvVariantRoot !== "", "the shipped list lost its pair");
  const envText = await refused("read", { path: join(pkg, ".env") });
  assert(envText.includes(dotEnvRoot), `the pair refusal names: ${envText}`);
  const variantText = await refused("read", { path: join(pkg, ".env.local") });
  assert(variantText.includes(dotEnvVariantRoot), `the variant refusal names: ${variantText}`);
  const templateText = await allowed("read", { path: join(pkg, ".env.example") });
  assert(templateText.includes("TOKEN="), `the template read returned: ${templateText}`);
  console.log("env=refused env-variant=refused env-template=content");

  // 7. Layer 3: the OS sandbox around bash refuses the same file; an ordinary
  // command still runs. On Windows the missing sandbox refuses without running.
  const bashDenied = await toolResult("bash", { command: `cat ${join(agentDir, "auth.json")}` });
  const bashText = resultText(bashDenied);
  assert(!bashText.includes(SECRET), `bash reached the file: ${bashText}`);
  if (process.platform === "win32") {
    assert(bashText.includes("sandbox is unavailable"), `bash did not fail closed: ${bashText}`);
  } else {
    const bashAllowed = await allowed("bash", { command: "echo bash-allowed" });
    assert(
      bashAllowed.includes("bash-allowed"),
      `bash did not run allowed command: ${bashAllowed}`,
    );
    console.log("bash-allowed=ok");
  }
  console.log("bash-cat=refused");

  // 8. One line per refusal, with the rule and the tool, and no line carrying the file.
  const entries = logLines();
  const refusals = entries.filter((entry) => entry.code === "policy.refused");
  // The refusals above, by tool: five reads (auth, `@`, symlink, the pair, its variant),
  // one write and one edit. A duplicated line cannot hide a missing one.
  const expected: readonly (readonly [string, number])[] = [
    ["read", 5],
    ["write", 1],
    ["edit", 1],
  ];
  for (const [tool, count] of expected) {
    const found = refusals.filter((entry) => entry.tool === tool).length;
    assert(found === count, `policy.refused lines for ${tool}: ${found}, expected ${count}`);
  }
  assert(
    refusals.length === expected.reduce((total, [, count]) => total + count, 0),
    `policy.refused lines: ${refusals.length}`,
  );
  for (const entry of refusals) {
    assert(entry.level === "warn", `a refusal was not a warning: ${entry.level}`);
    assert(entry.reason === "path", `a refusal reason: ${String(entry.reason)}`);
    assert(typeof entry.rule === "string" && entry.rule !== "", "a refusal named no rule");
  }
  assert(!JSON.stringify(entries).includes(SECRET), "a log line carried the file's contents");
  console.log(`policy.refused=${refusals.length} log=clean`);
  console.log("policy-check=ok");
};

try {
  await check();
} catch (error) {
  console.error("policy-check=failed:", error);
  process.exitCode = 1;
}
