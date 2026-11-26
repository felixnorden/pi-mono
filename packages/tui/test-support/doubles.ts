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
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { ActivityTracker } from "../src/activity.ts";
import { GitStatus } from "../src/commands/git-status.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { ChromeFacts, ChromePort } from "../src/chrome/port.ts";
import type { UsageTotals } from "../src/state.ts";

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
  registerEntryRenderer?(type: string, renderer: unknown): void;
  getThinkingLevel?(): string;
}

/** A recording extension API, cast to the full interface once. */
export const extensionApiDouble = (members: ExtensionApiMembers): ExtensionAPI =>
  members as unknown as ExtensionAPI;

/** The header's read-only view of the extension API. */ export interface HeaderPiMembers {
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

/**
 * The mount's view of the extension context: the ui setters the chrome
 * installers call, plus the facts a session handler reads.
 */
export interface MountCtxMembers {
  readonly cwd: string;
  readonly model: unknown;
  readonly hasUI: boolean;
  readonly mode?: string;
  readonly getContextUsage?: () => unknown;
  readonly sessionManager: unknown;
  readonly ui: {
    readonly theme: Theme;
    setHeader?: (factory: unknown) => void;
    setFooter?: (factory: unknown) => void;
    setEditorComponent?: (factory: unknown) => void;
    notify?: (message: string, severity?: string) => void;
  };
}

/** A mount context, cast once to the context the extension's handlers read. */
export const mountCtxDouble = (members: MountCtxMembers): ExtensionContext =>
  members as unknown as ExtensionContext;

const ZERO_TOTALS: UsageTotals = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  latestCacheHitRate: undefined,
};

/**
 * A `ChromePort` as a container of closures, overriding only what a test reads.
 * The default is a zeroed, plain-theme port under `DEFAULT_CONFIG`.
 */
export const stubChromePort = (overrides: Partial<ChromeFacts> = {}): ChromePort => ({
  facts: {
    cwd: () => "/stub/cwd",
    git: () => GitStatus.empty(),
    runtime: () => [],
    usage: () => ZERO_TOTALS,
    model: () => ({ provider: "P", model: "m", effort: undefined }),
    contextUsage: () => undefined,
    extensionStatuses: () => new Map(),
    activity: () => new ActivityTracker(),
    lastDoneIn: () => undefined,
    config: () => DEFAULT_CONFIG,
    theme: () => themeDouble(),
    now: () => 0,
    notifyWidth: () => 80,
    ...overrides,
  },
});
