import {
  configure,
  defineDoc,
  type AgentChange,
  type AgentState,
  type ConversationId,
  type ConversationRecord,
  type Extension,
  type JsonObject,
  type TaskId,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import type { Skill } from "@earendil-works/pi-coding-agent";
import {
  CODEMODE_EXTENSION,
  GATE_GUARD_EXTENSION,
  RUNS_EXTENSION,
  RUN_TOOL_NAMES,
  SKILLS_EXTENSION,
  TOOL_SEARCH_EXTENSION,
} from "./names.ts";
import type { AgentDefinition } from "./definitions.ts";

/**
 * One gate rule. A gate parks the matching tool call before it runs, until a
 * `delegate_control` approve or deny decides it.
 *
 * Rules belong to a registered definition. Presets carry none, and an inline
 * definition cannot set one.
 */
export const ApprovalRule = Schema.Struct({
  /**
   * The gate name. It is unique within a run, so one decision covers this name
   * in every child of the run. Two definitions with the same gate name share
   * one decision.
   */
  name: Schema.String,
  /**
   * Tool names this rule watches, for example `["bash"]`. Each name must
   * resolve at launch. A name outside this list never parks.
   */
  tools: Schema.Array(Schema.String),
  /**
   * Case-sensitive substring of the raw `bash` command. It applies to `bash`
   * only: while it is set, another listed tool never matches. Omit it to park
   * every call of a listed tool.
   */
  match: Schema.optional(Schema.String),
});
export type ApprovalRule = Schema.Schema.Type<typeof ApprovalRule>;

/** A `Schema.Struct`, so the type, the document encoding and the arbitrary have one source. */
export const ToolkitRecord = Schema.Struct({
  definition: Schema.String,
  /** The launch run that owns gates: this run or a fanout parent. */
  runId: Schema.String,
  /** The run task that owns this run's children: the task a scripted child is owned by. */
  runTaskId: Schema.Finite,
  /** The child run whose conversation owns this toolkit. */
  childRunId: Schema.String,
  approval: Schema.Struct({ gates: Schema.Array(ApprovalRule) }),
  /** The registered definition's declared skills, which the prompt section renders. */
  skills: Schema.Array(Schema.String),
});
export type ToolkitRecord = Schema.Schema.Type<typeof ToolkitRecord>;

const VERSION_WITH_SKILLS = 2;
const VERSION_WITH_RUN_TASK = 3;

/** Two migrations: version 1 predates skills, versions below 3 predate the run task id. */
export const migrateToolkit = (
  value: JsonObject,
  fromVersion: number,
): ToolkitRecord & JsonObject =>
  ({
    ...value,
    ...(fromVersion < VERSION_WITH_SKILLS ? { skills: [] } : {}),
    ...(fromVersion < VERSION_WITH_RUN_TASK ? { runTaskId: 0 } : {}),
  }) as unknown as ToolkitRecord & JsonObject;

export const ToolkitDoc = defineDoc<ToolkitRecord & JsonObject>({
  kind: "delegates.toolkit",
  version: VERSION_WITH_RUN_TASK,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    definition: "",
    runId: "",
    runTaskId: 0,
    childRunId: "",
    approval: { gates: [] },
    skills: [],
  }),
  migrate: migrateToolkit,
  checkpointWhen: () => true,
});

export class ToolkitUnresolved extends Schema.TaggedError<
  ToolkitUnresolved,
  { readonly brand: unique symbol }
>()("ToolkitUnresolved", { message: Schema.String }) {}

export interface ToolkitResolver {
  readonly availableExtensions: readonly string[];
  readonly availableTools: readonly string[];
  readonly availableSkills: readonly string[];
  readonly extension: (name: string) => Extension | undefined;
  readonly tool: (name: string) => ToolRegistration | undefined;
  readonly skill: (name: string) => Skill | undefined;
  /** The connected MCP servers, derived from the snapshot's `mcp:*` extensions. */
  readonly mcpServers: readonly McpServerTools[];
  /** Every MCP tool whose effective exposure is `codemode`: selecting one selects `codemode`. */
  readonly codemodeTools: readonly string[];
  /** Configured but not connected; `undefined` means this runtime has no MCP layer. */
  readonly unconnected: readonly string[] | undefined;
  /** Every available tool name a `mcp__<server>__<prefix>*` pattern selects. */
  readonly matchTools: (pattern: string) => readonly string[];
}

/** One connected server as the binder sees it: its extension, namespace and tool names. */
export interface McpServerTools {
  readonly extension: string;
  readonly namespace: string;
  readonly tools: readonly string[];
}

export interface BoundToolkit {
  /** Extensions and tools as objects, written by `configure`. */
  readonly change: AgentChange;
  /** What `pi.agent` records: names, not objects. */
  readonly names: {
    readonly extensions: readonly string[];
    readonly tools: readonly string[];
    readonly skills: readonly string[];
  };
  readonly approval: { readonly gates: readonly ApprovalRule[] };
}

const GATE_GUARD = GATE_GUARD_EXTENSION;

/** One sentence of a refusal message; an empty unresolved list is omitted. */
const sentence = (label: string, names: readonly string[]): string =>
  names.length === 0 ? "" : `${label}: ${names.join(", ")}.`;

/** One sentence of a refusal message; an empty available list still says `(none)`. */
const available = (label: string, names: readonly string[]): string =>
  `${label}: ${names.join(", ") || "(none)"}.`;

/** A pattern must name its server: `mcp__<server>__*` or `mcp__<server>__<prefix>*`. */
const MCP_PATTERN = /^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]*\*$/;

const namespacesOf = (resolver: ToolkitResolver): string =>
  resolver.mcpServers.map((server) => server.namespace).join(", ") || "(none)";

/** A pattern outside the grammar is refused before anything is resolved. */
const grammarFailure = (pattern: string, resolver: ToolkitResolver): ToolkitUnresolved =>
  new ToolkitUnresolved({
    message:
      `Only "mcp__<server>__*" patterns are allowed: ${pattern}. ` +
      `Available namespaces: ${namespacesOf(resolver)}.`,
  });

/** A pattern that matches nothing names what this runtime has, and what is configured but down. */
const patternMessage = (pattern: string, resolver: ToolkitResolver): string => {
  const server = resolver.mcpServers.find((entry) => pattern.startsWith(`${entry.namespace}__`));
  const parts = [
    server === undefined
      ? `No MCP server matches ${pattern}.`
      : `No tool of ${server.namespace} matches ${pattern}.`,
    `Available namespaces: ${namespacesOf(resolver)}.`,
    ...(server === undefined
      ? []
      : [`The ${server.namespace} server offers: ${server.tools.join(", ") || "(none)"}.`]),
  ];
  const unconnected = resolver.unconnected ?? [];
  if (unconnected.length > 0) {
    parts.push(`Configured but not connected: ${unconnected.join(", ")}.`);
  }
  return parts.join(" ");
};

/** Expands the declared names: a plain name stays exact, a pattern must be an MCP pattern. */
const expandToolNames = (
  declared: readonly string[],
  resolver: ToolkitResolver,
):
  | { readonly kind: "ok"; readonly names: readonly string[] }
  | { readonly kind: "failed"; readonly error: ToolkitUnresolved } => {
  const expanded: string[] = [];
  for (const name of declared) {
    if (!name.includes("*")) {
      expanded.push(name);
      continue;
    }
    if (!MCP_PATTERN.test(name)) {
      return { kind: "failed", error: grammarFailure(name, resolver) };
    }
    const matched = resolver.matchTools(name);
    if (matched.length === 0) {
      return {
        kind: "failed",
        error: new ToolkitUnresolved({ message: patternMessage(name, resolver) }),
      };
    }
    expanded.push(...matched);
  }
  return { kind: "ok", names: expanded };
};

/**
 * Resolves names to registry objects; the names go into `pi.agent` and
 * `ToolkitDoc`. Extensions are the definition's selection plus `skills` when it
 * declares skills and `gate-guard` when its rules are non-empty.
 */
export const bindToolkit = (
  definition: AgentDefinition,
  resolver: ToolkitResolver,
): Effect.Effect<BoundToolkit, ToolkitUnresolved> => {
  const skills = definition.skills ?? [];
  const codemode = definition.codemode === "runs";
  const reserved = definition.extensions.filter(
    (name) => name === CODEMODE_EXTENSION || name === RUNS_EXTENSION,
  );
  if (reserved.length > 0) {
    return Effect.fail(
      new ToolkitUnresolved({
        message: `Extension "${reserved[0]}" is reserved; set codemode: "runs" on the definition instead.`,
      }),
    );
  }
  const expansion = expandToolNames(definition.tools, resolver);
  if (expansion.kind === "failed") return Effect.fail(expansion.error);
  const expanded = expansion.names;
  // A codemode-exposed tool needs the codemode extension; a deferred one needs `tool_search`.
  const needsCodemode = expanded.some((name) => resolver.codemodeTools.includes(name));
  const needsToolSearch = expanded.some((name) => resolver.tool(name)?.deferred === true);
  const mcpExtensions = resolver.mcpServers
    .filter((server) => server.tools.some((tool) => expanded.includes(tool)))
    .map((server) => server.extension);
  const extensionNames = [
    ...new Set([
      ...definition.extensions,
      ...(skills.length > 0 && !definition.extensions.includes(SKILLS_EXTENSION)
        ? [SKILLS_EXTENSION]
        : []),
      ...(codemode ? [CODEMODE_EXTENSION, RUNS_EXTENSION] : []),
      ...(needsCodemode && !codemode ? [CODEMODE_EXTENSION] : []),
      ...(definition.approval.gates.length > 0 ? [GATE_GUARD] : []),
      ...mcpExtensions,
      ...(needsToolSearch ? [TOOL_SEARCH_EXTENSION] : []),
    ]),
  ];
  const missingExtensions: string[] = [];
  const extensions: Extension[] = [];
  for (const name of extensionNames) {
    const extension = resolver.extension(name);
    if (extension === undefined) missingExtensions.push(name);
    else extensions.push(extension);
  }
  const missingTools: string[] = [];
  const tools: ToolRegistration[] = [];
  const enabled = [...expanded, ...(codemode ? [CODEMODE_TOOL_NAME, ...RUN_TOOL_NAMES] : [])];
  for (const name of enabled) {
    const tool = resolver.tool(name);
    if (tool === undefined) missingTools.push(name);
    else tools.push(tool);
  }
  const missingSkills = skills.filter((name) => resolver.skill(name) === undefined);
  if (missingExtensions.length > 0 || missingTools.length > 0 || missingSkills.length > 0) {
    return Effect.fail(
      new ToolkitUnresolved({
        message: [
          sentence("Unresolved extensions", missingExtensions),
          sentence("Unresolved tools", missingTools),
          sentence("Unresolved skills", missingSkills),
          available("Available extensions", resolver.availableExtensions),
          available("Available tools", resolver.availableTools),
          available("Available skills", resolver.availableSkills),
        ]
          .filter((part) => part.length > 0)
          .join(" "),
      }),
    );
  }

  return Effect.succeed({
    change: {
      extensions,
      tools,
      ...(definition.model === undefined ? {} : { model: definition.model }),
      ...(definition.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: definition.thinkingLevel }),
      instructions: instructionsFor(definition),
      ...(definition.cwd === undefined ? {} : { cwd: definition.cwd }),
    },
    names: { extensions: extensionNames, tools: enabled, skills },
    approval: definition.approval,
  });
};

export const instructionsFor = (definition: AgentDefinition): string =>
  [definition.prompt.shared, definition.prompt.role]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join("\n\n");

/** Both records in the commit that creates the conversation. */
export const createBoundChild = async (
  tx: Tx,
  runId: string,
  childRunId: string,
  taskId: TaskId,
  bound: BoundToolkit,
  definition: AgentDefinition,
  maxTurns: number,
): Promise<ConversationRecord> => {
  const record = await tx.createConversation({ ownership: { kind: "task", taskId } });
  await configure(tx, record.id, { ...bound.change, maxTurns });
  const doc = await tx.doc(ToolkitDoc, record.id);
  doc.definition = definition.name;
  doc.runId = runId;
  doc.runTaskId = taskId;
  doc.childRunId = childRunId;
  doc.approval = {
    gates: bound.approval.gates.map((rule) => ({
      name: rule.name,
      tools: [...rule.tools],
      ...(rule.match === undefined ? {} : { match: rule.match }),
    })),
  };
  doc.skills = [...bound.names.skills];
  return record;
};

/** The names a stored agent records that the current registry and catalogue cannot resolve. */
export const resolveStoredToolkit = (
  state: AgentState | undefined,
  resolver: ToolkitResolver,
  skills: readonly string[] = [],
): {
  readonly missing: readonly string[];
  readonly available: { readonly extensions: readonly string[]; readonly tools: readonly string[] };
} => {
  const missing: string[] = [];
  // A read-only runtime connects to nothing, so it cannot verify an MCP name.
  const verifyMcp = resolver.unconnected !== undefined;
  if (Array.isArray(state?.extensions)) {
    for (const name of state.extensions) {
      if (!verifyMcp && name.startsWith("mcp:")) continue;
      if (resolver.extension(name) === undefined) missing.push(name);
    }
  }
  if (Array.isArray(state?.tools)) {
    for (const name of state.tools) {
      if (!verifyMcp && name.startsWith("mcp__")) continue;
      if (resolver.tool(name) === undefined) missing.push(name);
    }
  }
  for (const name of skills) {
    if (resolver.skill(name) === undefined) missing.push(name);
  }
  return {
    missing,
    available: {
      extensions: resolver.availableExtensions,
      tools: resolver.availableTools,
    },
  };
};

/** A conversation id as a plain number, for documents and views. */
export const conversationNumber = (id: ConversationId): number => id;
