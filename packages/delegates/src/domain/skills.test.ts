/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, MemoryStorage, type JsonObject } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Schema, String as EffectString, Option } from "effect";
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { join, makeDir, makeTempDir, removePath, writeText } from "../../test-support/platform.ts";
import { rejects, throws } from "../../test-support/assertions.ts";
import { stubHostSource, type StubModelSource } from "../../test-support/stub-model-source.ts";
import {
  createCatalogue,
  decodeInlineDefinition,
  defineAgent,
  DefinitionFieldNotAllowed,
  type AgentDefinition,
} from "./definitions.ts";
import { CODING_EXTENSION, SKILLS_EXTENSION } from "./names.ts";
import { RunDoc, RunIndexDoc } from "./run-records.ts";
import { resolverFor } from "./run-records.ts";
import { SkillsCatalogue } from "./skills.ts";
import { bindToolkit, ToolkitDoc, ToolkitUnresolved, type ToolkitResolver } from "./toolkit.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { createDelegatesRegistry } from "../runtime/extensions.ts";
import { storePathFor, type SessionIdentity, type SessionRuntime } from "../runtime/session.ts";
import { openReadOnlyRuntime } from "../layers.ts";
import { DurableHarness } from "../runtime/harness.ts";

import { launch, type HostDefaults } from "./orchestration/launch.ts";
import { viewRun } from "./view.ts";
import { openTestSession, runIn } from "../../test-support/seams.ts";

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-skills-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const openRuntime = (identity: SessionIdentity, skillPaths: readonly string[] = []) =>
  openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    skills: { cwd: identity.cwd, agentDir: identity.agentDir, skillPaths },
  });

const openWithSource = (
  identity: SessionIdentity,
  skillPaths: readonly string[],
  source: StubModelSource,
) =>
  openTestSession({
    identity,
    models: new HostModelAdapter(source),
    storage: new MemoryStorage(),
    skills: { cwd: identity.cwd, agentDir: identity.agentDir, skillPaths },
  });

const openPersistent = (identity: SessionIdentity, skillPaths: readonly string[]) =>
  openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
    skills: { cwd: identity.cwd, agentDir: identity.agentDir, skillPaths },
  });

/** An admission host for a registry a test only reads sections from. */
const quiet = {
  inspect: () => Promise.resolve({ tasks: [] }) as never,
  caps: () => ({ laneCap: 0, sessionCeiling: 0 }),
  pollMs: 1000,
};

/** A prompt input whose committed document read returns the given declared skills. */
const promptInput = (skills: readonly string[]) =>
  ({
    conversationId: 1,
    agent: { tools: [] },
    env: undefined,
    shown: {},
    read: {
      snapshot: () =>
        Promise.resolve({
          definition: "tester",
          runId: "",
          childRunId: "",
          approval: { gates: [] },
          skills,
        }),
      snapshotAsOf: () => Promise.resolve(undefined),
    },
  }) as never;

const host: HostDefaults = { model: { provider: "stub", modelId: "stub-1" }, thinkingLevel: "low" };

const skillFile = (name: string, options: { readonly hidden?: boolean } = {}): string =>
  EffectArray.join(
    [
      "---",
      `name: ${name}`,
      `description: The ${name} skill`,
      ...((options.hidden ?? false) ? ["disable-model-invocation: true"] : []),
      "---",
      "",
      `${EffectString.toUpperCase(name)}_BODY_MARKER`,
      "",
    ],
    "\n",
  );

/** A temp root holding `<name>/SKILL.md` for each entry. */
const skillRoot = async (
  entries: readonly (string | { readonly name: string; readonly hidden: boolean })[] = [],
): Promise<string> => {
  const root = await makeTempDir("delegates-skill-root-");
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    const hidden = typeof entry === "string" ? false : entry.hidden;
    await makeDir(join(root, name));
    await writeText(join(root, name, "SKILL.md"), skillFile(name, { hidden }));
  }
  return root;
};

const tester = (skills: readonly string[]): AgentDefinition =>
  defineAgent({
    name: "tester",
    role: "Test agent",
    prompt: { role: "You test skills." },
    tools: ["read"],
    extensions: [CODING_EXTENSION],
    approval: { gates: [] },
    ...(skills.length === 0 ? {} : { skills: [...skills] }),
  });

const launchDeps = (runtime: SessionRuntime, definition: AgentDefinition) => ({
  runtime,
  catalogue: createCatalogue([definition]),
  host,
  waitMs: 5_000,
});

/** The version 1 record a store written before this change holds. */
const LegacyToolkit = defineDoc<{
  definition: string;
  runId: string;
  childRunId: string;
  approval: JsonObject;
}>({
  kind: "delegates.toolkit",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ definition: "", runId: "", childRunId: "", approval: { gates: [] } }),
  checkpointWhen: () => true,
});

it("a version 1 toolkit document opens with no declared skills", async () => {
  const runtime = await openRuntime(await identityFor("s-1"));
  try {
    const childId = await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const doc = await tx.doc(LegacyToolkit, conversation.id);
        doc.definition = "legacy";
        doc.runId = "run:legacy";
        doc.childRunId = "run:legacy";
        return conversation.id;
      }, context),
    );

    const read = await runtime.run((context) =>
      runtime.harness.snapshot(ToolkitDoc, childId, context),
    );
    assert.deepStrictEqual(read?.skills, []);
    assert.strictEqual(read?.definition, "legacy");
  } finally {
    await runtime.close();
  }
});

it("a version 2 document keeps the declared names", async () => {
  const runtime = await openRuntime(await identityFor("s-1"));
  try {
    const childId = await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const doc = await tx.doc(ToolkitDoc, conversation.id);
        doc.definition = "tester";
        doc.runId = "run:tester";
        doc.childRunId = "run:tester";
        doc.skills = ["alpha", "beta"];
        return conversation.id;
      }, context),
    );

    const read = await runtime.run((context) =>
      runtime.harness.snapshot(ToolkitDoc, childId, context),
    );
    assert.deepStrictEqual(read?.skills, ["alpha", "beta"]);
  } finally {
    await runtime.close();
  }
});

it("an inline definition cannot declare skills", () => {
  throws(
    () =>
      decodeInlineDefinition({
        name: "nomad",
        role: "audit",
        prompt: { role: "audit" },
        tools: ["read"],
        skills: ["alpha"],
      }),
    (error: unknown) => Schema.is(DefinitionFieldNotAllowed)(error) && error.field === "skills",
  );
});

it("an unknown skill name fails before any run is claimed", async () => {
  const root = await skillRoot(["alpha"]);
  const runtime = await openRuntime(await identityFor("s-1"), [root]);
  try {
    const definition = tester(["gamma"]);
    await rejects(
      runIn(
        runtime,
        launch({ kind: "single", agent: "tester", task: "look" }, launchDeps(runtime, definition)),
      ),
      (error: unknown) =>
        Schema.is(ToolkitUnresolved)(error) &&
        EffectString.includes(error.message, "gamma") &&
        EffectString.includes(error.message, "alpha"),
    );
    const index = await runtime.snapshot(RunIndexDoc);
    assert.deepStrictEqual(index?.runIds ?? [], []);
  } finally {
    await runtime.close();
  }
});

it("a declared skill binds and is carried by name", async () => {
  const root = await skillRoot(["alpha", "beta"]);
  const runtime = await openRuntime(await identityFor("s-1"), [root]);
  try {
    const definition = tester(["alpha"]);
    const bound = await Effect.runPromise(
      bindToolkit(
        definition,
        resolverFor({ registry: runtime.registry.snapshot(), skills: runtime.skills }),
      ),
    );
    assert.deepStrictEqual(bound.names.skills, ["alpha"]);
    assert.deepStrictEqual(bound.names.extensions, [CODING_EXTENSION, SKILLS_EXTENSION]);
  } finally {
    await runtime.close();
  }
});

it("an empty catalogue names no available skills", async () => {
  const skills = SkillsCatalogue.make();
  const resolver: ToolkitResolver = {
    availableExtensions: [],
    availableTools: [],
    availableSkills: EffectArray.map(skills.all(), (skill) => skill.name),
    extension: () => undefined,
    tool: () => undefined,
    skill: skills.find,
    mcpServers: [],
    codemodeTools: [],
    unconnected: undefined,
    matchTools: () => [],
  };
  const failure = await bindToolkit(
    defineAgent({
      name: "tester",
      role: "Test agent",
      prompt: { role: "You test." },
      tools: [],
      extensions: [],
      approval: { gates: [] },
      skills: ["alpha"],
    }),
    resolver,
  ).pipe(Effect.flip, Effect.runPromise);
  assert.ok(Schema.is(ToolkitUnresolved)(failure));
  assert.ok(EffectString.endsWith(failure.message, "Available skills: (none)."), failure.message);
});

it("a child prompt lists only its declared skills", async () => {
  const root = await skillRoot(["alpha", "beta"]);
  const source = stubHostSource({ text: "ok" });
  const runtime = await openWithSource(await identityFor("s-1"), [root], source);
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(runtime, tester(["alpha"])),
      ),
    );
    assert.strictEqual(result.view.status, "answered");
    const prompt = source.requests[0]?.systemPrompt ?? "";
    assert.ok(EffectString.includes(prompt, "alpha"), prompt);
    assert.ok(EffectString.includes(prompt, "read tool"), prompt);
    assert.ok(!EffectString.includes(prompt, "beta"), prompt);
    assert.ok(!EffectString.includes(prompt, "BETA_BODY_MARKER"), prompt);
  } finally {
    await runtime.close();
  }
});

it("a skill marked disable-model-invocation is omitted from the prompt", async () => {
  const root = await skillRoot(["alpha", { name: "gamma", hidden: true }]);
  const source = stubHostSource({ text: "ok" });
  const runtime = await openWithSource(await identityFor("s-1"), [root], source);
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(runtime, tester(["alpha", "gamma"])),
      ),
    );
    assert.strictEqual(result.view.status, "answered");
    const prompt = source.requests[0]?.systemPrompt ?? "";
    assert.ok(EffectString.includes(prompt, "alpha"), prompt);
    assert.ok(!EffectString.includes(prompt, "gamma"), prompt);
  } finally {
    await runtime.close();
  }
});

it("the toolkit document records the names and no bodies", async () => {
  const root = await skillRoot(["alpha"]);
  const runtime = await openRuntime(await identityFor("s-1"), [root]);
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(runtime, tester(["alpha"])),
      ),
    );
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const childId = doc!.childConversationId!;
    const toolkit = await runtime.run((context) =>
      runtime.harness.snapshot(ToolkitDoc, childId as never, context),
    );
    assert.deepStrictEqual(toolkit?.skills, ["alpha"]);
    assert.ok(!EffectString.includes(jsonText(toolkit), "ALPHA_BODY_MARKER"));
  } finally {
    await runtime.close();
  }
});

it("the skills section renders nothing without declared skills", async () => {
  const registry = createDelegatesRegistry({
    admission: quiet,
    skills: SkillsCatalogue.make(),
  }).registry;
  const found = Option.getOrUndefined(
    EffectArray.findFirst(
      registry.snapshot().sections(),
      (entry) => entry.section.key === "skills",
    ),
  );
  assert.ok(found !== undefined);
  const rendered = await found.section.render(promptInput([]), BACKGROUND_CONTEXT);
  assert.strictEqual(rendered, undefined);
});

it("the skills reload hands back its diagnostics when one root cannot be read", async () => {
  const root = await skillRoot(["alpha"]);
  const missing = join(root, "missing-root");
  const skills = SkillsCatalogue.make({ cwd: root, agentDir: root, skillPaths: [root, missing] });
  const diagnostics = await Effect.runPromise(skills.reload);
  assert.strictEqual(diagnostics.length, 1);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(diagnostics[0]?.detail.includes(missing), jsonText(diagnostics));
});

it("reload sees a skill added since the session opened", async () => {
  const root = await skillRoot(["alpha"]);
  const runtime = await openRuntime(await identityFor("s-1"), [root]);
  try {
    assert.deepStrictEqual(
      EffectArray.map(runtime.skills.all(), (skill) => skill.name),
      ["alpha"],
    );
    await makeDir(join(root, "delta"));
    await writeText(join(root, "delta", "SKILL.md"), skillFile("delta"));

    await Effect.runPromise(runtime.skills.reload);

    assert.deepStrictEqual(
      EffectArray.map(runtime.skills.all(), (skill) => skill.name),
      ["alpha", "delta"],
    );
    assert.ok(EffectArray.every(runtime.skills.all(), (skill) => !("body" in skill)));
  } finally {
    await runtime.close();
  }
});

it("a reopened session sees the new skill and keeps declared names", async () => {
  const root = await skillRoot(["alpha"]);
  const identity = await identityFor("s-1");
  const first = await openPersistent(identity, [root]);
  let runId = "";
  let childId = 0;
  try {
    const result = await runIn(
      first,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(first, tester(["alpha"])),
      ),
    );
    runId = result.view.runId;
    const doc = await first.snapshot(RunDoc, runId);
    childId = doc!.childConversationId!;
    assert.ok(childId > 0);
  } finally {
    await first.close();
  }

  await makeDir(join(root, "delta"));
  await writeText(join(root, "delta", "SKILL.md"), skillFile("delta"));

  const second = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
    skills: { cwd: identity.cwd, agentDir: identity.agentDir, skillPaths: [root] },
  });
  try {
    const toolkit = await second.run((context) =>
      second.harness.snapshot(ToolkitDoc, childId as never, context),
    );
    assert.deepStrictEqual(toolkit?.skills, ["alpha"]);
    assert.ok(EffectArray.some(second.skills.all(), (skill) => skill.name === "delta"));
  } finally {
    await second.close();
  }
});

it("a viewer resolves the skills section from its own registry", async () => {
  const root = await skillRoot(["alpha"]);
  const identity = await identityFor("s-1");
  const first = await openPersistent(identity, [root]);
  let childId = 0;
  try {
    const result = await runIn(
      first,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(first, tester(["alpha"])),
      ),
    );
    const doc = await first.snapshot(RunDoc, result.view.runId);
    childId = doc!.childConversationId!;
    assert.ok(childId > 0);
  } finally {
    await first.close();
  }

  const viewer = await openReadOnlyRuntime({
    storePath: storePathFor(identity),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const conversation = await viewer.run(
      Effect.flatMap(DurableHarness, (harness) => harness.conversation(childId as never)),
    );
    assert.ok(conversation !== undefined);
    const agent = await conversation.agent(BACKGROUND_CONTEXT);
    assert.ok(
      EffectArray.some(agent.extensions, (extension) => extension.name === SKILLS_EXTENSION),
    );
    const skills = Option.getOrUndefined(
      EffectArray.findFirst(agent.sections, (entry) => entry.key === "skills"),
    );
    assert.ok(skills !== undefined);
    // The viewer scanned no roots: the section exists but resolves nothing.
    assert.strictEqual(await skills.render(promptInput(["alpha"]), BACKGROUND_CONTEXT), undefined);
  } finally {
    await viewer.close();
  }
});

it("a skill deleted after open joins the view's missing list", async () => {
  const root = await skillRoot(["alpha"]);
  const runtime = await openRuntime(await identityFor("s-1"), [root]);
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "tester", task: "look" },
        launchDeps(runtime, tester(["alpha"])),
      ),
    );
    await removePath(join(root, "alpha", "SKILL.md"));
    await Effect.runPromise(runtime.skills.reload);

    const view = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.deepStrictEqual(view.missing, ["alpha"]);
    assert.strictEqual(view.status, result.view.status);
  } finally {
    await runtime.close();
  }
});
