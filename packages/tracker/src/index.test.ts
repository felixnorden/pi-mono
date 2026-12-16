/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
/* oxlint-disable effecttsgo/async-function -- these tests drive the promise-shaped bridge harness, so they keep the async form */
/**
 * Bridge tests for `src/index.ts`. The store and the planner have their own
 * suites; these tests pin the thin wiring between them, including the result
 * contract that both `update_items` forms report an affected-items array. That
 * contract broke once: the scalar form returned one `TodoItem`, the renderer
 * called `.map` on it, and the tool failed with `items.map is not a function`.
 */
/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
import {
  type AgentBeforeSettleEvent,
  type AgentToolResult,
  type BoundaryResult,
  type CompactOptions,
  type ContextUsage,
  type ExtensionToolContext,
  type ToolDefinition,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  ClassifierApi,
  ClassifierChoiceAnswer,
  ClassifierModel,
  ClassifierResult,
  JsonObject,
} from "@earendil-works/pi-ai";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer, Option, Schema, Record as Rec, String as Str } from "effect";
import * as FileSystem from "effect/FileSystem";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { trackerApiDouble, trackerCtxDouble } from "../test-support/doubles.ts";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test joins a path outside the runtime graph */
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  NEEDS_CONTEXT_LABEL,
  NEEDS_NONE_LABEL,
  type ClassifierRegistry,
} from "./compaction/classifier.ts";
import tracker from "./index.ts";
import { SettleDecider, type SettleDecision } from "./compaction/settle.ts";
import type { TrackerToolDetails, TrackerToolParams } from "./presentation/tool-metadata.ts";
import { Array as Arr } from "effect";

/**
 * The variable `getAgentDir()` reads. Pi 1.0.2 does not re-export the
 * `ENV_AGENT_DIR` constant from its package root, so its value is inlined here.
 */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** The agent directory the runner started with; a stub must not outlive its test. */
// oxlint-disable-next-line effecttsgo/process-env -- the module-load snapshot is the control the test compares against
const AGENT_DIR_AT_MODULE_LOAD = process.env[AGENT_DIR_ENV];

/** The console functions the runner started with; a capture must not outlive its test. */
const REAL_LOG = console.log;

interface Harness {
  readonly tool: ToolDefinition<any, unknown, any>;
  readonly ctx: ExtensionToolContext;
  /** Every persisted snapshot, in the order the session received it. */
  readonly appends: unknown[];
  /** The custom-entry type of each append, parallel to `appends`. */
  readonly appendTypes: string[];
  /** Every `ctx.compact` call's options, in order. */
  readonly compacts: CompactOptions[];
  /** How many notifications existed when each `ctx.compact` call began. */
  readonly compactNoticeCounts: number[];
  /** Every `ctx.ui.notify` call. */
  readonly notifications: Array<{ readonly message: string; readonly severity?: string }>;
  /** Every `pi.sendMessage` call. */
  readonly sends: Array<{ readonly message: any; readonly options?: any }>;
  /** Every `pi.sendUserMessage` call. */
  readonly userSends: unknown[];
  /** Invoke the captured `agent_before_settle` handler and return its result. */
  readonly settle: (event?: Partial<AgentBeforeSettleEvent>) => Promise<BoundaryResult | undefined>;
  /** Invoke the captured `turn_end` handler and return its result. */
  readonly turnEnd: (event?: Partial<TurnEndEvent>) => Promise<BoundaryResult | undefined>;
  /** Invoke any captured extension handler with the shared context. */
  readonly emit: (eventName: string, event: unknown) => Promise<unknown>;
  /** Invoke the captured `session_compact_failed` handler. */
  readonly compactFailed: (aborted: boolean) => Promise<void>;
  /** Build the `/tracker` overlay through the registered command handler. */
  readonly openOverlay: () => Promise<OverlayHandle>;
  /** Let queued mutation work settle before asserting. */
  readonly settled: () => Promise<void>;
  /** Replace the usage reading the settle handler sees; `null` means none. */
  readonly setUsage: (usage: ContextUsage | null) => void;
}

/** The overlay surface a command-path test drives. */
interface OverlayHandle {
  readonly handleInput: (data: string) => void;
  readonly render: (width: number) => string[];
}

interface HarnessOptions {
  /** Classifier registry double; defaults to one with no available classifier. */
  readonly registry?: ClassifierRegistry;
  /** Parsed contents for the temp `tui.json`; omitted means no config file. */
  readonly config?: unknown;
  /** The usage reading the settle handler sees; `null` means none. */
  readonly usage?: ContextUsage | null;
  /** Replaces the settle decision layer, to drive one decision kind. */
  readonly decider?: Layer.Layer<SettleDecider, never, never>;
}

const classifierModel = (provider: string, id: string): ClassifierModel<ClassifierApi> => ({
  id,
  name: id,
  api: "typesafe-system-one",
  provider,
  baseUrl: "https://example.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  type: "classifier",
  contextWindow: 8192,
});

/** Answer every question in the classifier context with the same needs mass. */
const choiceResult = (
  needsMass: number,
  context: { readonly questions: Record<string, unknown> },
  confidence = 1,
): ClassifierResult => {
  const answers: Record<string, ClassifierChoiceAnswer> = {};
  for (const key of Rec.keys(context.questions)) {
    answers[key] = {
      type: "choice",
      choice: needsMass >= 0.5 ? NEEDS_CONTEXT_LABEL : NEEDS_NONE_LABEL,
      probabilities: { [NEEDS_CONTEXT_LABEL]: needsMass, [NEEDS_NONE_LABEL]: 1 - needsMass },
      confidence,
    };
  }
  return {
    api: "typesafe-system-one",
    provider: "typesafe",
    model: "jev-latest",
    answers,
    stopReason: "stop",
    timestamp: 0,
  };
};

/** A JSON string as `unknown`: the text a temporary `tui.json` holds. */
const JsonText = Schema.fromJsonString(Schema.Unknown);

/** Create a temp agent directory (and optional `tui.json`) via the FileSystem service. */
const prepareAgentDir = (config: unknown): Promise<string> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectory({ prefix: "tracker-smart-compaction-" });
      if (config !== undefined) {
        const text = yield* Schema.encodeEffect(JsonText)(config);
        yield* fs.writeFileString(join(directory, "tui.json"), text);
      }
      return directory;
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/**
 * Register the extension against a minimal fake API and return the captured
 * tool plus a context that satisfies the paths `execute`, the widget refresh,
 * persistence, and the settle handler touch.
 *
 * Sets the agent-dir environment variable to a fresh temp directory before the
 * factory runs, so the settings reader never touches the developer's real
 * `~/.pi/agent/tui.json`.
 */
/** Write a temp file and return its path, so the production probe can read it. */
const writeTempFile = (contents: string): Promise<string> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectory({ prefix: "tracker-footprint-" });
      const path = join(directory, "written.txt");
      yield* fs.writeFileString(path, contents);
      return path;
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

const makeHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const agentDir = await prepareAgentDir(options.config);
  vi.stubEnv(AGENT_DIR_ENV, agentDir);

  let registered: ToolDefinition<any, unknown, any> | undefined;
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const appends: unknown[] = [];
  const appendTypes: string[] = [];
  const compacts: CompactOptions[] = [];
  const compactNoticeCounts: number[] = [];
  const notifications: Array<{ message: string; severity?: string }> = [];
  const sends: Array<{ message: any; options?: any }> = [];
  const userSends: unknown[] = [];
  // Between the floor and the warning threshold for the default settings:
  // the existing decision path runs unless a test overrides the reading.
  let usage: ContextUsage | undefined =
    options.usage === undefined
      ? { tokens: 200_000, contextWindow: 1_000_000, percent: 20 }
      : (options.usage ?? undefined);

  const registry: ClassifierRegistry = options.registry ?? {
    getAvailableOfType: async () => [],
    classify: async (_model, context) => choiceResult(1, context),
  };

  const api = trackerApiDouble({
    registerTool: (tool: ToolDefinition<any, unknown, any>) => {
      registered = tool;
    },
    registerCommand: (name: string, command: unknown) => {
      commands.set(name, command as { handler: (args: string, ctx: any) => Promise<void> });
    },
    on: (event: string, handler: (event: any, ctx: any) => unknown) => {
      handlers.set(event, handler);
    },
    appendEntry: (type: string, data: unknown) => {
      appends.push(data);
      appendTypes.push(type);
    },
    sendMessage: (message: any, options?: any) => {
      sends.push({ message, options });
    },
    sendUserMessage: (content: unknown) => {
      userSends.push(content);
    },
  });

  tracker(api, options.decider === undefined ? {} : { decider: options.decider });
  if (registered === undefined) throw new Error("tracker did not register a tool");

  const ctx = trackerCtxDouble({
    ui: {
      setWidget: () => {},
      notify: (message: string, severity?: string) => {
        notifications.push({ message, ...(severity === undefined ? {} : { severity }) });
      },
    },
    modelRegistry: registry,
    signal: undefined,
    compact: (opts?: CompactOptions) => {
      compactNoticeCounts.push(notifications.length);
      compacts.push(opts ?? {});
    },
    getContextUsage: () => usage,
  });

  const settle = async (
    event: Partial<AgentBeforeSettleEvent> = {},
  ): Promise<BoundaryResult | undefined> => {
    const handler = handlers.get("agent_before_settle");
    if (handler === undefined)
      throw new Error("tracker did not register an agent_before_settle handler");
    return (await handler(
      {
        type: "agent_before_settle",
        outcome: "completed",
        entries: [],
        continue: false,
        ...event,
      },
      ctx,
    )) as BoundaryResult | undefined;
  };

  const turnEnd = async (
    event: Partial<TurnEndEvent> = {},
  ): Promise<BoundaryResult | undefined> => {
    const handler = handlers.get("turn_end");
    if (handler === undefined) throw new Error("tracker did not register a turn_end handler");
    return (await handler(
      {
        type: "turn_end",
        outcome: "completed",
        entries: [],
        continue: false,
        turnIndex: 0,
        ...event,
      },
      ctx,
    )) as BoundaryResult | undefined;
  };

  const emit = async (eventName: string, event: unknown): Promise<unknown> => {
    const handler = handlers.get(eventName);
    if (handler === undefined) throw new Error(`tracker did not register a ${eventName} handler`);
    return await handler(event, ctx);
  };

  const compactFailed = async (aborted: boolean): Promise<void> => {
    const handler = handlers.get("session_compact_failed");
    if (handler === undefined)
      throw new Error("tracker did not register a session_compact_failed handler");
    await handler({ type: "session_compact_failed", aborted }, ctx);
  };

  /** Run the `/tracker` command and hand back the overlay it built. */
  const openOverlay = async (): Promise<OverlayHandle> => {
    const command = commands.get("tracker");
    if (command === undefined) throw new Error("tracker did not register a command");
    let overlay: OverlayHandle | undefined;
    const commandCtx = trackerCtxDouble({
      mode: "tui",
      ui: {
        setWidget: () => {},
        notify: () => {},
        custom: async (factory: any) => {
          overlay = factory({ requestRender: () => {} }, identityTheme, undefined, () => {});
        },
      },
      modelRegistry: registry,
      signal: undefined,
      compact: () => {},
    } as never);
    await command.handler("", commandCtx);
    if (overlay === undefined) throw new Error("the /tracker command built no overlay");
    return overlay;
  };

  /** Two macrotasks let the mutation queue, the persist write and the render land. */
  const settled = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return {
    tool: registered,
    ctx,
    appends,
    appendTypes,
    compacts,
    compactNoticeCounts,
    notifications,
    sends,
    userSends,
    settle,
    turnEnd,
    emit,
    compactFailed,
    openOverlay,
    settled,
    setUsage: (next) => {
      usage = next ?? undefined;
    },
  };
};

const run = (
  harness: Harness,
  params: TrackerToolParams,
): Promise<AgentToolResult<TrackerToolDetails>> =>
  harness.tool.execute("test-call", params, undefined, undefined, harness.ctx) as Promise<
    AgentToolResult<TrackerToolDetails>
  >;

const textOf = (result: AgentToolResult<TrackerToolDetails>): string => {
  const block = result.content[0];
  return block?.type === "text" ? block.text : "";
};

/** Identity theme: styles pass text through, so assertions search plain text. */
const identityTheme = themeDouble();

/** Render a tool call through the registered `renderCall`. */
const renderCallText = (harness: Harness, args: unknown): string =>
  Str.replace(
    Arr.join(
      harness.tool.renderCall!(args as never, identityTheme, harness.ctx as never).render(400),
      "\n",
    ),
    /\s+/g,
    " ",
  );

/** Render a tool result through the registered `renderResult`. */
const renderList = (
  harness: Harness,
  result: AgentToolResult<TrackerToolDetails>,
  expanded: boolean,
): string =>
  Str.replace(
    Arr.join(
      harness.tool.renderResult!(
        result,
        { expanded, isPartial: false },
        identityTheme,
        harness.ctx as never,
      ).render(400),
      "\n",
    ),
    /\s+/g,
    " ",
  );

/**
 * Capture everything the tracker's Effect logger writes while `body` runs.
 * The spies are reset by the harness's restore policy, so the helper leaves the
 * console as it found it without a `finally`.
 */
const captureConsole = async (body: () => Promise<unknown>): Promise<string[]> => {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(Arr.join(Arr.map(args, String), " "));
  };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  await body();
  return lines;
};

describe("tracker tool bridge", () => {
  it("returns an affected-items array for the scalar update_items form", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "write plan" }, { title: "ship it" }],
    });

    const result = await run(harness, { action: "update_items", item_id: "Work:1", done: true });

    expect(result.details?.items).toHaveLength(1);
    expect(result.details?.items?.[0]?.done).toBe(true);
    expect(textOf(result)).toContain("Updated 1 item");
    expect(textOf(result)).toContain("#1 (completed)");
  });

  it("the agent-directory override does not leak into the next test", () => {
    // oxlint-disable-next-line effecttsgo/process-env -- the test asserts the real process environment
    expect(process.env[AGENT_DIR_ENV]).toBe(AGENT_DIR_AT_MODULE_LOAD);
  });

  it("keeps the title patch for the scalar update_items form", async () => {
    const harness = await makeHarness();
    await run(harness, { action: "create_list", name: "Work", initial_items: [{ title: "old" }] });

    const result = await run(harness, { action: "update_items", item_id: "Work:1", title: "new" });

    expect(result.details?.items).toHaveLength(1);
    expect(result.details?.items?.[0]?.title).toBe("new");
    expect(textOf(result)).toContain("#1 (title: new)");
  });

  it("returns one entry per patch for the batch update_items form", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }, { title: "c" }],
    });

    const result = await run(harness, {
      action: "update_items",
      list_id: 1,
      items: [
        { item_id: "Work:1", done: true },
        { item_id: "Work:3", title: "cee" },
      ],
    });

    expect(result.details?.items).toHaveLength(2);
    expect(textOf(result)).toContain("Updated 2 items");
    expect(textOf(result)).toContain("#3 (title: cee)");
  });

  it("shows id-based references in the list output", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "write plan" }, { title: "ship it" }],
    });

    await run(harness, { action: "update_items", item_id: "Work:2", done: true });
    const result = await run(harness, { action: "list" });

    expect(textOf(result)).toContain("[x] #2: ship it");
  });

  it("tags every open row with its group and omits the tag for a single component", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [
        { title: "a" },
        { title: "b", deps: ["Work:1"] },
        { title: "c" },
        { title: "d", deps: ["Work:3"] },
      ],
    });
    await run(harness, {
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "#2", groups: ["#3"] }],
    });

    const joined = textOf(await run(harness, { action: "list" }));
    expect(joined).toContain("[ ] ‹1› #2: b");
    expect(joined).toContain("[ ] ‹1› #4: d");

    // A single-component list renders without a tag.
    const plain = await makeHarness();
    await run(plain, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });
    expect(textOf(await run(plain, { action: "list" }))).not.toContain("‹");
  });

  it("reports Strict: on and Strict: off", async () => {
    const harness = await makeHarness();
    await run(harness, { action: "create_list", name: "Work", initial_items: [{ title: "a" }] });

    expect(textOf(await run(harness, { action: "list" }))).toContain("Strict: off");

    await run(harness, { action: "update_items", list_id: 1, strict: true });
    expect(textOf(await run(harness, { action: "list" }))).toContain("Strict: on");
  });

  it("surfaces a strict refusal as an ordinary tool error naming the group", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }, { title: "c" }],
    });
    await run(harness, {
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "#2", groups: ["#1"] }],
    });
    await run(harness, { action: "update_items", list_id: 1, next: "#1", strict: true });

    const result = await run(harness, {
      action: "update_items",
      list_id: 1,
      item_id: "#3",
      done: true,
    });

    expect(result.details?.error, textOf(result)).toContain("group");
    expect(result.details?.error).toContain("‹1›");
  });

  it("routes a moveMarker action to the store's list patch", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });
    await run(harness, { action: "update_items", list_id: 1, next: "#1" });

    // The overlay's `m` key emits one action; the bridge turns it into the
    // store's list patch.
    const overlay = await harness.openOverlay();
    overlay.handleInput("\t"); // items pane
    overlay.handleInput("\x1b[B"); // cursor to item 2
    overlay.handleInput("m");
    await harness.settled();

    expect(textOf(await run(harness, { action: "list" }))).toContain("Next: #2 (set)");
  });

  it("shows a strict refusal from a moveMarker action in the overlay error line", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });
    await run(harness, { action: "update_items", list_id: 1, next: "#1", strict: true });

    const overlay = await harness.openOverlay();
    overlay.handleInput("\t");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("m");
    await harness.settled();

    expect(Arr.join(overlay.render(120), "\n")).toContain("outside the active group");
  });

  it("prints bare item ids in the list rows, the ready line and the next line", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });

    const text = textOf(await run(harness, { action: "list" }));

    expect(text).toContain("[ ] #1: a");
    expect(text).toContain("[ ] #2: b");
    expect(text).toContain("Ready now: #1");
    expect(text).toContain("Next: #1 (auto)");
    expect(text).not.toContain("Work:1");
  });

  it("prints bare item ids in the add_items and update_items results", async () => {
    const harness = await makeHarness();
    const added = textOf(
      await run(harness, {
        action: "create_list",
        name: "Work",
        initial_items: [{ title: "a" }],
      }),
    );
    expect(added).toContain("Created list #1");

    const addedItems = textOf(
      await run(harness, { action: "add_items", list_id: 1, items: [{ title: "b" }] }),
    );
    expect(addedItems).toContain("#2");
    expect(addedItems).not.toContain("Work:2");

    const updated = textOf(
      await run(harness, { action: "update_items", list_id: 1, item_id: "#2", done: true }),
    );
    expect(updated).toContain("Updated 1 item: #2 (completed)");
  });

  it("shows stable ids after a removal", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }, { title: "c" }],
    });

    await run(harness, { action: "remove_item", item_id: "Work:1" });
    const result = await run(harness, { action: "list" });

    // The remaining items keep their ids instead of shifting down.
    expect(textOf(result)).toContain("#2: b");
    expect(textOf(result)).toContain("#3: c");
    expect(textOf(result)).not.toContain("#1:");
  });

  it("shows the full description in the expanded list view", async () => {
    const harness = await makeHarness();
    const description = Str.trim(Str.repeat("detail ", 30));
    await run(harness, { action: "create_list", name: "Work" });
    await run(harness, {
      action: "add_items",
      list_id: 1,
      items: [{ title: "big", description }],
    });
    const result = await run(harness, { action: "list" });

    expect(renderList(harness, result, true)).toContain(description);
    expect(renderList(harness, result, false)).not.toContain(description);
  });

  it("renders a bare item id in output form in the call header", async () => {
    const harness = await makeHarness();

    const header = renderCallText(harness, {
      action: "remove_item",
      list_id: 1,
      item_id: "9",
    });
    expect(header).toContain("item #9");
  });

  it("reports an error result for a missing item instead of throwing", async () => {
    const harness = await makeHarness();
    await run(harness, { action: "create_list", name: "Work", initial_items: [{ title: "only" }] });

    const result = await run(harness, { action: "update_items", item_id: "Work:9", done: true });

    expect(result.details?.error).toContain("#9");
    expect(result.content[0]).toMatchObject({ type: "text" });
  });

  it("accepts dependencies in the object item form", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });

    const added = await run(harness, {
      action: "add_items",
      list_id: 1,
      items: [{ title: "c", deps: ["Work:2"] }],
    });

    expect(added.details?.error).toBeUndefined();
    expect(added.details?.items?.[0]?.deps).toEqual(["Work:2"]);
    expect(textOf(added)).toContain("#3");
  });

  it("carries every nested object field on add_items", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });

    const added = await run(harness, {
      action: "add_items",
      list_id: 1,
      items: [
        {
          title: "Wire the promotion script",
          description: "Add evals/promote.ts.",
          refs: [{ kind: "path", path: "evals/rules.ts" }],
          produces: [{ path: "evals/promote.ts" }],
          deps: ["Work:1"],
        },
      ],
    });

    expect(added.details?.error).toBeUndefined();
    expect(added.details?.items?.[0]).toMatchObject({
      title: "Wire the promotion script",
      description: "Add evals/promote.ts.",
      refs: [{ kind: "path", path: "evals/rules.ts" }],
      produces: [{ path: "evals/promote.ts" }],
      deps: ["Work:1"],
    });
  });

  it("rejects a malformed dependency reference with an actionable message", async () => {
    const harness = await makeHarness();
    await run(harness, { action: "create_list", name: "Work", initial_items: [{ title: "a" }] });

    const result = await run(harness, {
      action: "add_items",
      list_id: 1,
      items: [{ title: "b", deps: ["nonsense"] }],
    });

    expect(result.details?.error).toContain("listName:id");
  });

  it("names the cycle when a dependency would close one", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });

    const result = await run(harness, {
      action: "update_items",
      item_id: "Work:1",
      deps: ["Work:2"],
    });

    expect(result.details?.error).toContain("#1");
    expect(result.details?.error).toContain("#2");
  });

  it("annotates blocked items and names what is ready", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [
        { title: "a" },
        { title: "b", deps: ["Work:1"] },
        { title: "c", deps: ["Work:2"] },
      ],
    });

    const text = textOf(await run(harness, { action: "list" }));

    expect(text).toContain("blocked by #1");
    expect(text).toContain("blocked by #2");
    expect(text).toContain("Ready now: #1");
  });

  it("leaves the list body untouched for a dependency-free list", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });

    const text = textOf(await run(harness, { action: "list" }));

    expect(text).not.toContain("blocked by");
    expect(text).not.toContain("Ready now");
    // The derived marker is total, so its line is the only addition.
    expect(text).toBe(
      "[1] Work — 0/2 (active) — Strict: off\n  [ ] #1: a\n  [ ] #2: b\n  Next: #1 (auto)",
    );
  });

  it("names the blockers when a completion is refused", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });

    const result = await run(harness, { action: "update_items", item_id: "Work:2", done: true });

    expect(result.details?.error).toContain("#1");
    expect(result.details?.error).toContain("blocked");
  });

  it("notes the done dependents when a dependency is reopened", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });
    await run(harness, { action: "update_items", item_id: "Work:2", done: true });

    const text = textOf(
      await run(harness, { action: "update_items", item_id: "Work:1", done: false }),
    );

    expect(text).toContain("Note:");
    expect(text).toContain("#2");
  });

  it("adds no reopen note when no dependent is done", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });

    const text = textOf(
      await run(harness, { action: "update_items", item_id: "Work:1", done: false }),
    );

    expect(text).not.toContain("Note:");
  });

  it("marks a done item whose dependency is open again", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });
    await run(harness, { action: "update_items", item_id: "Work:2", done: true });
    await run(harness, { action: "update_items", item_id: "Work:1", done: false });

    const text = textOf(await run(harness, { action: "list" }));

    // The row is done, so it is not "blocked": it says what it waits on.
    expect(text).toContain("[x] #2: b (waiting on #1)");
    expect(text).not.toContain("blocked by");
    expect(text).toContain("Ready now: #1");
  });

  it("notes a done item that a dependency edit left waiting", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });
    await run(harness, { action: "update_items", item_id: "Work:2", done: true });

    const text = textOf(
      await run(harness, { action: "update_items", item_id: "Work:2", deps: ["Work:1"] }),
    );

    expect(text).toContain("Note: #2 is done but now waits on #1");
  });

  it("names the dependencies a deps edit removed", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }, { title: "c" }],
    });

    const cleared = await run(harness, { action: "update_items", item_id: "Work:2", deps: [] });
    expect(textOf(cleared)).toContain("deps cleared (was #1)");

    await run(harness, { action: "update_items", item_id: "Work:2", deps: ["Work:1"] });
    const replaced = await run(harness, {
      action: "update_items",
      item_id: "Work:2",
      deps: ["Work:3"],
    });
    expect(textOf(replaced)).toContain("deps: #1 → #3");
  });

  it("persists overlapping mutations in order", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });

    // Two calls in flight at once. The last snapshot the session receives must
    // be the state after both, or a later restore resurrects an older one.
    await Promise.all([
      run(harness, { action: "update_items", item_id: "Work:1", done: true }),
      run(harness, { action: "update_items", item_id: "Work:2", done: true }),
    ]);

    const last = harness.appends.at(-1) as {
      lists: Array<{ items: Array<{ done: boolean }> }>;
    };
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    expect(last.lists[0]?.items.map((item) => item.done)).toEqual([true, true]);

    const text = textOf(await run(harness, { action: "list" }));
    expect(text).toContain("[x] #1: a");
    expect(text).toContain("[x] #2: b");
  });

  it("shows items in dependency order, not stored order", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "ship", deps: ["Work:2"] }, { title: "write plan" }],
    });

    const text = textOf(await run(harness, { action: "list" }));

    // "write plan" is the dependency, so it is listed before "ship" even
    // though "ship" was created first.
    expect(Option.getOrThrow(Str.indexOf(text, "write plan"))).toBeLessThan(
      Option.getOrThrow(Str.indexOf(text, "ship")),
    );
    expect(text).toContain("#2: write plan");
  });
  it("reports the effective marker and its origin", async () => {
    const harness = await makeHarness();
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "a" }, { title: "b" }],
    });

    // No stored choice yet: the tracker points at the first ready item.
    expect(textOf(await run(harness, { action: "list" }))).toContain("Next: #1 (auto)");

    await run(harness, { action: "update_items", list_id: 1, next: "Work:2" });
    expect(textOf(await run(harness, { action: "list" }))).toContain("Next: #2 (set)");

    await run(harness, { action: "update_items", item_id: "Work:2", done: true });
    expect(textOf(await run(harness, { action: "list" }))).toContain("Next: #1 (auto)");
  });
});

describe("tracker smart-compaction bridge", () => {
  const available: readonly ClassifierModel<ClassifierApi>[] = [
    classifierModel("typesafe", "jev-latest"),
  ];

  const compactRegistry = (
    needsMass: number,
    onDescribe?: (state: JsonObject) => void,
    confidence = 1,
  ): ClassifierRegistry => ({
    getAvailableOfType: async () => available,
    classify: async (_model, context) => {
      onDescribe?.(context.state);
      return choiceResult(needsMass, context, confidence);
    },
  });

  /** Create a two-item dependency list and complete the first item. */
  const completeFirst = async (harness: Harness): Promise<void> => {
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "first" }, { title: "second", deps: ["Work:1"] }],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });
  };

  it("a completed item with a compact verdict starts pi's compaction at the settle boundary", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(1);
    expect(harness.notifications).toEqual([
      { message: "tracker: smart compaction", severity: "info" },
    ]);
    expect(harness.compactNoticeCounts).toEqual([1]);
    expect(harness.compacts[0]?.customInstructions).toBeUndefined();
    expect(typeof harness.compacts[0]?.onComplete).toBe("function");
    expect(typeof harness.compacts[0]?.onError).toBe("function");
  });

  it("a completed item with a compact verdict starts compaction at the next turn end", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.turnEnd({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(1);
  });

  it("a turn end without a pending completion calls no classifier and compacts nothing", async () => {
    let classifyCalls = 0;
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: async (_model, context) => {
          classifyCalls += 1;
          return choiceResult(0.1, context);
        },
      },
    });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "first" }, { title: "second", deps: ["Work:1"] }],
    });

    await harness.turnEnd({ outcome: "completed" });

    expect(classifyCalls).toBe(0);
    expect(harness.compacts).toHaveLength(0);
  });

  it("a turn end consumes the completion so the settle boundary cannot compact twice", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.turnEnd({ outcome: "completed" });
    await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(1);
  });

  it("an aborted turn end clears the record without compacting", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.turnEnd({ outcome: "aborted" });
    await harness.turnEnd({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
  });

  it("a turn end with no completion keeps the captured footprint for the next decision", async () => {
    let classifyCalls = 0;
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: async (_model, context) => {
          classifyCalls += 1;
          return choiceResult(0.1, context);
        },
      },
    });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "first" }, { title: "second", deps: ["Work:1"] }],
    });
    const written = await writeTempFile("tracked footprint\n");
    await harness.emit("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "write-1",
      toolName: "write",
      args: { path: written },
    });
    await harness.emit("tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: "write-1",
      toolName: "write",
      result: { details: {} },
    });

    // A turn with nothing pending must not drain the footprint.
    await harness.turnEnd({ outcome: "completed" });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });
    await harness.turnEnd({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(1);
    expect(classifyCalls).toBe(0);
  });

  it("compaction completion at a turn end sends one resume turn naming the next ready item", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.turnEnd({ outcome: "completed" });

    harness.compacts[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100,
    });

    expect(harness.sends).toHaveLength(1);
    const message = harness.sends[0]?.message as { content: string; customType: string };
    expect(message.content).toContain("Next: #2 (group");
    expect(message.customType).toBe("tracker/smart-compaction");
    const options = harness.sends[0]?.options as { triggerTurn?: boolean };
    expect(options.triggerTurn).toBe(true);
  });

  it("a nudge at a turn end appends one boundary entry, requests continuation, and notifies the user", async () => {
    const decision: SettleDecision = {
      kind: "nudge",
      message:
        "The context is at 78% and group ‹1› still has 2 open items: #2, #3; nothing was compacted. Finish them, or clear the group edges with groups: [], before the window fills.",
      notice: "Context at 78% — group ‹1› has 2 items left.",
    };
    const harness = await makeHarness({
      decider: Layer.succeed(
        SettleDecider,
        SettleDecider.of({
          decide: Effect.fn("SettleDecider.decide")(() => Effect.succeed(decision)),
        }),
      ),
    });
    await completeFirst(harness);

    const result = await harness.turnEnd({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.message).toBe(decision.notice);
    expect(result).toMatchObject({ continue: true });
    expect(result?.entries).toHaveLength(1);
    expect(result?.entries?.[0]).toMatchObject({
      type: "custom_message",
      customType: "tracker/context-warning",
      display: true,
    });
  });

  it("the settle handler passes the host usage reading into the decision", async () => {
    // The same completion compacts with room to spare and keeps below the
    // floor, so the reading is what decides.
    const roomy = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(roomy);
    await roomy.settle({ outcome: "completed" });
    expect(roomy.compacts).toHaveLength(1);

    const tight = await makeHarness({
      registry: compactRegistry(0.1),
      usage: { tokens: 50_000, contextWindow: 1_000_000, percent: 5 },
    });
    await completeFirst(tight);
    await tight.settle({ outcome: "completed" });
    expect(tight.compacts).toHaveLength(0);
  });

  it("a settle with no usage reading keeps the context", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1), usage: null });
    await completeFirst(harness);

    await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
  });

  it("a nudge appends one boundary entry, requests continuation, and notifies the user", async () => {
    const decision: SettleDecision = {
      kind: "nudge",
      message:
        "The context is at 78% and group ‹1› still has 2 open items: #2, #3; nothing was compacted. Finish them, or clear the group edges with groups: [], before the window fills.",
      notice: "Context at 78% — group ‹1› has 2 items left.",
    };
    const harness = await makeHarness({
      decider: Layer.succeed(
        SettleDecider,
        SettleDecider.of({
          decide: Effect.fn("SettleDecider.decide")(() => Effect.succeed(decision)),
        }),
      ),
    });

    const result = await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.message).toBe(decision.notice);
    expect(result).toMatchObject({ continue: true });
    expect(result?.entries).toHaveLength(1);
    expect(result?.entries?.[0]).toMatchObject({
      type: "custom_message",
      customType: "tracker/context-warning",
      display: true,
    });
    expect(String((result?.entries?.[0] as { content?: unknown })?.content)).toContain(
      "nothing was compacted",
    );
  });

  it("a mid-component settle over the warning band nudges through the real decider", async () => {
    // No decider override: the real thresholds, boundary gate and nudger run,
    // and the reading sits above the warning band's token threshold.
    const harness = await makeHarness({
      usage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 },
    });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "one" }, { title: "two" }, { title: "three" }],
    });
    await run(harness, {
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "#2", groups: ["#1"] }],
    });
    // Completing item 1 leaves its fused group open, so the boundary is mid-component.
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });

    const result = await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.message).toContain("group ‹1›");
    expect(result).toMatchObject({ continue: true });
    expect(result?.entries).toHaveLength(1);
    expect(result?.entries?.[0]).toMatchObject({ customType: "tracker/context-warning" });
    expect(String((result?.entries?.[0] as { content?: unknown })?.content)).toContain(
      "nothing was compacted",
    );
  });

  it("a keep result returns no entry, no continuation and no notice", async () => {
    const harness = await makeHarness({
      decider: Layer.succeed(
        SettleDecider,
        SettleDecider.of({
          decide: Effect.fn("SettleDecider.decide")(() => Effect.succeed({ kind: "keep" })),
        }),
      ),
    });

    const result = await harness.settle({ outcome: "completed" });

    expect(result).toBeUndefined();
    expect(harness.notifications).toHaveLength(0);
    expect(harness.appendTypes).toHaveLength(0);
  });

  it("a truncated chunk notifies only the user", async () => {
    // Characterization guard: this slice changes the notice's wording, not its
    // audience, so the assertion holds before and after the rewrite.
    const notice =
      "Group ‹1› finished, but it has 3 items and the limit is 2, so the context was kept. Clear the group edges with groups: [], or raise Max items judged.";
    const harness = await makeHarness({
      decider: Layer.succeed(
        SettleDecider,
        SettleDecider.of({
          decide: Effect.fn("SettleDecider.decide")(() => Effect.succeed({ kind: "keep", notice })),
        }),
      ),
    });

    const result = await harness.settle({ outcome: "completed" });

    expect(result).toBeUndefined();
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notifications[0]?.message).toContain("groups: []");
    expect(harness.compacts).toHaveLength(0);
    expect(harness.appendTypes).toHaveLength(0);
  });

  it("a keep verdict leaves the run untouched", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.9) });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("writes nothing to the console when an observe-only rule asks the classifier", async () => {
    // The fired row is reported through the decision record. A console log
    // would bypass pi's differential renderer and stick in the editor area.
    const harness = await makeHarness({
      registry: compactRegistry(0.1),
      config: { smartCompaction: { enabled: true } },
    });
    await completeFirst(harness);

    const lines = await captureConsole(() => harness.settle());

    expect(lines).toEqual([]);
  });

  it("the captured console is not a mock after the capture block", () => {
    expect(vi.isMockFunction(console.log)).toBe(false);
    expect(console.log).toBe(REAL_LOG);
  });

  it("a raised needsContextProbabilityThreshold compacts an answer the default would keep", async () => {
    const harness = await makeHarness({
      registry: compactRegistry(0.6),
      config: { smartCompaction: { needsContextProbabilityThreshold: 0.9 } },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(1);
  });

  it("a lowered needsContextProbabilityThreshold keeps an answer the default would compact", async () => {
    const harness = await makeHarness({
      registry: compactRegistry(0.45),
      config: { smartCompaction: { needsContextProbabilityThreshold: 0.2 } },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("keeps context when the classifier answer is below the confidence floor", async () => {
    const harness = await makeHarness({
      registry: compactRegistry(0.1, undefined, 0.2),
      config: { smartCompaction: { minAnswerConfidence: 0.9 } },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("compacts when the classifier answer reaches the confidence floor", async () => {
    const harness = await makeHarness({
      registry: compactRegistry(0.1, undefined, 0.9),
      config: { smartCompaction: { minAnswerConfidence: 0.5 } },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(1);
  });

  it("judges the whole ready frontier and keeps context when any candidate needs it", async () => {
    let questions: Record<string, unknown> = {};
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: async (_model, context) => {
          questions = context.questions;
          const answers: Record<string, ClassifierChoiceAnswer> = {};
          // Work:2 (dependent) says no; Work:3 (independent) says yes.
          for (const key of Rec.keys(context.questions)) {
            const needsMass = Str.includes(key, "Work_3") ? 0.9 : 0.1;
            answers[key] = {
              type: "choice",
              choice: needsMass >= 0.5 ? NEEDS_CONTEXT_LABEL : NEEDS_NONE_LABEL,
              probabilities: {
                [NEEDS_CONTEXT_LABEL]: needsMass,
                [NEEDS_NONE_LABEL]: 1 - needsMass,
              },
              confidence: 1,
            };
          }
          return {
            api: "typesafe-system-one",
            provider: "typesafe",
            model: "jev-latest",
            answers,
            stopReason: "stop",
            timestamp: 0,
          };
        },
      },
    });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [
        { title: "first" },
        { title: "second", deps: ["Work:1"] },
        { title: "third", deps: ["Work:1"], groups: ["Work:2"] },
      ],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });

    await harness.settle();

    expect(Rec.keys(questions).length).toBe(2);
    expect(harness.compacts).toHaveLength(0);
  });

  it("compacts when every judged candidate is self-contained", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [
        { title: "first" },
        { title: "second", deps: ["Work:1"] },
        { title: "third" },
      ],
    });
    await run(harness, { action: "update_items", item_id: "Work:1", done: true });

    await harness.settle();

    expect(harness.compacts).toHaveLength(1);
  });

  it("no credential-available classifier leaves the run untouched", async () => {
    let classifyCalls = 0;
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => [],
        classify: async (_model, context) => {
          classifyCalls += 1;
          return choiceResult(0.1, context);
        },
      },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
    expect(classifyCalls).toBe(0);
  });

  it("an enabled: false setting leaves the run untouched even when a classifier is available", async () => {
    const harness = await makeHarness({
      registry: compactRegistry(0.1),
      config: { smartCompaction: { enabled: false } },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("a settle with no pending completion calls no classifier", async () => {
    let classifyCalls = 0;
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: async (_model, context) => {
          classifyCalls += 1;
          return choiceResult(0.1, context);
        },
      },
    });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "first" }, { title: "second", deps: ["Work:1"] }],
    });

    await harness.settle();

    expect(classifyCalls).toBe(0);
    expect(harness.compacts).toHaveLength(0);
  });

  it("one completion yields at most one compaction across settles", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.settle();
    await harness.settle();

    expect(harness.compacts).toHaveLength(1);
  });

  it("an aborted settle clears the record without compacting", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.settle({ outcome: "aborted" });
    await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
  });

  it("an errored settle clears the record without compacting", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);

    await harness.settle({ outcome: "error" });
    await harness.settle({ outcome: "completed" });

    expect(harness.compacts).toHaveLength(0);
  });

  it("the digest centres on the candidate and carries the completed batch as prior work", async () => {
    let captured: JsonObject | undefined;
    const harness = await makeHarness({
      registry: compactRegistry(0.1, (state) => {
        captured = state;
      }),
    });
    await completeFirst(harness);

    await harness.settle();

    const digest = captured as unknown as {
      candidates: Array<{ ref: string; class: string }>;
      completed: Array<{ ref: string }>;
    };
    expect(digest.candidates[0]?.ref).toBe("Work:2");
    expect(digest.candidates[0]?.class).toBe("dependent-successor");
    expect(digest.completed).toEqual([{ ref: "Work:1", text: "first" }]);
  });

  it("a classifier error leaves the run untouched", async () => {
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: async () => {
          throw new Error("provider unreachable");
        },
      },
    });
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("an abort signal during classification leaves the run untouched", async () => {
    const controller = new AbortController();
    const harness = await makeHarness({
      registry: {
        getAvailableOfType: async () => available,
        classify: (_model, _context, options) => {
          const signal = options?.signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
            controller.abort();
          });
        },
      },
    });
    harness.ctx.signal = controller.signal;
    await completeFirst(harness);

    await harness.settle();

    expect(harness.compacts).toHaveLength(0);
  });

  it("the hook adds no tracker custom entry and does not change the tool result", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await run(harness, {
      action: "create_list",
      name: "Work",
      initial_items: [{ title: "first" }, { title: "second", deps: ["Work:1"] }],
    });

    const result = await run(harness, { action: "update_items", item_id: "Work:1", done: true });
    const appendsBefore = Arr.filter(
      harness.appendTypes,
      (type) => type === "tracker/state",
    ).length;

    await harness.settle();

    expect(Arr.filter(harness.appendTypes, (type) => type === "tracker/state")).toHaveLength(
      appendsBefore,
    );
    expect(textOf(result)).toBe("Updated 1 item: #1 (completed)");
  });

  it("compaction completion sends one resume turn naming the next ready item", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.settle();

    harness.compacts[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100,
    });

    expect(harness.sends).toHaveLength(1);
    const message = harness.sends[0]?.message as { content: string };
    expect(message.content).toContain("Next: #2 (group");
  });

  it("the resume turn is a continuation message that triggers a turn", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.settle();
    harness.compacts[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100,
    });

    const message = harness.sends[0]?.message as { customType: string };
    const options = harness.sends[0]?.options as { triggerTurn?: boolean };
    expect(options.triggerTurn).toBe(true);
    expect(message.customType).toBe("tracker/smart-compaction");
    expect(harness.userSends).toHaveLength(0);
  });

  it("a compaction failure resumes with a warning", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.settle();

    await harness.compactFailed(false);
    harness.compacts[0]?.onError?.(new Error("boom"));

    expect(harness.notifications).toHaveLength(2);
    expect(harness.notifications[0]).toEqual({
      message: "tracker: smart compaction",
      severity: "info",
    });
    expect(harness.notifications[1]?.severity).toBe("warning");
    expect(harness.sends).toHaveLength(1);
  });

  it("a cancelled compaction sends no resume turn", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.settle();

    await harness.compactFailed(true);
    harness.compacts[0]?.onError?.(new Error("cancelled"));

    expect(harness.sends).toHaveLength(0);
    expect(harness.notifications).toHaveLength(2);
    expect(harness.notifications[1]?.severity).toBe("warning");
  });

  it("the resume turn is delivered once even if the completion callback fires twice", async () => {
    const harness = await makeHarness({ registry: compactRegistry(0.1) });
    await completeFirst(harness);
    await harness.settle();

    const onComplete = harness.compacts[0]?.onComplete;
    onComplete?.({ summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 100 });
    onComplete?.({ summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 100 });

    expect(harness.sends).toHaveLength(1);
  });
});
