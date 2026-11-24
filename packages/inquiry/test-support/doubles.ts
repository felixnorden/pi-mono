/**
 * Typed stand-ins for the inquiry double shapes these tests repeat.
 *
 * Each factory holds one cast and states the members its subjects read, so a
 * repeated cast lives here instead of at every construction site.
 */
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

/** The extension API surface a registration test drives. */
export interface InquiryApiMembers {
  registerTool(tool: ToolDefinition<any, unknown, any>): void;
}

/** A registration API, cast to the full interface once. */
export const inquiryApiDouble = (members: InquiryApiMembers): ExtensionAPI =>
  members as unknown as ExtensionAPI;

/** The tool context surface the execute tests drive. */
export interface QuestionCtxMembers {
  readonly mode: "tui" | "rpc" | "print";
  readonly ui: { readonly custom: () => Promise<unknown> };
}

/** A tool context, cast to the context the tool reads. */
export const questionCtxDouble = (members: QuestionCtxMembers): ExtensionToolContext =>
  members as unknown as ExtensionToolContext;
