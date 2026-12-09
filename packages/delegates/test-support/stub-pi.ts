/* oxlint-disable effecttsgo/async-function, effecttsgo/new-promise, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";

export interface StubToolInfo {
  readonly name: string;
  readonly source: string;
}

export interface StubCommandInfo {
  readonly name: string;
  readonly source: string;
  readonly kind?: "extension" | "prompt" | "skill";
}

export interface StubPiOptions {
  readonly settings?: {
    readonly packages?: readonly (string | { readonly source: string })[];
    readonly skills?: readonly string[];
  };
  readonly tools?: readonly StubToolInfo[];
  readonly commands?: readonly StubCommandInfo[];
  readonly activeTools?: readonly string[];
  readonly sessionId?: string;
  readonly sessionDir?: string;
  readonly cwd?: string;
  readonly modelRegistry?: unknown;
  readonly mode?: ExtensionContext["mode"];
  /** The host's trust answer for the project directory; default false. */
  readonly projectTrusted?: boolean;
  /** Models the host's registration refresh: a registered tool becomes active. */
  readonly activateOnRegister?: boolean;
}

export type StubHandler = (event: unknown, ctx: unknown) => unknown;

export interface StubWidgetCall {
  readonly key: string;
  readonly content: unknown;
  readonly options: unknown;
}

export interface StubStatusCall {
  readonly key: string;
  readonly text: string | undefined;
}

export interface StubCustomCall {
  readonly factory: unknown;
  readonly options: unknown;
  done: ((value?: unknown) => void) | undefined;
  doneCalls: number;
  resolved: boolean;
}

export interface StubShortcut {
  readonly shortcut: string;
  readonly description?: string;
  readonly handler: (ctx: unknown) => Promise<void> | void;
}

export interface StubPi {
  readonly api: ExtensionAPI;
  readonly registrations: {
    readonly tools: string[];
    readonly commands: string[];
    readonly renderers: unknown[];
    readonly handlers: Map<string, StubHandler[]>;
    readonly commandHandlers: Map<string, (args: string, ctx: unknown) => Promise<void>>;
    readonly toolDefinitions: Map<string, unknown>;
    readonly shortcuts: Map<string, StubShortcut>;
  };
  readonly notices: Array<{ message: string; severity?: string }>;
  readonly messages: Array<{ message: unknown; options: unknown }>;
  readonly widgetCalls: StubWidgetCall[];
  readonly statusCalls: StubStatusCall[];
  readonly customCalls: StubCustomCall[];
  readonly entries: SessionEntry[];
  readonly usageRecords: UsageRecord[];
  readonly activeTools: string[];
  readonly calls: { setActiveTools: number };
  readonly context: unknown;
  /** Ends the loading phase, as Pi does after the factory returns. */
  activate(): void;
  fire(event: string, payload?: unknown, ctx?: unknown): Promise<unknown[]>;
  /** Appends a tool signal; `getAllTools` reads it on the next call. */
  addTool(tool: StubToolInfo): void;
  /** Replaces the tool signals, so a test can make a conflict disappear. */
  setTools(tools: readonly StubToolInfo[]): void;
  /** Models the host re-seeding the active set: adds every registered tool back. */
  restoreRegisteredTools(): void;
}

/** A recording Pi double: it captures registrations and runs handlers on demand. */
export const makeStubPi = (options: StubPiOptions = {}): StubPi => {
  const tools: string[] = [];
  const commands: string[] = [];
  const renderers: unknown[] = [];
  const handlers = new Map<string, StubHandler[]>();
  const commandHandlers = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const toolDefinitions = new Map<string, unknown>();
  const shortcuts = new Map<string, StubShortcut>();
  const notices: Array<{ message: string; severity?: string }> = [];
  const messages: Array<{ message: unknown; options: unknown }> = [];
  const widgetCalls: StubWidgetCall[] = [];
  const statusCalls: StubStatusCall[] = [];
  const customCalls: StubCustomCall[] = [];
  const entries: SessionEntry[] = [];
  const usageRecords: UsageRecord[] = [];
  const activeTools = [...(options.activeTools ?? [])];
  const toolInfos: StubToolInfo[] = [...(options.tools ?? [])];
  const commandInfos = options.commands ?? [];
  const calls = { setActiveTools: 0 };

  // Pi rejects host reads until the extension factory returns. Model that here,
  // so a load-time action call fails a test instead of a manual run.
  let loading = true;
  const afterLoad = <T>(read: () => T): T => {
    if (loading) throw new Error("Action methods cannot be called during extension loading.");
    return read();
  };

  const sessionManager = {
    getSessionId: () => options.sessionId ?? "stub-session",
    getSessionDir: () => options.sessionDir ?? "/tmp/stub-session",
    getCwd: () => options.cwd ?? "/tmp/stub-cwd",
    getSessionFile: () => `${options.sessionDir ?? "/tmp/stub-session"}/session.jsonl`,
    getEntries: () => [...entries],
  };

  const context = {
    sessionManager,
    cwd: options.cwd ?? "/tmp/stub-cwd",
    mode: options.mode ?? "tui",
    isProjectTrusted: () => options.projectTrusted ?? false,
    modelRegistry: options.modelRegistry ?? {},
    ui: {
      notify: (message: string, severity?: string) => {
        notices.push(severity === undefined ? { message } : { message, severity });
      },
      setWidget: (key: string, content: unknown, widgetOptions?: unknown) => {
        widgetCalls.push({ key, content, options: widgetOptions });
      },
      setStatus: (key: string, text: string | undefined) => {
        statusCalls.push({ key, text });
      },
      custom: async (factory: unknown, customOptions?: unknown) => {
        const call: StubCustomCall = {
          factory,
          options: customOptions,
          done: undefined,
          doneCalls: 0,
          resolved: false,
        };
        customCalls.push(call);
        return new Promise((resolve) => {
          call.done = (value?: unknown) => {
            call.doneCalls += 1;
            call.resolved = true;
            resolve(value);
          };
        });
      },
    },
  };

  const api = {
    on: (event: string, handler: StubHandler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        handlers.set(
          event,
          current.filter((candidate) => candidate !== handler),
        );
      };
    },
    registerTool: (tool: { readonly name: string }) => {
      tools.push(tool.name);
      toolDefinitions.set(tool.name, tool);
      if ((options.activateOnRegister ?? false) && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    },
    registerCommand: (
      name: string,
      commandOptions: { readonly handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.push(name);
      commandHandlers.set(name, commandOptions.handler);
    },
    registerMessageRenderer: (customType: string) => {
      renderers.push(customType);
    },
    registerShortcut: (
      shortcut: string,
      shortcutOptions: {
        readonly description?: string;
        readonly handler: (ctx: unknown) => Promise<void> | void;
      },
    ) => {
      shortcuts.set(shortcut, {
        shortcut,
        ...(shortcutOptions.description === undefined
          ? {}
          : { description: shortcutOptions.description }),
        handler: shortcutOptions.handler,
      });
    },
    appendEntry: (customType: string, data?: unknown) => {
      entries.push({ type: "custom", customType, data } as SessionEntry);
    },
    sendMessage: (message: unknown, options?: unknown) => {
      messages.push({ message, options });
    },
    appendUsage: (record: UsageRecord) => {
      usageRecords.push(record);
    },
    getActiveTools: () => afterLoad(() => [...activeTools]),
    setActiveTools: (names: string[]) => {
      calls.setActiveTools += 1;
      afterLoad(() => activeTools.splice(0, activeTools.length, ...names));
    },
    getAllTools: () =>
      afterLoad(() =>
        toolInfos.map((tool) => ({
          name: tool.name,
          description: "",
          parameters: {},
          sourceInfo: { path: tool.name, source: tool.source, scope: "user", origin: "package" },
        })),
      ),
    getCommands: () =>
      afterLoad(() =>
        commandInfos.map((command) => ({
          name: command.name,
          source: command.kind ?? "extension",
          sourceInfo: {
            path: command.name,
            source: command.source,
            scope: "user",
            origin: "package",
          },
        })),
      ),
    getSettings: () => afterLoad(() => ({ ...options.settings })),
  } as unknown as ExtensionAPI;

  const activate = (): void => {
    loading = false;
  };

  return {
    api,
    registrations: {
      tools,
      commands,
      renderers,
      handlers,
      commandHandlers,
      toolDefinitions,
      shortcuts,
    },
    notices,
    messages,
    widgetCalls,
    statusCalls,
    customCalls,
    entries,
    usageRecords,
    activeTools,
    calls,
    context,
    activate,
    addTool: (tool) => {
      toolInfos.push(tool);
    },
    setTools: (next) => {
      toolInfos.splice(0, toolInfos.length, ...next);
    },
    restoreRegisteredTools: () => {
      for (const name of tools) {
        if (!activeTools.includes(name)) activeTools.push(name);
      }
    },
    fire: async (event: string, payload: unknown = {}, ctx: unknown = context) => {
      activate();
      const list = handlers.get(event) ?? [];
      const results: unknown[] = [];
      for (const handler of list) results.push(await handler(payload, ctx));
      return results;
    },
  };
};
