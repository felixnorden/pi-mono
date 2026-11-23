import { Schema } from "effect";
import { CODING_EXTENSION } from "../domain/names.ts";
import { ApprovalRule } from "./toolkit.ts";

export type { ApprovalRule } from "./toolkit.ts";

/** An inline definition on the wire: it owns no extensions and no approval rules. */
export const InlineDefinition = Schema.Struct({
  name: Schema.String,
  role: Schema.String,
  /** Rendered into `pi.agent.instructions`, shared part first. */
  prompt: Schema.Struct({ shared: Schema.optional(Schema.String), role: Schema.String }),
  /** Omitted: the host session's current model at launch. */
  model: Schema.optional(Schema.Struct({ provider: Schema.String, modelId: Schema.String })),
  /** Omitted: the host session's current thinking level at launch. */
  thinkingLevel: Schema.optional(
    Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  ),
  tools: Schema.Array(Schema.String),
  cwd: Schema.optional(Schema.String),
});
export type InlineDefinition = Schema.Schema.Type<typeof InlineDefinition>;

export const AgentDefinition = Schema.Struct({
  ...InlineDefinition.fields,
  /** A registered definition's selection. */
  extensions: Schema.Array(Schema.String),
  /** A registered definition's rules. */
  approval: Schema.Struct({ gates: Schema.Array(ApprovalRule) }),
  /**
   * Optional on the wire; the binder reads `skills ?? []`. A definition that
   * declares skills needs the `read` tool: the prompt section tells the model
   * to load a body with it.
   */
  skills: Schema.optional(Schema.Array(Schema.String)),
  /** Set to `runs` to let a workflow launch run a script in this definition's conversation. */
  codemode: Schema.optional(Schema.Literal("runs")),
});
export type AgentDefinition = Schema.Schema.Type<typeof AgentDefinition>;

export class DefinitionNotFound extends Schema.TaggedError<DefinitionNotFound>()(
  "DefinitionNotFound",
  { message: Schema.String },
) {}

export class DefinitionWidened extends Schema.TaggedError<DefinitionWidened>()(
  "DefinitionWidened",
  { message: Schema.String },
) {}

export class DefinitionFieldNotAllowed extends Schema.TaggedError<DefinitionFieldNotAllowed>()(
  "DefinitionFieldNotAllowed",
  { field: Schema.String, message: Schema.String },
) {}

const OWNER_ONLY_FIELDS = ["extensions", "approval", "skills", "codemode"] as const;

/** Pre-decode guard: only a registered definition owns these fields. */
export const assertInlineDefinition = (input: unknown): void => {
  if (typeof input !== "object" || input === null) return;
  for (const field of OWNER_ONLY_FIELDS) {
    if (field in input) {
      throw new DefinitionFieldNotAllowed({
        field,
        message: `An inline definition cannot set "${field}"; only a registered definition owns it.`,
      });
    }
  }
};

/** Decode an inline definition, refusing the owner-only fields before they are stripped. */
export const decodeInlineDefinition = (input: unknown): InlineDefinition => {
  assertInlineDefinition(input);
  return Schema.decodeUnknownSync(InlineDefinition)(input);
};

const preset = (
  name: string,
  role: string,
  tools: readonly string[],
  prompt: string,
): AgentDefinition => ({
  name,
  role,
  prompt: { role: prompt },
  tools,
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
});

/** The built-in presets. Gates are opt-in: a preset carries no rules. */
export const presets: readonly AgentDefinition[] = [
  preset(
    "scout",
    "Read-only explorer",
    ["read"],
    "You explore the repository and report what you find. You cannot change files.",
  ),
  preset(
    "builder",
    "Implementation agent",
    ["read", "bash", "write", "edit"],
    "You implement the assigned change and verify it with the repository's checks.",
  ),
  preset(
    "reviewer",
    "Review agent",
    ["read"],
    "You review the diff and report your findings. You cannot change files.",
  ),
];

export const defineAgent = (definition: AgentDefinition): AgentDefinition => definition;

export interface DefinitionCatalogue {
  readonly all: readonly AgentDefinition[];
  readonly presets: readonly AgentDefinition[];
  find(name: string): AgentDefinition | undefined;
}

/** Presets plus the definitions the extension was created with; a registered name overrides a preset. */
export const createCatalogue = (
  definitions: readonly AgentDefinition[] = [],
): DefinitionCatalogue => {
  const registered = new Map(definitions.map((definition) => [definition.name, definition]));
  const promptPresets = presets.map((entry) => registered.get(entry.name) ?? entry);
  const all = [...promptPresets];
  for (const [name, definition] of registered) {
    if (!presets.some((entry) => entry.name === name)) all.push(definition);
  }
  return {
    all,
    presets: promptPresets,
    find: (name) => registered.get(name) ?? presets.find((entry) => entry.name === name),
  };
};

export const availableDefinitionNames = (catalogue: DefinitionCatalogue): string =>
  catalogue.all.map((definition) => definition.name).join(", ");
