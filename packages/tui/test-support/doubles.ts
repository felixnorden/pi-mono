/**
 * Typed stand-ins for the TUI double shapes these tests repeat.
 *
 * Each factory holds one cast and states the members its subjects read. The
 * dependency types (`TUI`, `KeybindingsManager`, `ExtensionAPI`, …) are classes
 * or carry private state, so a literal cannot satisfy them structurally; the
 * cast belongs here, once, rather than at every construction site.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  KeybindingsManager,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager as TuiKeybindingsManager,
  TUI_KEYBINDINGS,
  type TUI,
} from "@earendil-works/pi-tui";

/** The editor's TUI dependency, with only the members it reads. */
export const fakeTui = (): TUI =>
  ({ terminal: { rows: 24, write() {} }, requestRender() {} }) as unknown as TUI;

/**
 * pi hands the editor its richer KeybindingsManager in production; a base
 * pi-tui manager (with the same `matches` surface the tests exercise) suffices.
 */
export const fakeKeybindings = (): KeybindingsManager =>
  new TuiKeybindingsManager(TUI_KEYBINDINGS, {}) as unknown as KeybindingsManager;

/** The extension API surface a registration test drives. */
export interface ExtensionApiMembers {
  registerTool(tool: ToolDefinition<any, any, any>): void;
  registerCommand(name: string, options: any): void;
  appendEntry(type: string, data?: unknown): void;
  on(event: string, handler: any): void;
}

/** A recording extension API, cast to the full interface once. */
export const extensionApiDouble = (members: ExtensionApiMembers): ExtensionAPI =>
  members as unknown as ExtensionAPI;

/** The header's read-only view of the extension API. */
export interface HeaderPiMembers {
  getCommands(): Array<{ name: string }>;
  getThinkingLevel(): string;
}

/** A header API double, cast to the interface the service reads once. */
export const headerPiDouble = (members: HeaderPiMembers): ExtensionAPI =>
  members as unknown as ExtensionAPI;

/** The header's read-only view of the extension context. */
export interface HeaderCtxMembers {
  readonly model: { readonly provider: string; readonly id: string };
  readonly cwd: string;
  readonly ui: {
    readonly theme: Theme;
    readonly setHeader?: (factory: ((tui: unknown, theme: unknown) => unknown) | undefined) => void;
  };
}

/** A mount context, cast to the context the installation reads once. */
export const headerCtxDouble = (members: HeaderCtxMembers): ExtensionContext =>
  members as unknown as ExtensionContext;

/** The footer's view of the extension context: the same fixture either way. */
export interface FooterCtxMembers {
  readonly model: unknown;
  readonly cwd: string;
  readonly getContextUsage: () => unknown;
  readonly sessionManager: unknown;
  readonly ui: {
    readonly theme: Theme;
    readonly setFooter?: (factory: unknown) => void;
  };
}

/** A footer context, cast to the context the footer reads. */
export const footerCtxDouble = (members: FooterCtxMembers): ExtensionContext =>
  members as unknown as ExtensionContext;
