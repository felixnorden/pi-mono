import { assert, it } from "@effect/vitest";
import { createCatalogue, presets, type AgentDefinition } from "./definitions.ts";
import { CODING_EXTENSION } from "./names.ts";
import { Array as EffectArray } from "effect";

const registered = (name: string): AgentDefinition => ({
  name,
  role: `${name} role`,
  prompt: { role: `${name} prompt` },
  tools: ["read"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
});

const namesOf = (definitions: readonly AgentDefinition[]): readonly string[] =>
  EffectArray.map(definitions, (definition) => definition.name);

it("an empty catalogue is the presets and finds each by name", () => {
  const catalogue = createCatalogue();
  assert.deepStrictEqual(catalogue.all, presets);
  assert.deepStrictEqual(catalogue.presets, presets);
  assert.strictEqual(catalogue.find("scout"), presets[0]);
  assert.strictEqual(catalogue.find("nobody"), undefined);
});

it("a registered preset name overrides the preset in both lists", () => {
  const override = registered("builder");
  const catalogue = createCatalogue([override]);
  assert.deepStrictEqual(namesOf(catalogue.presets), ["scout", "builder", "reviewer"]);
  assert.strictEqual(catalogue.presets[1], override);
  assert.strictEqual(catalogue.all[1], override);
  assert.strictEqual(catalogue.find("builder"), override);
  assert.strictEqual(catalogue.all.length, presets.length);
});

it("a name that is not a preset is appended to all and left out of presets", () => {
  const custom = registered("deployer");
  const catalogue = createCatalogue([custom]);
  assert.deepStrictEqual(namesOf(catalogue.all), [...namesOf(presets), "deployer"]);
  assert.deepStrictEqual(catalogue.presets, presets);
  assert.strictEqual(catalogue.find("deployer"), custom);
});
