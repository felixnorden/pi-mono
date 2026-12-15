import { Array as EffectArray, Result, Schema, Option } from "effect";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { CODING_EXTENSION } from "../domain/names.ts";
import { ApprovalRule } from "./toolkit.ts";

export type { ApprovalRule } from "./toolkit.ts";

/**
 * A one-off definition sent with a single launch. It narrows a registered
 * agent, or defines an unknown name with the coding toolkit. It owns no
 * extensions, approval rules, or policy fields.
 */
export const InlineDefinition = Schema.Struct({
  /** The registered or preset name to narrow, or a new one-off name. */
  name: Schema.String,
  /** Short label shown in status and in the prompt section. */
  role: Schema.String,
  /** Rendered into `pi.agent.instructions`, shared part first. */
  prompt: Schema.Struct({ shared: Schema.optional(Schema.String), role: Schema.String }),
  /** Omitted: the registered agent's model, then the host session's model at launch. */
  model: Schema.optional(Schema.Struct({ provider: Schema.String, modelId: Schema.String })),
  /** Omitted: the registered agent's level, then the host session's level at launch. */
  thinkingLevel: Schema.optional(Schema.Literals(MODEL_THINKING_LEVELS)),
  /**
   * Tool names the child may call. Each must resolve at launch. When the name
   * is registered, this list must be a subset of the registered tools.
   */
  tools: Schema.Array(Schema.String),
  /** Omitted: the host session's working directory at launch. */
  cwd: Schema.optional(Schema.String),
});
export type InlineDefinition = typeof InlineDefinition.Type;

/**
 * The policy roots a registered definition adds. `deny` extends the config's
 * list and `allow` must sit inside the parent's, so a definition can never
 * widen a run it inherits (D23, D39).
 */
export const DefinitionPolicy = Schema.Struct({
  paths: Schema.Struct({ deny: Schema.Array(Schema.String), allow: Schema.Array(Schema.String) }),
});
export type DefinitionPolicy = typeof DefinitionPolicy.Type;

/**
 * A definition registered by an extension and passed to
 * `createDelegatesExtension({ definitions })`. It adds the owner-only fields to
 * the inline shape. A registered name overrides the preset of the same name.
 */
export const AgentDefinition = Schema.Struct({
  ...InlineDefinition.fields,
  /**
   * Installed durable extension names. `coding-tools` is the built-in coding
   * extension. `gate-guard` is added when a coding tool it wraps is selected, or
   * when `approval.gates` is non-empty.
   */
  extensions: Schema.Array(Schema.String),
  /** Rules committed with the run's toolkit at launch. Empty: no gate. */
  approval: Schema.Struct({ gates: Schema.Array(ApprovalRule) }),
  /**
   * Optional on the wire; the binder reads `skills ?? []`. A definition that
   * declares skills needs the `read` tool: the prompt section tells the model
   * to load a body with it.
   */
  skills: Schema.Array(Schema.String).pipe(Schema.optional),
  /** Set to `runs` to let a workflow launch run a script in this definition's conversation. */
  codemode: Schema.optional(Schema.Literal("runs")),
  /** The turn budget for every run of this agent; a request or child value wins. */
  maxTurns: Schema.optional(Schema.Finite),
  /**
   * The roots this definition adds to the supervisor's policy. Omitted: none.
   * An inline definition owns no policy field, exactly as it owns no rule (D39).
   */
  policy: Schema.optional(DefinitionPolicy),
});
export type AgentDefinition = typeof AgentDefinition.Type;

export class DefinitionNotFound extends Schema.TaggedError<
  DefinitionNotFound,
  { readonly brand: unique symbol }
>()("DefinitionNotFound", { message: Schema.String }) {}

export class DefinitionWidened extends Schema.TaggedError<
  DefinitionWidened,
  { readonly brand: unique symbol }
>()("DefinitionWidened", { message: Schema.String }) {}

export class DefinitionFieldNotAllowed extends Schema.TaggedError<
  DefinitionFieldNotAllowed,
  { readonly brand: unique symbol }
>()("DefinitionFieldNotAllowed", { field: Schema.String, message: Schema.String }) {}

const OWNER_ONLY_FIELDS = [
  "extensions",
  "approval",
  "skills",
  "codemode",
  "maxTurns",
  "policy",
] as const;

/** Pre-decode guard: only a registered definition owns these fields. */
export const assertInlineDefinition = (input: unknown): void => {
  if (typeof input !== "object" || input === null) return;
  for (const field of OWNER_ONLY_FIELDS) {
    if (field in input) {
      throw DefinitionFieldNotAllowed.make({
        field,
        message: `An inline definition cannot set "${field}"; only a registered definition owns it.`,
      });
    }
  }
};

/** Decode an inline definition, refusing the owner-only fields before they are stripped. */
export const decodeInlineDefinition = (input: unknown): InlineDefinition => {
  assertInlineDefinition(input);
  return Result.getOrThrow(Schema.decodeUnknownResult(InlineDefinition)(input));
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
  policy: { paths: { deny: [], allow: [] } },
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

/**
 * Types a definition without validating it. The launch resolves every tool and
 * extension name; a missing name fails with `Unresolved toolkit names`.
 */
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
  const registered = new Map(
    EffectArray.map(definitions, (definition) => [definition.name, definition]),
  );
  const promptPresets = EffectArray.map(presets, (entry) => registered.get(entry.name) ?? entry);
  const all = [...promptPresets];
  for (const [name, definition] of registered) {
    if (!EffectArray.some(presets, (entry) => entry.name === name)) all.push(definition);
  }
  return {
    all,
    presets: promptPresets,
    find: (name) =>
      registered.get(name) ??
      Option.getOrUndefined(EffectArray.findFirst(presets, (entry) => entry.name === name)),
  };
};

export const availableDefinitionNames = (catalogue: DefinitionCatalogue): string =>
  EffectArray.join(
    EffectArray.map(catalogue.all, (definition) => definition.name),
    ", ",
  );
