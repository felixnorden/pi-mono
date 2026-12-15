/* oxlint-disable effecttsgo/async-function -- these example bodies await one `Effect.runPromise` crossing over the released `ToolRegistration` toolkit */
import type { AgentChange, Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  Array as EffectArray,
  Effect,
  Result,
  Schema,
  String as EffectString,
  Option,
} from "effect";
import { definitionPairArbitrary } from "../../test-support/arbitraries.ts";
import {
  createCatalogue,
  DefinitionWidened,
  presets,
  type AgentDefinition,
} from "./definitions.ts";
import { CODING_EXTENSION, GATE_GUARD_EXTENSION, SKILLS_EXTENSION } from "../domain/names.ts";
import {
  bindToolkit,
  expandToolNames,
  resolveStoredToolkit,
  ToolkitUnresolved,
} from "./toolkit.ts";
import { planLaunch, type HostDefaults } from "./orchestration/launch.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const fakeExtension = (name: string): Extension => ({ name, tools: [] });
const fakeTool = (name: string): ToolRegistration =>
  ({ name, parameters: {} }) as unknown as ToolRegistration;

const resolver = (
  extensions: readonly string[],
  tools: readonly string[],
): Parameters<typeof bindToolkit>[1] => ({
  availableExtensions: extensions,
  availableTools: tools,
  availableSkills: [],
  extension: (name) => (extensions.includes(name) ? fakeExtension(name) : undefined),
  tool: (name) => (tools.includes(name) ? fakeTool(name) : undefined),
  skill: () => undefined,
  mcpServers: [],
  codemodeTools: [],
  unconnected: undefined,
  matchTools: () => [],
});

const toolsOf = (change: AgentChange): readonly string[] =>
  EffectArray.isArray(change.tools)
    ? EffectArray.map(change.tools as readonly { readonly name: string }[], (tool) => tool.name)
    : [];

const scout = Option.getOrUndefined(
  EffectArray.findFirst(presets, (preset) => preset.name === "scout"),
)!;

it.effect("a definition's tools replace the inherited selection", () =>
  Effect.gen(function* () {
    const bound = yield* bindToolkit(
      scout,
      resolver([CODING_EXTENSION, GATE_GUARD_EXTENSION], ["read", "bash"]),
    );
    assert.deepStrictEqual(bound.names.tools, ["read"]);
    // The guard is bound with the tool it wraps, so the path policy is enforced (D1).
    assert.deepStrictEqual(bound.names.extensions, [CODING_EXTENSION, GATE_GUARD_EXTENSION]);
    assert.deepStrictEqual(toolsOf(bound.change), ["read"]);
  }),
);

it.effect("an unresolved name fails and lists the available names", () =>
  Effect.gen(function* () {
    const failure = yield* bindToolkit(scout, resolver([], ["bash"])).pipe(Effect.flip);
    assert.ok(Schema.is(ToolkitUnresolved)(failure));
    assert.ok(EffectString.includes(failure.message, CODING_EXTENSION), failure.message);
    assert.ok(EffectString.includes(failure.message, "bash"), failure.message);
  }),
);

it("an inline-only definition gets coding and its own tool subset", async () => {
  const catalogue = createCatalogue();
  const inline: AgentDefinition = {
    name: "nomad",
    role: "audit",
    prompt: { role: "audit" },
    tools: ["read"],
    extensions: ["not-installed"],
    approval: { gates: [{ name: "ship", tools: ["bash"] }] },
  };
  const plan = await Effect.runPromise(
    planLaunch(
      { kind: "single", agent: "nomad", task: "look", definition: inline },
      catalogue,
      host,
    ),
  );
  assert.deepStrictEqual(plan.definition.extensions, [CODING_EXTENSION]);
  assert.deepStrictEqual(plan.definition.approval.gates, []);
  assert.deepStrictEqual(plan.definition.tools, ["read"]);
  assert.deepStrictEqual(plan.definition.model, host.model);
  assert.strictEqual(plan.definition.thinkingLevel, "low");
});

it("an omitted model takes the host's current model and thinking level", async () => {
  const planned = await Effect.runPromise(
    planLaunch({ kind: "single", agent: "scout", task: "look" }, createCatalogue(), host),
  );
  assert.deepStrictEqual(planned.definition.model, host.model);
  assert.strictEqual(planned.definition.thinkingLevel, host.thinkingLevel);

  const named = await Effect.runPromise(
    planLaunch(
      {
        kind: "single",
        agent: "scout",
        task: "look",
        definition: {
          name: "scout",
          role: "audit",
          prompt: { role: "audit" },
          model: { provider: "other", modelId: "other-1" },
          thinkingLevel: "high",
          tools: ["read"],
        },
      },
      createCatalogue(),
      host,
    ),
  );
  assert.deepStrictEqual(named.definition.model, { provider: "other", modelId: "other-1" });
  assert.strictEqual(named.definition.thinkingLevel, "high");
});

it("an unknown definition name fails and lists the presets", async () => {
  const failure = await planLaunch(
    { kind: "single", agent: "nope", task: "look" },
    createCatalogue(),
    host,
  ).pipe(Effect.flip, Effect.runPromise);
  for (const part of ["nope", "scout", "builder", "reviewer"]) {
    assert.ok(EffectString.includes(failure.message, part), failure.message);
  }
});

it.prop(
  "an inline definition never widens the toolkit or the rules",
  { pair: definitionPairArbitrary },
  ({ pair }) => {
    const catalogue = createCatalogue([pair.registered]);
    const widening = EffectArray.filter(
      pair.inline.tools,
      (name) => !pair.registered.tools.includes(name),
    );
    const outcome = planLaunch(
      { kind: "single", agent: pair.registered.name, task: "look", definition: pair.inline },
      catalogue,
      host,
    ).pipe(Effect.result, Effect.runSync);
    if (widening.length > 0) {
      assert.ok(Result.isFailure(outcome), "an inline definition with extra tools must be refused");
      assert.ok(Schema.is(DefinitionWidened)(outcome.failure));
      return;
    }
    assert.ok(Result.isSuccess(outcome));
    const plan = outcome.success.definition;
    assert.deepStrictEqual(plan.extensions, pair.registered.extensions);
    assert.deepStrictEqual(plan.approval, pair.registered.approval);
    assert.deepStrictEqual(plan.tools, pair.inline.tools);
    assert.deepStrictEqual(plan.prompt, pair.registered.prompt);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("an inline definition that adds a registered tool is refused", async () => {
  const failure = await planLaunch(
    {
      kind: "single",
      agent: "scout",
      task: "look",
      definition: {
        name: "scout",
        role: "audit",
        prompt: { role: "audit" },
        tools: ["read", "bash"],
      },
    },
    createCatalogue(),
    host,
  ).pipe(Effect.flip, Effect.runPromise);
  assert.ok(Schema.is(DefinitionWidened)(failure));
  assert.ok(EffectString.includes(failure.message, "bash"), failure.message);
});

it.effect("a definition that selects skills and declares them names the extension once", () =>
  Effect.gen(function* () {
    const definition: AgentDefinition = {
      ...scout,
      extensions: [CODING_EXTENSION, SKILLS_EXTENSION],
      skills: ["alpha"],
    };
    const bound = yield* bindToolkit(definition, {
      ...resolver([CODING_EXTENSION, SKILLS_EXTENSION, GATE_GUARD_EXTENSION], ["read"]),
      availableSkills: ["alpha"],
      skill: (name) => (name === "alpha" ? ({} as never) : undefined),
    });
    assert.deepStrictEqual(bound.names.extensions, [
      CODING_EXTENSION,
      SKILLS_EXTENSION,
      GATE_GUARD_EXTENSION,
    ]);
    assert.deepStrictEqual(bound.names.skills, ["alpha"]);
  }),
);

it("a stored name that no longer resolves is reported as missing", () => {
  const missing = resolveStoredToolkit(
    {
      extensions: ["coding-tools", "gone-extension"],
      tools: ["read", "gone-tool"],
    } as unknown as Parameters<typeof resolveStoredToolkit>[0],
    resolver(["coding-tools"], ["read"]),
  ).missing;
  assert.deepStrictEqual(missing, ["gone-extension", "gone-tool"]);
});

it("the tool names expand as a Result when a pattern matches no tool", () => {
  const result = expandToolNames(["mcp__missing__*"], resolver([], [])) as {
    readonly _tag?: string;
    readonly failure?: ToolkitUnresolved;
  };
  assert.strictEqual(result._tag, "Failure");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(result.failure?.message.includes("mcp__missing__*"), result.failure?.message);
});
