/**
 * Typed stand-ins for the tracker double shapes these tests repeat.
 *
 * Each factory holds one cast and states the members its subjects read, so a
 * repeated cast lives here instead of at every construction site.
 */
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { buildDigests } from "../src/compaction/digest.ts";

/** The extension API surface a bridge test drives. */
export interface TrackerApiMembers {
  registerTool(tool: unknown): void;
  registerCommand(name: string, options?: unknown): void;
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
  appendEntry(type: string, data: unknown): void;
  sendMessage?(message: any, options?: any): void;
  sendUserMessage?(content: unknown): void;
}

/** A recording extension API, cast to the full interface once. */
export const trackerApiDouble = (members: TrackerApiMembers): ExtensionAPI =>
  members as unknown as ExtensionAPI;

/** The tool context the bridge reads. */
export interface TrackerCtxMembers {
  readonly ui: {
    readonly setWidget: () => void;
    readonly notify: (message: string, severity?: string) => void;
  };
  readonly modelRegistry: unknown;
  readonly signal: unknown;
  readonly compact: (options?: any) => void;
  /** The host's context usage reading; omitted reads as unknown. */
  readonly getContextUsage?: () => ContextUsage | undefined;
}

/** A tool context, cast to the context the bridge reads. */
export const trackerCtxDouble = (members: TrackerCtxMembers): ExtensionToolContext =>
  members as unknown as ExtensionToolContext;

/** The digest shape the assertions inspect. */
export interface DigestShape {
  candidates: Array<{
    ref: string;
    text: string;
    description?: string;
    class: string;
    relationship: string;
    references: Array<Record<string, unknown>>;
    products: Array<Record<string, unknown>>;
    referenceCut?: string;
    productCut?: string;
  }>;
  completed: Array<{ ref: string; text: string; description?: string }>;
  survival: string;
}

/** The digest read through the shape the assertions inspect. */
export const digestOf = (...args: Parameters<typeof buildDigests>): DigestShape =>
  buildDigests(...args) as unknown as DigestShape;
