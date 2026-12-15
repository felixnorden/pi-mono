import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { makeBorderedBox, VimRouter } from "@ftrdotdev/pi-tui";
import {
  Array as EffectArray,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  String as EffectString,
} from "effect";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the tracker tool entry joins a path on a sync path */
import { join } from "node:path";
import { CompletionObserver } from "./compaction/completion.ts";
import { DECISION_CUSTOM_TYPE, encodeDecisionRecord } from "./compaction/decision-record.ts";
import { FootprintRecorder, productionProbe, type ToolEvent } from "./compaction/footprint.ts";
import {
  displayRef,
  formatItemId,
  formatItemRef,
  parseItemRef,
  type DependencyItem,
  type DependencyListView,
} from "./core/deps.ts";
import { at } from "./core/at.ts";
import { TodoItem, TodoList, TrackerState, emptyState, encodeState } from "./core/domain.ts";
import { buildView } from "./core/view.ts";
import type { EffectiveMarker } from "./core/marker.ts";
import { TrackerPersistence } from "./core/persistence.ts";
import { SMART_COMPACTION_CUSTOM_TYPE } from "./compaction/pointer.ts";
import { NUDGE_CUSTOM_TYPE } from "./compaction/nudge.ts";
import { SMART_COMPACTION_CONFIG_FILE } from "./compaction/settings.ts";
import { SettleDecider } from "./compaction/settle.ts";
import {
  TrackerError,
  TrackerStore,
  type ItemSpec,
  type UpdateItemInListPatch,
  type UpdateItemPatch,
} from "./core/store.ts";
import {
  TRACKER_TOOL_METADATA,
  blockedDoneNote,
  doneMarkReminder,
  validateTrackerCall,
  type TrackerItemSpec,
  type TrackerToolAction,
  type TrackerToolDetails,
  type TrackerToolParams,
  type TrackerUpdatePatch,
} from "./presentation/tool-metadata.ts";
import {
  makeTrackerOverlay,
  makeTrackerWidget,
  readinessSuffix,
  type TrackerUiAction,
} from "./presentation/ui.ts";
import { VimSettingsService } from "./presentation/vim-settings.ts";
import { CUSTOM_TYPE, makeTrackerRuntime } from "./layers.ts";

// --------------------------------------------------------------------------
// Effect bridge
// --------------------------------------------------------------------------

/**
 * Run a store operation: `TrackerStore` (the service key) is itself an
 * Effect that yields the service instance.
 */
const withStore = <A, E>(
  f: (store: TrackerStore["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, TrackerStore> => Effect.flatMap(TrackerStore, f);

const withPersistence = <A, E>(
  f: (persistence: TrackerPersistence["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, TrackerPersistence> => Effect.flatMap(TrackerPersistence, f);

const withCompletionObserver = <A, E>(
  f: (observer: CompletionObserver["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, CompletionObserver> => Effect.flatMap(CompletionObserver, f);

const withSettleDecider = <A, E>(
  f: (decider: SettleDecider["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, SettleDecider> => Effect.flatMap(SettleDecider, f);

const withFootprintRecorder = <A, E>(
  f: (recorder: FootprintRecorder["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, FootprintRecorder> => Effect.flatMap(FootprintRecorder, f);

const withVimSettings = <A, E>(
  f: (settings: VimSettingsService["Service"]) => Effect.Effect<A, E>,
): Effect.Effect<A, E, VimSettingsService> => Effect.flatMap(VimSettingsService, f);

/** The bounded `path`/`command` projection of a tool call's arguments. */
const boundedArgsOf = (value: unknown): ToolEvent["args"] => {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { readonly path?: unknown; readonly command?: unknown };
  const path = typeof record.path === "string" && record.path.length > 0 ? record.path : undefined;
  const command =
    typeof record.command === "string" && record.command.length > 0 ? record.command : undefined;
  if (path === undefined && command === undefined) return undefined;
  return {
    ...(path === undefined ? {} : { path }),
    ...(command === undefined ? {} : { command }),
  };
};

/** The tool result's `details`, which carries a write's or edit's unified patch. */
const detailsOf = (result: unknown): unknown =>
  typeof result === "object" && result !== null
    ? (result as { readonly details?: unknown }).details
    : undefined;

/** Throw for a missing required tool parameter; caught in `execute`. */
const requireParam = <T>(value: T | undefined, name: string): T => {
  if (value === undefined) throw new Error(`${name} is required for this tracker action`);
  return value;
};

/**
 * Render one loose `title` field for the call summary. Args can come from failed
 * validation, so a non-string title renders empty instead of `[object Object]`.
 */
const looseTitle = (entry: unknown): string => {
  if (typeof entry === "object" && entry !== null) {
    const title = (entry as { readonly title?: unknown }).title;
    return typeof title === "string" || typeof title === "number" ? String(title) : "";
  }
  return typeof entry === "string" ? entry : "";
};

/** Project the tool's item objects onto the store's item specs. */
const toItemSpecs = (items: readonly TrackerItemSpec[]): ItemSpec[] =>
  EffectArray.map(items, (item) => ({
    title: item.title,
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.refs === undefined ? {} : { refs: item.refs }),
    ...(item.produces === undefined ? {} : { produces: item.produces }),
    ...(item.deps === undefined ? {} : { deps: item.deps }),
    ...(item.groups === undefined ? {} : { groups: item.groups }),
  }));

// --------------------------------------------------------------------------
// Extension
// --------------------------------------------------------------------------

/** What a test may replace in the bridge's composition. */
export interface TrackerExtensionOptions {
  /**
   * Replaces the settle decision layer, so a bridge test can drive one
   * decision kind without a model or a completed item.
   */
  readonly decider?: Layer.Layer<SettleDecider, never, never> | undefined;
}

export default function (pi: ExtensionAPI, options: TrackerExtensionOptions = {}): void {
  // The settings path is resolved inside the factory, so a test can point
  // ENV_AGENT_DIR at a temp directory before `tracker(api)` runs.
  const probe = productionProbe();
  // One shared config path: the smart-compaction reader and the vim reader both
  // read `tui.json`, owned by the TUI package.
  const configPath = join(getAgentDir(), SMART_COMPACTION_CONFIG_FILE);
  const runtime = makeTrackerRuntime({
    appendEntry: (type, data) => pi.appendEntry(type, data),
    configPath,
    probe,
    ...(options.decider === undefined ? {} : { decider: options.decider }),
  });

  /** Mirror of the store state, read by the widget and tool renderers. */
  let state: TrackerState = emptyState();

  /** Project one `update_items` patch onto the store's patch shape. */
  const toUpdatePatch = (patch: TrackerUpdatePatch): UpdateItemPatch => ({
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.description === undefined ? {} : { description: patch.description }),
    ...(patch.refs === undefined ? {} : { refs: patch.refs }),
    ...(patch.produces === undefined ? {} : { produces: patch.produces }),
    ...(patch.done === undefined ? {} : { done: patch.done }),
    ...(patch.deps === undefined ? {} : { deps: patch.deps }),
    ...(patch.groups === undefined ? {} : { groups: patch.groups }),
  });

  const addItemsProgram = (
    params: TrackerToolParams,
  ): Effect.Effect<unknown, TrackerError, TrackerStore> => {
    // Validation guarantees every entry is an item object; the shared `items`
    // field also carries update_items patches, which are rejected for this
    // action.
    const specs = toItemSpecs(requireParam(params.items, "items") as readonly TrackerItemSpec[]);
    return withStore((store) => store.addItems(requireParam(params.list_id, "list_id"), specs));
  };

  const updateItemsProgram = (
    params: TrackerToolParams,
  ): Effect.Effect<unknown, TrackerError, TrackerStore> => {
    const listId = params.list_id;
    const listPatch =
      params.next === undefined && params.strict === undefined
        ? undefined
        : {
            ...(params.next === undefined ? {} : { next: params.next }),
            ...(params.strict === undefined ? {} : { strict: params.strict }),
          };
    if (params.items !== undefined) {
      // Batch form: list_id + item-id patches within one list (mirrors
      // add_items' list_id + items). The store resolves each id against that
      // single list, so the reference's list name must match it.
      const batch = EffectArray.map(
        params.items as readonly TrackerUpdatePatch[],
        (patch): UpdateItemInListPatch => ({ itemId: patch.item_id, ...toUpdatePatch(patch) }),
      );
      return withStore((store) =>
        store.updateItems(requireParam(listId, "list_id"), batch, listPatch),
      );
    }
    // The scalar form reads the same field names, so it projects through the
    // same helper. A non-string title was already refused by validation.
    const patch = toUpdatePatch({
      item_id: params.item_id ?? "",
      ...(typeof params.title === "string" ? { title: params.title } : {}),
      ...(params.description === undefined ? {} : { description: params.description }),
      ...(params.refs === undefined ? {} : { refs: params.refs }),
      ...(params.produces === undefined ? {} : { produces: params.produces }),
      ...(params.done === undefined ? {} : { done: params.done }),
      ...(params.deps === undefined ? {} : { deps: params.deps }),
      ...(params.groups === undefined ? {} : { groups: params.groups }),
    });
    // A list-scoped change lands in the same call as the item patches, so one
    // call cannot leave half of its change behind. Without a list patch the
    // scalar form keeps its own single-item path.
    if (listPatch !== undefined) {
      const scope = requireParam(listId, "list_id");
      const one = params.item_id;
      return withStore((store) =>
        store.updateItems(scope, one === undefined ? [] : [{ itemId: one, ...patch }], listPatch),
      );
    }
    // Both update_items forms return an affected-items array, so the result
    // contract matches add_items and the renderer/reminder can treat every
    // result the same way.
    return withStore((store) =>
      store.updateItem(listId, requireParam(params.item_id, "item_id"), patch),
    ).pipe(Effect.map((item) => [item]));
  };

  const buildToolProgram = (
    params: TrackerToolParams,
  ): Effect.Effect<unknown, TrackerError, TrackerStore> =>
    Match.value(params.action).pipe(
      Match.when("list", () => withStore((store) => store.state)),
      Match.when("create_list", () =>
        withStore((store) =>
          store.createList(requireParam(params.name, "name"), {
            activate: params.activate ?? true,
            ...(params.initial_items !== undefined
              ? { initialItems: toItemSpecs(params.initial_items) }
              : {}),
          }),
        ),
      ),
      Match.when("delete_list", () =>
        withStore((store) => store.deleteList(requireParam(params.list_id, "list_id"))),
      ),
      Match.when("set_active", () =>
        withStore((store) => store.setActiveList(params.list_id ?? null)),
      ),
      Match.when("add_items", () => addItemsProgram(params)),
      Match.when("update_items", () => updateItemsProgram(params)),
      Match.when("remove_item", () =>
        withStore((store) =>
          store.removeItem(params.list_id, requireParam(params.item_id, "item_id")),
        ),
      ),
      Match.exhaustive,
    );

  const uiActionProgram = (
    action: TrackerUiAction,
  ): Effect.Effect<unknown, TrackerError, TrackerStore> =>
    Match.value(action).pipe(
      Match.when({ type: "createList" }, (acted) =>
        withStore((store) => store.createList(acted.name)),
      ),
      Match.when({ type: "deleteList" }, (acted) =>
        withStore((store) => store.deleteList(acted.listId)),
      ),
      Match.when({ type: "setActive" }, (acted) =>
        withStore((store) => store.setActiveList(acted.listId)),
      ),
      Match.when({ type: "addItem" }, (acted) =>
        withStore((store) => store.addItem(acted.listId, acted.title)),
      ),
      Match.when({ type: "updateItem" }, (acted) =>
        withStore((store) => store.updateItem(acted.listId, acted.itemId, acted.patch)),
      ),
      Match.when({ type: "removeItem" }, (acted) =>
        withStore((store) => store.removeItem(acted.listId, acted.itemId)),
      ),
      Match.when({ type: "moveMarker" }, (acted) =>
        withStore((store) => store.updateItems(acted.listId, [], { next: acted.itemId })),
      ),
      Match.exhaustive,
    );

  /**
   * Every state change runs through this chain, so the read and the session
   * write of one change stay atomic and in order. Tool calls are sequential
   * already (the tool declares `executionMode`), but a session event is not
   * serialized with them: without this queue, a restore on `session_tree`
   * could land between a change and its write and clobber it.
   */
  let mutationQueue: Promise<void> = Promise.resolve();

  /** Serialize a state-changing step and keep the chain alive if it fails. */
  const enqueue = <A>(step: () => Promise<A>): Promise<A> => {
    const run = mutationQueue.then(step);
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /**
   * Persist the current store state and refresh the widget pane. Called after
   * every successful mutation, from both the tool and the /tracker UI, so the
   * two entry points can never diverge. Returns the state it read, which the
   * tool result is built from, so no surface reads a stale mirror.
   */
  const applyMutation = (ctx: ExtensionContext): Promise<TrackerState> =>
    enqueue(async () => {
      const next = await runtime.runPromise(withStore((store) => store.state));
      // Record the transition before the mirror moves, so the observer sees the
      // true pre-mutation state. Every mutation runs this, so a later mutation
      // that completes nothing still refreshes the live snapshot.
      await runtime.runPromise(withCompletionObserver((observer) => observer.record(state, next)));
      state = next;
      await runtime.runPromise(
        withPersistence((p) => p.save(next)).pipe(
          Effect.catch((err) =>
            Effect.logWarning(
              `tracker: persist failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          ),
        ),
      );
      refreshWidget(ctx);
      return next;
    });

  const refreshWidget = (ctx: ExtensionContext): void => {
    // The widget is the opt-in view of the *active* list: hidden when no list
    // is active (including after a deselect), regardless of list count.
    if (state.activeListId === null) {
      ctx.ui.setWidget("tracker", undefined);
      return;
    }
    ctx.ui.setWidget("tracker", (_tui, theme) => {
      // BorderedBox caches per width; the widget is re-registered on every
      // state change and invalidate() clears the cache on theme changes, so
      // stale themed output (ANSI colors baked into the cached strings) is
      // never served.
      const widget = makeTrackerWidget(state, theme);
      // pi calls render/invalidate as methods of the object returned here,
      // so hand over arrows, never detached methods — an unbound reference
      // would rebind `this` to this wrapper and crash inside BorderedBox.
      return {
        render: (width) => widget.render(width),
        invalidate: () => widget.invalidate(),
      };
    });
  };

  /**
   * Rebuild state from the latest tracker custom entry on the current branch.
   * Runs through the same queue as a mutation, so a restore cannot land in the
   * middle of a change and clobber it.
   */
  const reconstructState = (ctx: ExtensionContext): Promise<void> =>
    enqueue(async () => {
      let snapshot: unknown = null;
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
          snapshot = entry.data;
        }
      }

      if (snapshot === null) {
        state = emptyState();
      } else {
        const result = await runtime.runPromise(
          Effect.result(withPersistence((p) => p.restore(snapshot))),
        );
        if (Result.isFailure(result)) {
          ctx.ui.notify("tracker: saved state could not be decoded — starting empty", "warning");
          state = emptyState();
        } else {
          state = Result.getSuccess(result).pipe(Option.getOrThrow);
        }
      }
      await runtime.runPromise(withStore((store) => store.reset(state)));
      refreshWidget(ctx);
    });

  // --- Session lifecycle -------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    await reconstructState(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await reconstructState(ctx);
  });

  pi.on("session_shutdown", async () => {
    await runtime.dispose();
  });

  // --- Smart compaction ---------------------------------------------------

  /**
   * Pi rethrows the provider's abort error on cancellation, so the error text
   * is not a reliable signal. `session_compact_failed` fires first and carries
   * the fact.
   */
  let compactionAborted = false;
  pi.on("session_compact_failed", (event) => {
    compactionAborted = event.aborted;
  });

  /**
   * The args of in-flight tool calls, so a `tool_execution_end` event can name
   * the path its `tool_execution_start` carried. pi's end event has no args.
   */
  const toolCallArgs = new Map<string, ToolEvent["args"]>();

  pi.on("tool_execution_start", async (event) => {
    const args = boundedArgsOf(event.args);
    if (args === undefined) return;
    toolCallArgs.set(event.toolCallId, args);
    await runtime.runPromise(
      withFootprintRecorder((recorder) =>
        recorder.capture({ phase: "start", toolName: event.toolName, args }),
      ),
    );
  });

  pi.on("tool_execution_end", async (event) => {
    const args = toolCallArgs.get(event.toolCallId);
    toolCallArgs.delete(event.toolCallId);
    const details = detailsOf(event.result);
    await runtime.runPromise(
      withFootprintRecorder((recorder) =>
        recorder.capture({
          phase: "end",
          toolName: event.toolName,
          ...(args === undefined ? {} : { args }),
          ...(details === undefined ? {} : { details }),
        }),
      ),
    );
  });

  /**
   * Decide and apply the smart-compaction outcome at a boundary. Both
   * `turn_end` (the end of the turn that completed an item) and
   * `agent_before_settle` (the fallback when no turn end ran) call this; the
   * decider consumes the completion record once, so only the first boundary
   * decides.
   */
  const decideAtBoundary = async (
    ctx: ExtensionContext,
    event: Pick<AgentBeforeSettleEvent, "entries" | "outcome">,
  ): Promise<BoundaryResult | undefined> => {
    // Read the host's usage once, as a plain snapshot: the decision never
    // touches the host again, and a missing reading stays unknown.
    const usage = ctx.getContextUsage();
    const decision = await runtime.runPromise(
      withSettleDecider((decider) =>
        decider.decide({
          registry: ctx.modelRegistry,
          outcome: event.outcome,
          ...(usage === undefined
            ? {}
            : { usage: { tokens: usage.tokens, contextWindow: usage.contextWindow } }),
          signal: ctx.signal,
        }),
      ),
    );
    // The decision record is written before the pointer delivery, so the
    // harvest can see the raw row and the resolved states for every decision.
    if (decision.record !== undefined) {
      pi.appendEntry(DECISION_CUSTOM_TYPE, encodeDecisionRecord(decision.record));
    }

    /** Deliver the pointer once compaction has finished. */
    const deliver = (pointer: string): void => {
      // Delivery comes from pi's completion contract, which fires only after
      // compaction has finished. `deliver` is idempotent, so a double callback
      // cannot start two turns.
      let resumed = false;
      const once = (): void => {
        if (resumed) return;
        resumed = true;
        pi.sendMessage(
          { customType: SMART_COMPACTION_CUSTOM_TYPE, content: pointer, display: true },
          { triggerTurn: true },
        );
      };
      compactionAborted = false;
      ctx.compact({
        onComplete: () => once(),
        onError: (error) => {
          // Compaction failed, but the run already stopped and the context is
          // intact, so the pointer still resumes the work. A user cancellation
          // is different: nothing is resumed.
          ctx.ui.notify(`tracker: smart compaction failed: ${error.message}`, "warning");
          if (!compactionAborted) once();
        },
      });
    };

    /** The context warning: one message for the agent, one notice for the user. */
    const nudge = (message: string, notice: string): BoundaryResult => {
      ctx.ui.notify(notice, "info");
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message" as const,
            customType: NUDGE_CUSTOM_TYPE,
            content: message,
            display: true,
          },
        ],
        continue: true,
      };
    };

    /** A truncated chunk keeps the context and tells the user why. */
    const keptWithNotice = (notice: string): undefined => {
      ctx.ui.notify(notice, "info");
      return undefined;
    };

    // Every decision kind has one branch; `Match.exhaustive` refuses a missing
    // one, so a new kind cannot fall through to the delivery path.
    return Match.value(decision).pipe(
      Match.discriminators("kind")({
        keep: (kept) => (kept.notice === undefined ? undefined : keptWithNotice(kept.notice)),
        nudge: (warning) => nudge(warning.message, warning.notice),
        compact: (compacted) => {
          // The run signal can fire after the verdict, while the classifier is
          // the last thing between here and compaction. An abort keeps the
          // context.
          if (ctx.signal?.aborted ?? false) return undefined;
          deliver(compacted.pointer);
          return undefined;
        },
      }),
      Match.exhaustive,
    );
  };

  pi.on("turn_end", async (event, ctx): Promise<BoundaryResult | undefined> => {
    // Only a pending completion decides here. Checking first keeps the
    // captured footprint intact for the turn that completes an item; a turn
    // with nothing pending must not drain it or call the classifier.
    const pending = await runtime.runPromise(withCompletionObserver((observer) => observer.peek));
    if (Option.isNone(pending)) return undefined;
    return decideAtBoundary(ctx, event);
  });

  pi.on("agent_before_settle", async (event, ctx): Promise<BoundaryResult | undefined> =>
    decideAtBoundary(ctx, event),
  );

  // --- Tool ---------------------------------------------------------------

  /**
   * Derived view of a list for the two `list` surfaces: the items in derived
   * order, each item's blocker annotation by index, the refs that are ready
   * now, and whether the list has any dependency at all. A dependency-free
   * list renders exactly as before. Returning the ordered array keeps the
   * annotations and the rendered rows in step.
   */
  const listAnnotations = <T extends DependencyItem>(
    list: DependencyListView<T> & { readonly markerId?: number | null | undefined },
  ): {
    readonly items: readonly T[];
    readonly suffixByIndex: readonly string[];
    /** The `‹n›` tag for an open row, empty for a single-component list. */
    readonly tagByIndex: readonly string[];
    readonly readyRefs: readonly string[];
    readonly hasDependencies: boolean;
    readonly marker: EffectiveMarker | null;
  } => {
    const view = buildView(list);
    return {
      items: view.ordered,
      suffixByIndex: EffectArray.map(view.ordered, (item, index) =>
        readinessSuffix(item.done, at(view.readinessByIndex, index).blockers),
      ),
      tagByIndex: view.tagByIndex,
      readyRefs: EffectArray.flatMap(view.readinessByIndex, (entry) =>
        entry.ready && entry.id !== undefined ? [formatItemId(entry.id)] : [],
      ),
      hasDependencies: EffectArray.some(view.ordered, (item) => (item.deps ?? []).length > 0),
      marker: view.marker,
    };
  };

  const readyLine = (refs: readonly string[]): string =>
    `  Ready now: ${refs.length === 0 ? "(none)" : EffectArray.join(refs, ", ")}`;

  /** The `list` marker line: `Next: #2 (set)` or `(auto)`. */
  const markerLine = (marker: EffectiveMarker | null): string =>
    marker === null
      ? ""
      : `  Next: ${formatItemId(marker.id)} (${marker.origin === "chosen" ? "set" : "auto"})`;

  const listSummary = (current: TrackerState): string => {
    if (current.lists.length === 0) return "No lists";
    return EffectArray.join(
      EffectArray.map(current.lists, (list) => {
        const done = EffectArray.filter(list.items, (item) => item.done).length;
        const active = list.id === current.activeListId ? " (active)" : "";
        const annotations = listAnnotations(list);
        const body =
          annotations.items.length === 0
            ? "  (no items)"
            : EffectArray.join(
                EffectArray.map(
                  annotations.items,
                  (item, index) =>
                    `  [${item.done ? "x" : " "}] ${at(annotations.tagByIndex, index)}` +
                    `${formatItemId(item.id)}: ${item.title}` +
                    `${at(annotations.suffixByIndex, index)}`,
                ),
                "\n",
              );
        const ready = annotations.hasDependencies ? `\n${readyLine(annotations.readyRefs)}` : "";
        const next = markerLine(annotations.marker);
        const strict = ` — Strict: ${list.strict ? "on" : "off"}`;
        return `[${list.id}] ${list.name} — ${done}/${list.items.length}${active}${strict}\n${body}${ready}${next === "" ? "" : `\n${next}`}`;
      }),
      "\n",
    );
  };

  /**
   * The dependency set an item carried before the call, or null when the
   * reference does not resolve there.
   */
  const depsOf = (current: TrackerState, ref: string): readonly string[] | null => {
    const parsed = parseItemRef(ref);
    if (parsed === null) return null;
    const list = Option.getOrUndefined(
      EffectArray.findFirst(current.lists, (candidate) => candidate.name === parsed.name),
    );
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    const item = list?.items.find((candidate) => candidate.id === parsed.id);
    return item?.deps ?? null;
  };

  /** The `deps` change for one patch. `deps` replaces the whole set, so the
   * result names the set before and after whenever they differ: a dependency
   * that the call dropped must not disappear from the report.
   */
  const depsChange = (ref: string, next: readonly string[], before: TrackerState): string => {
    const previous = depsOf(before, ref);
    const after =
      next.length === 0
        ? "deps cleared"
        : `deps: ${EffectArray.join(EffectArray.map(next, displayRef), ", ")}`;
    if (previous === null || EffectArray.join(previous, ",") === EffectArray.join(next, ","))
      return after;
    return next.length === 0
      ? `deps cleared (was ${EffectArray.join(EffectArray.map(previous, displayRef), ", ")})`
      : `deps: ${EffectArray.join(EffectArray.map(previous, displayRef), ", ")} → ${EffectArray.join(EffectArray.map(next, displayRef), ", ")}`;
  };

  const toolSuccess = (
    params: TrackerToolParams,
    value: unknown,
    current: TrackerState,
    before: TrackerState,
  ): { content: Array<{ type: "text"; text: string }>; details: TrackerToolDetails } => {
    const details: TrackerToolDetails = { action: params.action };
    let text = "";
    switch (params.action) {
      case "list":
        details.snapshot = encodeState(current);
        text = listSummary(current);
        break;
      case "create_list": {
        const list = value as TodoList;
        details.list = list;
        text = `Created list #${list.id}: ${list.name}`;
        if (list.items.length > 0) {
          text += ` with ${list.items.length} initial item${list.items.length === 1 ? "" : "s"}`;
        }
        if (list.id === current.activeListId) text += " (active)";
        break;
      }
      case "delete_list":
        details.listId = params.list_id;
        text = `Deleted list #${params.list_id}`;
        break;
      case "set_active": {
        details.listId = params.list_id;
        if (params.list_id === undefined) {
          text = "Active list cleared (widget hidden)";
        } else {
          const list = Option.getOrUndefined(
            EffectArray.findFirst(current.lists, (l) => l.id === params.list_id),
          );
          text = `Active list: ${list !== undefined ? list.name : `#${params.list_id}`}`;
        }
        break;
      }
      case "add_items": {
        const items = value as TodoItem[];
        const list = Option.getOrUndefined(
          EffectArray.findFirst(current.lists, (l) => l.id === params.list_id),
        );
        details.list = list;
        details.items = items;
        const listName = list !== undefined ? list.name : `#${params.list_id}`;
        // The store assigned each new item its id; report those.
        const ids = EffectArray.map(items, (item) => formatItemId(item.id));
        text =
          items.length === 1
            ? `Added item ${ids[0]} to ${listName}: ${items[0]?.title ?? ""}`
            : `Added ${items.length} items to ${listName}: ${EffectArray.join(
                EffectArray.map(ids, (id, i) => `${id}: ${items[i]?.title ?? ""}`),
                ", ",
              )}`;
        break;
      }
      case "update_items": {
        const items = value as TodoItem[];
        details.items = items;
        if (items.length === 0) {
          // List-scoped-only call: report the list's derived next marker.
          const list = Option.getOrUndefined(
            EffectArray.findFirst(current.lists, (l) => l.id === params.list_id),
          );
          details.list = list;
          const name = list !== undefined ? list.name : `#${params.list_id}`;
          const marker = list === undefined ? null : buildView(list).marker;
          const strict = `Strict: ${list?.strict === true ? "on" : "off"}`;
          text = `Updated list ${name} — ${EffectArray.join(
            EffectArray.filter(
              [EffectString.trim(markerLine(marker)), strict],
              (part) => part !== "",
            ),
            " · ",
          )}`;
          break;
        }
        // Normalize both forms into patch records the renderer and reminder
        // share: each has a display id plus optional title/description/done.
        // The advisory helpers resolve an id against the state, so a bare `#2`
        // is stored-form first.
        const batchList = Option.getOrUndefined(
          EffectArray.findFirst(current.lists, (l) => l.id === params.list_id),
        );
        const asStoredRef = (ref: string): string => {
          const parsed = parseItemRef(ref, batchList?.name);
          return parsed === null ? ref : formatItemRef(parsed.name, parsed.id);
        };
        const batch = params.items as readonly TrackerUpdatePatch[] | undefined;
        const patches: Array<{
          id: string;
          title?: string;
          description?: string;
          done?: boolean;
          deps?: readonly string[];
        }> =
          batch !== undefined
            ? EffectArray.map(batch, (p) => ({
                id: asStoredRef(p.item_id),
                ...(p.title === undefined ? {} : { title: p.title }),
                ...(p.description === undefined ? {} : { description: p.description }),
                ...(p.done === undefined ? {} : { done: p.done }),
                ...(p.deps === undefined ? {} : { deps: p.deps }),
              }))
            : [
                {
                  id: asStoredRef(params.item_id ?? "?"),
                  ...(typeof params.title === "string" ? { title: params.title } : {}),
                  ...(params.description === undefined ? {} : { description: params.description }),
                  ...(params.done === undefined ? {} : { done: params.done }),
                  ...(params.deps === undefined ? {} : { deps: params.deps }),
                },
              ];
        const parts = EffectArray.flatMap(items, (item, i) => {
          // The patches and the items come from one walk, so they stay aligned.
          const patch = patches[i];
          if (patch === undefined) return [];
          const changes: string[] = [];
          if (patch.done !== undefined) changes.push(item.done ? "completed" : "uncompleted");
          if (patch.title !== undefined) changes.push(`title: ${item.title}`);
          if (patch.description !== undefined) changes.push("description updated");
          if (patch.deps !== undefined) {
            changes.push(depsChange(patch.id, patch.deps, before));
          }
          return [
            `${displayRef(patch.id)}${changes.length === 0 ? " (no change)" : ` (${EffectArray.join(changes, ", ")})`}`,
          ];
        });
        text = `Updated ${items.length} item${items.length === 1 ? "" : "s"}: ${EffectArray.join(parts, ", ")}`;
        // Anti-pattern guard: batch-marking the *last* open items at once is
        // the terminal-batch signature; the reminder lands in the result so
        // the caller sees it exactly where the behavior happens. `current` is
        // the post-call state, so remaining open items tell us whether this
        // batch cleared the tracker (terminal) or just caught up mid-work.
        const openRemaining = EffectArray.reduce(
          current.lists,
          0,
          (n, l) => n + EffectArray.filter(l.items, (i) => !i.done).length,
        );
        const reminder = doneMarkReminder(patches, openRemaining);
        if (reminder !== null) text += `\n${reminder}`;
        // Reopening an item, or giving a done item an open dependency, can
        // leave done work unsatisfied. The tracker does not cascade, so say it
        // out loud instead of silently re-planning.
        const blockedDone = blockedDoneNote(patches, current);
        if (blockedDone !== null) text += `\n${blockedDone}`;
        break;
      }
      case "remove_item": {
        details.itemId = params.item_id;
        const removed =
          params.list_id === undefined
            ? undefined
            : Option.getOrUndefined(
                EffectArray.findFirst(before.lists, (l) => l.id === params.list_id),
              );
        const ref = parseItemRef(params.item_id ?? "", removed?.name);
        text = `Removed item ${ref === null ? (params.item_id ?? "?") : formatItemId(ref.id)}`;
        break;
      }
    }
    return { content: [{ type: "text", text }], details };
  };

  const toolError = (
    action: TrackerToolAction,
    message: string,
  ): { content: Array<{ type: "text"; text: string }>; details: TrackerToolDetails } => ({
    content: [{ type: "text", text: message }],
    details: { action, error: message },
  });

  pi.registerTool({
    ...TRACKER_TOOL_METADATA,

    async execute(_toolCallId, params: TrackerToolParams, _signal, _onUpdate, ctx) {
      const action = params.action;
      // Error-nudging gate: reject incorrect calls (missing required fields,
      // unknown fields, mixed update_items forms) with a precise message that
      // tells the agent exactly what to fix, before any state is touched.
      const validation = validateTrackerCall(params);
      if (Result.isFailure(validation)) {
        return toolError(action, validation.failure);
      }
      let program: Effect.Effect<unknown, TrackerError, TrackerStore>;
      try {
        program = buildToolProgram(params);
      } catch (err) {
        return toolError(action, err instanceof Error ? err.message : String(err));
      }

      // The state as this call finds it, so a result can name what a change
      // replaced. Only the actions that report a diff read it.
      const before =
        action === "update_items"
          ? await runtime.runPromise(withStore((store) => store.state))
          : state;

      const result = await runtime.runPromise(Effect.result(program));
      if (Result.isFailure(result)) {
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        return toolError(action, failure.message);
      }
      const value = Result.getSuccess(result).pipe(Option.getOrThrow);
      // `list` reports the store state it just read; a mutation reports the
      // state it persisted. Both are authoritative, so no result depends on
      // the widget mirror.
      const current = action === "list" ? (value as TrackerState) : await applyMutation(ctx);
      return toolSuccess(params, value, current, before);
    },

    renderCall(args, theme, _context) {
      // Args can come from failed validation too, so read them loosely.
      const raw = args as Record<string, unknown>;
      const action = typeof raw.action === "string" ? raw.action : "list";
      let text =
        theme.style("tracker ", { fg: "toolTitle", bold: true }) + theme.fg("muted", action);
      if (typeof raw.name === "string") text += ` ${theme.fg("dim", `"${raw.name}"`)}`;
      if (typeof raw.title === "string") {
        text += ` ${theme.fg("dim", `"${raw.title}"`)}`;
      } else if (EffectArray.isArray(raw.title)) {
        text += ` ${theme.fg(
          "dim",
          EffectArray.join(
            EffectArray.map(raw.title, (entry) => `"${looseTitle(entry)}"`),
            " ",
          ),
        )}`;
      }
      if (EffectArray.isArray(raw.initial_items)) {
        text += ` ${theme.fg(
          "dim",
          EffectArray.join(
            EffectArray.map(raw.initial_items, (entry) => `"${looseTitle(entry)}"`),
            " ",
          ),
        )}`;
      }
      if (EffectArray.isArray(raw.items))
        text += ` ${theme.fg("accent", `${raw.items.length} items`)}`;
      if (raw.activate === false) text += ` ${theme.fg("muted", "(no auto-switch)")}`;
      if (typeof raw.list_id === "number") text += ` ${theme.fg("accent", `#${raw.list_id}`)}`;
      if (typeof raw.item_id === "string") {
        text += ` ${theme.fg("accent", `item ${displayRef(raw.item_id)}`)}`;
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as TrackerToolDetails | undefined;
      if (details === undefined) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }
      if (details.error !== undefined && details.error !== "") {
        return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
      }
      if (details.action === "list") {
        const snapshot = details.snapshot;
        if (snapshot === undefined || snapshot.lists.length === 0) {
          return new Text(theme.fg("dim", "No lists"), 0, 0);
        }
        const parts: string[] = [];
        for (const list of snapshot.lists) {
          const done = EffectArray.filter(list.items, (item) => item.done).length;
          const active = list.id === snapshot.activeListId ? " ●" : "";
          parts.push(
            theme.fg("accent", `[${list.id}] ${list.name}`) +
              theme.fg("muted", ` (${done}/${list.items.length})${active}`) +
              theme.fg("dim", ` · Strict: ${list.strict === true ? "on" : "off"}`),
          );
          const annotations = listAnnotations(list);
          const display = expanded ? annotations.items : annotations.items.slice(0, 5);
          for (const [index, item] of display.entries()) {
            const check = item.done ? theme.fg("success", "✓") : theme.fg("dim", "○");
            const itemText = item.done ? theme.fg("dim", item.title) : item.title;
            const blocked = theme.fg("dim", at(annotations.suffixByIndex, index));
            parts.push(
              `  ${check} ${theme.fg("dim", at(annotations.tagByIndex, index))}${theme.fg("accent", formatItemId(item.id ?? 0))} ${itemText}${blocked}`,
            );
            if (expanded && (item.description ?? "").length > 0) {
              parts.push(`    ${theme.fg("dim", item.description ?? "")}`);
            }
          }
          if (!expanded && annotations.items.length > 5) {
            parts.push(theme.fg("dim", `  ... ${annotations.items.length - 5} more`));
          }
          if (annotations.hasDependencies) {
            parts.push(theme.fg("muted", readyLine(annotations.readyRefs)));
          }
        }
        return new Text(EffectArray.join(parts, "\n"), 0, 0);
      }
      const text = result.content[0];
      const msg = text?.type === "text" ? text.text : "";
      return new Text(theme.fg("success", "✓ ") + theme.fg("muted", msg), 0, 0);
    },
  });

  // --- Command ------------------------------------------------------------

  const runUiAction = async (
    ctx: ExtensionContext,
    action: TrackerUiAction,
  ): Promise<string | null> => {
    const result = await runtime.runPromise(Effect.result(uiActionProgram(action)));
    if (Result.isFailure(result)) {
      return Result.getFailure(result).pipe(Option.getOrThrow).message;
    }
    await applyMutation(ctx);
    return null;
  };

  pi.registerCommand("tracker", {
    description: "Open the interactive tracker (lists and items)",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/tracker requires interactive mode", "error");
        return;
      }
      // Read the shared `vim` toggle and build the gated router once, before
      // the modal opens: h/j/k/l then work only when vim mode is on, and the
      // overlay's help line reports which keys are live.
      const vimEnabled = await runtime.runPromise(withVimSettings((settings) => settings.load));
      const vim = {
        router: Effect.service(VimRouter).pipe(
          Effect.provide(VimRouter.layer(() => vimEnabled)),
          Effect.runSync,
        ),
        enabled: vimEnabled,
      };
      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        // The overlay content is framed by the same house rounded box as the
        // widget. makeBorderedBox's own cache is disabled so an overlay
        // mutation at an unchanged width is never served stale rails; the
        // overlay caches by its own (width, state, signature) fingerprint.
        const overlay = makeTrackerOverlay({
          getState: () => state,
          theme,
          requestRender: () => tui.requestRender(),
          onAction: (action) => runUiAction(ctx, action),
          onClose: () => done(),
          vim,
        });
        const framed = makeBorderedBox(overlay, theme, {
          label: "Tracker",
          color: "border",
          cache: false,
        });
        return {
          render: (width) => framed.render(width),
          invalidate: () => framed.invalidate(),
          handleInput: (data) => overlay.handleInput(data),
          handleMouse: (event) => overlay.handleMouse(event),
        };
      });
    },
  });
}
