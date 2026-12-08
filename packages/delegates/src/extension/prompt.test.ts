import { assert, it } from "@effect/vitest";
import { Array as EffectArray, String as EffectString } from "effect";
import { makeTempDir } from "../../test-support/platform.ts";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import type { AgentDefinition } from "../domain/definitions.ts";
import { defineAgent, presets } from "../domain/definitions.ts";
import { presetListArbitrary } from "../../test-support/arbitraries.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { createDelegatesExtension } from "./entry.ts";
import { DELEGATES_SECTION, renderDelegatesSection, SECTION_BUDGET_CHARS } from "./prompt.ts";

/** Surfaces register at the first session start, so every test starts one. */
const started = async (definitions?: readonly AgentDefinition[]) => {
  const sessionDir = await makeTempDir("delegates-prompt-");
  const stub = makeStubPi({
    settings: { packages: [] },
    sessionId: "s-1",
    sessionDir,
    modelRegistry: new HostModelAdapter(stubHostSource()),
    mode: "rpc",
  });
  createDelegatesExtension(definitions === undefined ? {} : { definitions })(stub.api);
  await stub.fire("session_start", { type: "session_start", reason: "startup" });
  return stub;
};

const beforeAgentStart = (selectedTools: string[]) => ({
  type: "before_agent_start" as const,
  messageType: "user" as const,
  prompt: "go",
  systemPrompt: "base",
  systemPromptOptions: { selectedTools, sections: {} },
});

const sectionAfter = async (stub: ReturnType<typeof makeStubPi>, selectedTools: string[]) => {
  const event = beforeAgentStart(selectedTools);
  await stub.fire("before_agent_start", event);
  return event.systemPromptOptions.sections as Record<string, string | undefined>;
};

it("the section lists presets with role and tools", async () => {
  const stub = await started();
  const sections = await sectionAfter(stub, ["read", "delegate_launch"]);
  const section = sections[DELEGATES_SECTION];
  assert.ok(section !== undefined);
  for (const preset of presets) {
    assert.ok(EffectString.includes(section, preset.name), preset.name);
    assert.ok(EffectString.includes(section, preset.role), preset.role);
  }
  assert.ok(EffectString.includes(section, "read, bash, write, edit"), section);
  assert.ok(section.length < 500, String(section.length));
  assert.ok(!EffectString.includes(section, '"type"'), "no tool schema text");
});

it("the section is absent when the launch tool is inactive", async () => {
  const stub = await started();
  const sections = await sectionAfter(stub, ["read"]);
  assert.strictEqual(sections[DELEGATES_SECTION], undefined);
});

it("overflow degrades to names only", () => {
  const many: AgentDefinition[] = Array.from({ length: 60 }, (_, index) => ({
    name: `a${index}`,
    role: "a very long role description that cannot fit in the budget at all",
    prompt: { role: "role" },
    tools: ["read", "bash", "write", "edit"],
    extensions: [],
    approval: { gates: [] },
  }));
  const section = renderDelegatesSection(many, SECTION_BUDGET_CHARS);
  for (const definition of many)
    assert.ok(EffectString.includes(section, definition.name), definition.name);
  assert.ok(!EffectString.includes(section, "a very long role"), section);
  assert.ok(section.length < 500, String(section.length));
});

it.prop(
  "the section never exceeds its budget",
  { definitions: presetListArbitrary },
  ({ definitions }) => {
    const section = renderDelegatesSection(definitions, SECTION_BUDGET_CHARS);
    assert.ok(section.length <= SECTION_BUDGET_CHARS, String(section.length));
    for (const definition of definitions)
      assert.ok(EffectString.includes(section, definition.name), section);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("the command lists the full registry", async () => {
  const auditor = defineAgent({
    name: "auditor",
    role: "Security audit",
    prompt: { role: "You audit the change." },
    tools: ["read"],
    extensions: [],
    approval: { gates: [] },
  });
  const stub = await started([auditor]);
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);
  const text = EffectArray.join(
    EffectArray.map(stub.notices, (notice) => notice.message),
    "\n",
  );
  assert.ok(EffectString.includes(text, "auditor"), text);
  assert.ok(EffectString.includes(text, "scout"), text);

  const sections = await sectionAfter(stub, ["delegate_launch"]);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(sections[DELEGATES_SECTION]?.includes("scout"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(!(sections[DELEGATES_SECTION]?.includes("auditor") ?? false));
});
