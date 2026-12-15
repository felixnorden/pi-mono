/* oxlint-disable effecttsgo/async-function -- drives the Promise-shaped session entry, as the harness does */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Effect, Option, String as EffectString } from "effect";
import { throws } from "../../test-support/assertions.ts";
import { join, makeTempDir, realPath, writeText } from "../../test-support/platform.ts";
import { openTestSession, runIn } from "../../test-support/seams.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../domain/definitions.ts";
import { RunDoc } from "../domain/run-records.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { HostModelAdapter } from "./models.ts";
import type { LogSink } from "./log.ts";
import type { ResolvedPolicy } from "../transport/contract.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import { WORKFLOW_SECTION_KEY, refusingSandbox } from "../domain/orchestration/workflow-section.ts";
import {
  CODING_EXTENSION,
  CODEMODE_EXTENSION,
  GATE_GUARD_EXTENSION,
  RUN_TASK_EXTENSION,
  RUNS_EXTENSION,
  SKILLS_EXTENSION,
  QUESTIONS_EXTENSION,
} from "../domain/names.ts";
import { createDelegatesRegistry, installRunTasks } from "./extensions.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const skills: SkillsCatalogue["Service"] = {
  all: () => [],
  find: () => undefined,
  resolve: () => [],
  render: () => "",
  diagnostics: Effect.succeed([]),
  reload: Effect.succeed([]),
};

/** One installation over the refusing sandbox, so no worker starts. */
const install = () => {
  let tasks: ReturnType<typeof installRunTasks> | undefined;
  const installed = createDelegatesRegistry({ skills, sandbox: refusingSandbox() }, (registry) => {
    tasks = installRunTasks(registry, { skills });
  });
  if (tasks === undefined) throw new Error("the run task install did not run");
  return { ...installed, tasks };
};

it("the registry installs the eight extensions in contract order", () => {
  const installed = EffectArray.map(
    install().registry.snapshot().installed(),
    (extension) => extension.name,
  );

  assert.deepStrictEqual(installed, [
    CODING_EXTENSION,
    SKILLS_EXTENSION,
    "tool-search",
    GATE_GUARD_EXTENSION,
    CODEMODE_EXTENSION,
    RUNS_EXTENSION,
    RUN_TASK_EXTENSION,
    QUESTIONS_EXTENSION,
  ]);
});

it("code mode is installed before the run tools that script it", () => {
  const installed = EffectArray.map(
    install().registry.snapshot().installed(),
    (extension) => extension.name,
  );

  assert.ok(installed.indexOf(CODEMODE_EXTENSION) < installed.indexOf(RUNS_EXTENSION));
});

it("the registry registers the run task itself", () => {
  const { registry, tasks } = install();
  const registered = registry.snapshot().tasks();

  assert.ok(registered.includes(tasks.run));
});

it("the registry carries the skills and workflow sections", () => {
  const keys = EffectArray.map(
    install().registry.snapshot().sections(),
    (entry) => entry.section.key,
  );

  assert.ok(keys.includes(SKILLS_EXTENSION));
  assert.ok(keys.includes(WORKFLOW_SECTION_KEY));
});

it("the installation's sandbox names a failed start", () => {
  throws(
    () => install().sandbox.start("1", {} as never),
    /workflow sandbox: this runtime runs no script/,
  );
});

interface ReadOutcome {
  readonly status: string;
  readonly toolText: string;
  readonly codes: readonly string[];
}

/**
 * One in-process run whose model reads one denied-looking file. The registry is
 * the session's, so the policy it enforces is the session's `policy` value.
 */
const readUnderPolicy = async (mode: "denied" | "unrestricted"): Promise<ReadOutcome> => {
  const sessionDir = await makeTempDir("delegates-extensions-policy-");
  const secretPath = join(sessionDir, "auth.json");
  await writeText(secretPath, '{"key":"sk-live-registry-secret"}');
  // A canonical root, as the supervisor hands the registry (D11, D31).
  const canonical = await realPath(secretPath);
  const policy: ResolvedPolicy | undefined =
    mode === "denied" ? { env: "inherit", paths: { deny: [canonical], allow: [] } } : undefined;
  // The definition carries a wider allow list beside the frame's policy (D39).
  const definitionAllow = mode === "denied" ? [canonical] : [];
  const codes: string[] = [];
  const log: LogSink = {
    write: (_level, code) => {
      codes.push(code);
    },
  };
  const catalogued = defineAgent({
    name: "nomad",
    role: "auditor",
    prompt: { role: "audit" },
    tools: ["read"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [] },
    policy: { paths: { deny: [], allow: definitionAllow } },
  });
  const runtime = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(
      stubHostSource({ text: "read", toolCall: { name: "read", arguments: { path: secretPath } } }),
    ),
    log,
    ...(policy === undefined ? {} : { policy }),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "nomad", task: "read the file" },
        {
          runtime,
          catalogue: createCatalogue([catalogued]),
          host,
          waitMs: 10_000,
        },
      ),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const toolResult = Option.getOrUndefined(
      EffectArray.findFirst(context.messages, (message) => message.role === "toolResult"),
    );
    const toolText = EffectArray.join(
      EffectArray.map(toolResult?.content ?? [], (part) => (part.type === "text" ? part.text : "")),
      "",
    );
    return { status: result.view.status, toolText, codes };
  } finally {
    await runtime.close();
  }
};

it("the registry takes the session's policy, not the definition's copy", async () => {
  // The registry reads the policy value the claim resolved, never the
  // definition's own copy (D18, D39).
  const outcome = await readUnderPolicy("denied");
  assert.strictEqual(outcome.status, "answered");
  assert.ok(EffectString.includes(outcome.toolText, "path policy"), outcome.toolText);
  assert.ok(!EffectString.includes(outcome.toolText, "sk-live-registry-secret"));
  assert.strictEqual(
    EffectArray.filter(outcome.codes, (code) => code === "policy.refused").length,
    1,
  );
});

it("the host session's tools are never refused", async () => {
  const outcome = await readUnderPolicy("unrestricted");
  assert.strictEqual(outcome.status, "answered");
  // The same read that a child's policy refuses is an ordinary read here (D18).
  assert.ok(EffectString.includes(outcome.toolText, "sk-live-registry-secret"), outcome.toolText);
  assert.strictEqual(
    EffectArray.filter(outcome.codes, (code) => code === "policy.refused").length,
    0,
  );
});
