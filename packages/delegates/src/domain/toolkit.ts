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
import { GATE_GUARD_EXTENSION } from "./names.ts";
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
  /** The child run whose conversation owns this toolkit. */
  childRunId: Schema.String,
  approval: Schema.Struct({ gates: Schema.Array(ApprovalRule) }),
});
export type ToolkitRecord = Schema.Schema.Type<typeof ToolkitRecord>;

export const ToolkitDoc = defineDoc<ToolkitRecord & JsonObject>({
  kind: "delegates.toolkit",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ definition: "", runId: "", childRunId: "", approval: { gates: [] } }),
  checkpointWhen: () => true,
});

export class ToolkitUnresolved extends Schema.TaggedError<ToolkitUnresolved>()(
  "ToolkitUnresolved",
  { message: Schema.String },
) {}

export interface ToolkitResolver {
  readonly availableExtensions: readonly string[];
  readonly availableTools: readonly string[];
  readonly extension: (name: string) => Extension | undefined;
  readonly tool: (name: string) => ToolRegistration | undefined;
}

export interface BoundToolkit {
  /** Extensions and tools as objects, written by `configure`. */
  readonly change: AgentChange;
  /** What `pi.agent` records: names, not objects. */
  readonly names: {
    readonly extensions: readonly string[];
    readonly tools: readonly string[];
  };
  readonly approval: { readonly gates: readonly ApprovalRule[] };
}

const GATE_GUARD = GATE_GUARD_EXTENSION;

/**
 * Resolves names to registry objects; the names go into `pi.agent` and
 * `ToolkitDoc`. Extensions are the definition's selection plus `gate-guard`
 * when its rules are non-empty.
 */
export const bindToolkit = (
  definition: AgentDefinition,
  resolver: ToolkitResolver,
): Effect.Effect<BoundToolkit, ToolkitUnresolved> => {
  const extensionNames = [
    ...definition.extensions,
    ...(definition.approval.gates.length > 0 ? [GATE_GUARD] : []),
  ];
  const missing: string[] = [];
  const extensions: Extension[] = [];
  for (const name of extensionNames) {
    const extension = resolver.extension(name);
    if (extension === undefined) missing.push(name);
    else extensions.push(extension);
  }
  const tools: ToolRegistration[] = [];
  for (const name of definition.tools) {
    const tool = resolver.tool(name);
    if (tool === undefined) missing.push(name);
    else tools.push(tool);
  }

  if (missing.length > 0) {
    return Effect.fail(
      new ToolkitUnresolved({
        message:
          `Unresolved toolkit names: ${missing.join(", ")}. ` +
          `Available extensions: ${resolver.availableExtensions.join(", ") || "(none)"}. ` +
          `Available tools: ${resolver.availableTools.join(", ") || "(none)"}.`,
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
    names: { extensions: extensionNames, tools: definition.tools },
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
  doc.childRunId = childRunId;
  doc.approval = bound.approval as unknown as typeof doc.approval;
  return record;
};

/** The names a stored agent records that the current registry cannot resolve. */
export const resolveStoredToolkit = (
  state: AgentState | undefined,
  resolver: ToolkitResolver,
): {
  readonly missing: readonly string[];
  readonly available: { readonly extensions: readonly string[]; readonly tools: readonly string[] };
} => {
  const missing: string[] = [];
  if (Array.isArray(state?.extensions)) {
    for (const name of state.extensions) {
      if (resolver.extension(name) === undefined) missing.push(name);
    }
  }
  if (Array.isArray(state?.tools)) {
    for (const name of state.tools) {
      if (resolver.tool(name) === undefined) missing.push(name);
    }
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
export const conversationNumber = (id: ConversationId): number => id as unknown as number;
