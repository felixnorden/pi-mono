/* oxlint-disable effecttsgo/async-function, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-number, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { makeBorderedBox, type NavigationIntent, type VimRouter } from "@ftrdotdev/pi-tui";
import {
  displayRef,
  firstReadyIndex,
  formatItemId,
  orderedItems,
  type DependencyList,
} from "../core/deps.ts";
import type { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import { buildView, type TrackerView } from "../core/view.ts";
import { at } from "../core/at.ts";
import type { UpdateItemPatch } from "../core/store.ts";

const MAX_LISTS = 8;
const MAX_ITEMS = 12;

/** Marker field width in columns. Every glyph is padded to it, so text is flush. */
const MARKER_WIDTH = 2;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Positive modulo, so a wheel step past either end wraps. */
const wrap = (value: number, count: number): number => ((value % count) + count) % count;

// --------------------------------------------------------------------------
// Widget pane (ctx.ui.setWidget)
// --------------------------------------------------------------------------

/** The active list, or undefined when the widget should render nothing. */
const activeList = (state: TrackerState): TodoList | undefined =>
  state.lists.find((list) => list.id === state.activeListId);

/** The label embedded in the widget's top border, derived per render so it follows theme changes. */
const widgetLabel =
  (list: TodoList) =>
  (theme: Theme): string => {
    const done = list.items.filter((item) => item.done).length;
    return (
      theme.style(list.name, { fg: "accent", bold: true }) +
      theme.fg("dim", ` (${done}/${list.items.length})`)
    );
  };

/** One planned widget row: an item (by 0-based index) or a collapse marker. */
export type WidgetRow =
  | { readonly kind: "item"; readonly index: number }
  | { readonly kind: "ellipsis" };

const WIDGET_ROW = {
  item: (index: number): WidgetRow => ({ kind: "item", index }),
  ellipsis: (): WidgetRow => ({ kind: "ellipsis" }),
};

/**
 * A marker field of a fixed width: `✓` for a done item, `●` for the current
 * (first ready) item, `⊘` for a blocked one, `○` for any other open item.
 * `visibleWidth` supplies the padding, so the field stays flush even if a
 * marker is ever wider than one column.
 */
const itemMarker = (item: TodoItem, blocked: boolean, isCurrent: boolean, theme: Theme): string => {
  const [glyph, color] = item.done
    ? (["✓", "success"] as const)
    : isCurrent
      ? (["●", "accent"] as const)
      : blocked
        ? (["⊘", "dim"] as const)
        : (["○", "dim"] as const);
  return theme.fg(color, glyph + " ".repeat(Math.max(0, MARKER_WIDTH - visibleWidth(glyph))));
};

/**
 * The column an item's title starts at: the row prefix, the marker field and
 * the group gutter. A description aligns under the title it belongs to, so both
 * surfaces derive the indent from one place instead of a repeated literal.
 */
const itemIndent = (view: TrackerView): string => " ".repeat(2 + MARKER_WIDTH + view.gutter.width);

/** `#1, #2`, or `?` for a reference that does not resolve. */
const blockerRefs = (blockers: readonly string[]): string =>
  blockers.map((ref) => (ref === "?" ? "?" : displayRef(ref))).join(", ");

/** The blocked annotation both the overlay and the `list` output share. */
export const blockedSuffix = (blockers: readonly string[]): string =>
  blockers.length === 0 ? "" : ` (blocked by ${blockerRefs(blockers)})`;

/**
 * The annotation for a done item whose dependencies are not all done. A
 * reopened prerequisite or a dependency edit can produce this state. The
 * wording is not "blocked", because the item is finished: it names what is
 * still open.
 */
export const waitingSuffix = (blockers: readonly string[]): string =>
  blockers.length === 0 ? "" : ` (waiting on ${blockerRefs(blockers)})`;

/**
 * The annotation for one row: a done item waits, an open item is blocked. One
 * helper, so every surface words the same state the same way.
 */
export const readinessSuffix = (done: boolean, blockers: readonly string[]): string =>
  done ? waitingSuffix(blockers) : blockedSuffix(blockers);

/** Emit visible indices in order, inserting one `⋮` row per gap. */
const emitWidgetRows = (visible: ReadonlySet<number>): WidgetRow[] => {
  const sorted = [...visible].sort((a, b) => a - b);
  const rows: WidgetRow[] = [];
  let previous: number | undefined;
  for (const index of sorted) {
    // A gap means rendered items are not adjacent in the list, so at least
    // one item is hidden between them and the ellipsis is warranted.
    if (previous !== undefined && index > previous + 1) rows.push(WIDGET_ROW.ellipsis());
    rows.push(WIDGET_ROW.item(index));
    previous = index;
  }
  return rows;
};

/** Total planned rows: one per item, plus one ellipsis row per hidden gap. */
const plannedRowCount = (visible: ReadonlySet<number>): number => {
  const sorted = [...visible].sort((a, b) => a - b);
  let rows = sorted.length;
  let previous: number | undefined;
  for (const value of sorted) {
    if (previous !== undefined && value > previous + 1) rows += 1;
    previous = value;
  }
  return rows;
};

/**
 * Plan the widget's item rows when the list has more items than fit.
 *
 * The plan keeps three anchors visible: the first item, the last item, and the
 * current one (the item the tracker points at, else the first ready item, else
 * the last item when nothing is ready).
 * It then grows a window outward from the current item until the row budget
 * runs out. Items outside the window collapse into a `⋮` row. A gap produces
 * an ellipsis row only when the items on either side are not adjacent, so `⋮`
 * never appears where nothing is hidden. When every item fits, the plan returns
 * all of them in order.
 *
 * Rows index `list.items` as given, so pass the display order (see
 * `orderedItems`). `current` overrides the derived current index, so a caller
 * that already holds the view's marker centres the window on it.
 *
 * `maxRows` counts item rows and ellipsis rows together. Tight budgets drop
 * the anchors before the current item. Adding an index never lowers the row
 * count, so a candidate that overflows stays out, but a later candidate can
 * still fill a gap at no cost.
 */
export const planWidgetItems = (
  list: DependencyList,
  maxRows: number,
  current?: number,
): WidgetRow[] => {
  const items = list.items;
  const total = items.length;
  if (total === 0 || maxRows <= 0) return [];
  if (total <= maxRows) return items.map((_, index) => WIDGET_ROW.item(index));

  // The window needs a center even when nothing can be picked up, so fall back
  // to the first open item (a fully blocked list should show its blocked work,
  // not its tail) and then to the last item when every item is done.
  const firstOpen = items.findIndex((item) => !item.done);
  const center = current ?? firstReadyIndex(list) ?? (firstOpen === -1 ? total - 1 : firstOpen);

  // The current item always shows; the anchors join it when the budget
  // allows. At total > maxRows the current item alone never overflows.
  const visible = new Set<number>([center]);
  for (const anchor of [0, total - 1]) {
    if (visible.has(anchor)) continue;
    visible.add(anchor);
    if (plannedRowCount(visible) > maxRows) visible.delete(anchor);
  }

  // Grow outward from the current item, right before left at each distance,
  // so the window follows remaining work first. Skip candidates that do not
  // fit: a later one may still fill a gap between visible items at no cost.
  const maxDistance = Math.max(center, total - 1 - center);
  for (let distance = 1; distance <= maxDistance; distance += 1) {
    for (const index of [center + distance, center - distance]) {
      if (index < 0 || index >= total || visible.has(index)) continue;
      visible.add(index);
      if (plannedRowCount(visible) > maxRows) visible.delete(index);
    }
  }
  return emitWidgetRows(visible);
};

/** The item lines inside the widget frame, rendered per width so they stay flush. */
const widgetRows =
  (list: TodoList, theme: Theme) =>
  (_width: number): string[] => {
    const rows: string[] = [];
    const view = buildView(list);
    const current = view.marker?.index;
    const origin =
      view.marker === null
        ? ""
        : ` ${theme.fg("dim", view.marker.origin === "chosen" ? "(set)" : "(auto)")}`;
    for (const row of planWidgetItems(
      { name: list.name, items: view.ordered },
      MAX_ITEMS,
      current,
    )) {
      if (row.kind === "ellipsis") {
        rows.push(theme.fg("dim", "  ⋮"));
        continue;
      }
      const item = view.ordered[row.index];
      if (item === undefined) continue;
      const blocked = at(view.readinessByIndex, row.index).blockers.length > 0;
      const isCurrent = row.index === current;
      const marker = itemMarker(item, blocked, isCurrent, theme);
      const gutter = at(view.gutter.byIndex, row.index);
      const title = item.done
        ? theme.style(item.title, { fg: "muted", strikethrough: true })
        : item.title;
      rows.push(`  ${marker}${gutter}${title}${isCurrent ? origin : ""}`);
      if (item.description.length > 0) {
        // The widget row is one line, so a multi-line description collapses
        // to single spaces before it is truncated.
        const description = item.description.replace(/\s+/g, " ").trim();
        rows.push(
          truncateToWidth(
            `${itemIndent(view)}${theme.fg("dim", description)}`,
            Math.max(0, _width),
          ),
        );
      }
    }
    return rows;
  };

/**
 * Component for the always-visible widget pane above the editor: the active
 * list framed in the house rounded box (`makeBorderedBox`), with the list
 * name and counts embedded in the top border. The same frame the tui, inquiry,
 * and preview surfaces use, so the widget reads as part of the house UI.
 *
 * Closure component: the returned object carries no `this`, so the bridge can
 * hand it to pi-tui through any wrapper without losing state.
 */
export const makeTrackerWidget = (state: TrackerState, theme: Theme): Component => {
  const list = activeList(state);
  if (list === undefined) {
    // No list is active: render nothing. The bridge hides the widget in this
    // case; an empty component keeps the seam safe regardless.
    return { render: () => [], invalidate: () => {} };
  }
  // makeBorderedBox caches per width; a fresh component is registered on
  // every state change (refreshWidget), and invalidate() clears it on theme
  // changes so stale themed output is never served.
  return makeBorderedBox({ render: widgetRows(list, theme), invalidate: () => {} }, theme, {
    label: widgetLabel(list),
    color: "border",
  });
};

/**
 * Lines for the widget pane, or an empty array when no list is active — the
 * bridge hides the widget in that case. Kept as a convenience for tests.
 */
export const renderTrackerWidget = (
  state: TrackerState,
  theme: Theme,
  width: number,
): readonly string[] => makeTrackerWidget(state, theme).render(Math.max(4, width));

// --------------------------------------------------------------------------
// Interactive overlay (/tracker command)
// --------------------------------------------------------------------------

/** A mutation requested by the interactive UI. The bridge runs it on the store. */
export type TrackerUiAction =
  | { readonly type: "createList"; readonly name: string }
  | { readonly type: "deleteList"; readonly listId: number }
  | { readonly type: "setActive"; readonly listId: number | null }
  | { readonly type: "addItem"; readonly listId: number; readonly title: string }
  | {
      readonly type: "updateItem";
      readonly listId: number;
      readonly itemId: string;
      readonly patch: UpdateItemPatch;
    }
  | { readonly type: "removeItem"; readonly listId: number; readonly itemId: string }
  | { readonly type: "moveMarker"; readonly listId: number; readonly itemId: string };

type InputMode =
  | { readonly kind: "newList"; buffer: string }
  | { readonly kind: "addItem"; readonly listId: number; buffer: string }
  | { readonly kind: "editItem"; readonly listId: number; readonly itemId: string; buffer: string };

export interface TrackerOverlayOptions {
  /** Latest state snapshot (re-read on every render). */
  readonly getState: () => TrackerState;
  readonly theme: Theme;
  /** Ask the TUI to re-render after state changes. */
  readonly requestRender: () => void;
  /**
   * Run a mutation through the bridge. Resolves with an error message on
   * failure, or null on success (state already updated).
   */
  readonly onAction: (action: TrackerUiAction) => Promise<string | null>;
  /** Close the overlay. */
  readonly onClose: () => void;
  /** Write text to the clipboard. Defaults to pi's `copyToClipboard`. */
  readonly copyText?: (text: string) => Promise<void>;
  /**
   * The shared vim navigation router, gated on the `vim` toggle by the bridge.
   * When omitted the overlay is arrow-only. `enabled` drives the help line.
   */
  readonly vim?: { readonly router: VimRouter["Service"]; readonly enabled: boolean };
}

/** The interactive overlay surface: render + input + cache invalidation. */
export interface TrackerOverlayHandle {
  readonly render: (width: number) => string[];
  readonly invalidate: () => void;
  readonly handleInput: (data: string) => void;
  /** Move the cursor on wheel events; other mouse events are ignored. */
  readonly handleMouse: (event: TuiMouseEvent) => { handled: boolean } | undefined;
}

/**
 * Interactive two-pane tracker: lists on top, items of the focused list
 * below. Moving the cursor in the lists pane previews that list's items;
 * `enter` commits it as the active list and opens the items pane. `tab`
 * switches panes. Inline text input for names/tasks (printable chars,
 * backspace, enter confirm, esc cancel).
 *
 * Closure factory: all mutable state (mode, cursors, input buffer, render
 * cache) lives in the factory closure, so the returned handle uses no `this`
 * and survives any wrapper-style hand-off into pi.
 */
export const makeTrackerOverlay = (options: TrackerOverlayOptions): TrackerOverlayHandle => {
  let mode: "lists" | "items" = "lists";
  let listIndex = 0;
  let itemIndex = 0;
  let input: InputMode | null = null;
  let error: string | null = null;
  let notice: string | null = null;
  const writeClipboard = options.copyText ?? copyToClipboard;

  // Render cache (tui.md "Performance"): lines are reused while the inputs
  // (width, state snapshot, overlay state) are unchanged.
  let cachedWidth: number | undefined;
  let cachedLines: string[] | undefined;
  let cachedState: TrackerState | undefined;
  let cachedSignature: string | undefined;

  const handleInput = (data: string): void => {
    if (input !== null) {
      handleInputMode(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      options.onClose();
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
      mode = mode === "lists" ? "items" : "lists";
      error = null;
      notice = null;
      syncCursors();
      options.requestRender();
      return;
    }
    const state = options.getState();
    const intent = options.vim?.router.decodeNavigation(data);
    if (intent !== undefined) {
      applyNavigation(intent, state);
      error = null;
      notice = null;
      options.requestRender();
      return;
    }
    const handled = mode === "lists" ? handleListsKey(data, state) : handleItemsKey(data, state);
    if (handled) {
      error = null;
      notice = null;
      options.requestRender();
    }
  };

  const handleMouse = (event: TuiMouseEvent): { handled: boolean } | undefined => {
    if (event.type !== "wheel") return undefined;
    const delta = event.wheelDelta ?? 0;
    if (delta === 0 || input !== null) return { handled: delta !== 0 };
    // pi normalizes wheel events to logical lines (the renderer applies
    // `WheelScrollAccelerator`), so the delta is the step count directly.
    const step = Math.abs(delta);
    const direction = delta > 0 ? step : -step;
    const state = options.getState();
    if (mode === "lists") {
      const count = state.lists.length;
      if (count > 0) listIndex = wrap(listIndex + direction, count);
    } else {
      const list = activeList(state);
      const count = list !== undefined ? orderedItems(list).length : 0;
      if (count > 0) itemIndex = wrap(itemIndex + direction, count);
    }
    options.requestRender();
    return { handled: true };
  };

  const render = (width: number): string[] => {
    const theme = options.theme;
    const state = options.getState();
    const signature = thisSignature();
    if (
      cachedLines !== undefined &&
      cachedWidth === width &&
      cachedState === state &&
      cachedSignature === signature
    ) {
      return cachedLines;
    }
    const lines: string[] = [];

    // Lists pane
    const listsHeader =
      mode === "lists"
        ? theme.style("Lists", { fg: "accent", bold: true })
        : theme.fg("muted", "Lists");
    lines.push(truncateToWidth(`  ${listsHeader}`, width));

    if (state.lists.length === 0) {
      lines.push(
        truncateToWidth(`  ${theme.fg("dim", "No lists yet — press n to create one")}`, width),
      );
    } else {
      for (const [index, list] of state.lists.slice(0, MAX_LISTS).entries()) {
        const selected = mode === "lists" && index === listIndex;
        const isActive = list.id === state.activeListId;
        const counts = theme.fg(
          "dim",
          ` (${list.items.filter((i) => i.done).length}/${list.items.length})`,
        );
        const name = isActive ? `${theme.fg("success", "● ")}${list.name}` : list.name;
        if (selected) {
          lines.push(
            theme.style(
              truncateToWidth(
                `  ${theme.fg("accent", "→ ")}${theme.fg("accent", name)}${counts}`,
                width,
              ),
              { bg: "selectedBg" },
            ),
          );
        } else {
          lines.push(truncateToWidth(`  ${theme.fg("text", name)}${counts}`, width));
        }
      }
      if (state.lists.length > MAX_LISTS) {
        lines.push(
          truncateToWidth(
            `  ${theme.fg("dim", `... ${state.lists.length - MAX_LISTS} more`)}`,
            width,
          ),
        );
      }
    }

    lines.push("");

    // Items pane
    const activeListFor = activeList(state);
    const strictLabel =
      activeListFor === undefined ? "" : ` — Strict: ${activeListFor.strict ? "on" : "off"}`;
    const itemsTitle = `Items — ${activeListFor?.name ?? "(no list)"}${strictLabel}`;
    const itemsHeader = theme.style(itemsTitle, {
      fg: mode === "items" ? "accent" : "muted",
      bold: mode === "items",
    });
    lines.push(truncateToWidth(`  ${itemsHeader}`, width));

    if (activeListFor === undefined) {
      const hint =
        state.lists.length === 0
          ? "No lists yet — press n to create one"
          : "No active list — select one in the lists pane (enter)";
      lines.push(truncateToWidth(`  ${theme.fg("dim", hint)}`, width));
    } else if (activeListFor.items.length === 0) {
      lines.push(truncateToWidth(`  ${theme.fg("dim", "No items — press a to add")}`, width));
    } else {
      const view = buildView(activeListFor);
      const marker = view.marker;
      for (const [index, item] of view.ordered.slice(0, MAX_ITEMS).entries()) {
        const selected = mode === "items" && index === itemIndex;
        const prefix = selected ? theme.fg("accent", "→ ") : "  ";
        const blocker = readinessSuffix(item.done, at(view.readinessByIndex, index).blockers);
        const check = itemMarker(item, blocker !== "", marker?.index === index, theme);
        const gutter = at(view.gutter.byIndex, index);
        const title = item.done
          ? theme.style(item.title, { fg: "muted", strikethrough: true })
          : item.title;
        const row = truncateToWidth(`${prefix}${check}${gutter}${title}${blocker}`, width);
        lines.push(selected ? theme.style(row, { bg: "selectedBg" }) : row);
        if (item.description.length > 0) {
          // The overlay shows the full description; each source line becomes
          // its own row so no embedded newline reaches the renderer.
          const indent = itemIndent(view);
          for (const descriptionLine of item.description.split("\n")) {
            lines.push(truncateToWidth(`${indent}${theme.fg("dim", descriptionLine)}`, width));
          }
        }
      }
      if (activeListFor.items.length > MAX_ITEMS) {
        lines.push(
          truncateToWidth(
            `  ${theme.fg("dim", `... ${activeListFor.items.length - MAX_ITEMS} more`)}`,
            width,
          ),
        );
      }
    }

    // Input prompt / error line
    if (input !== null) {
      lines.push("");
      const prompt =
        input.kind === "newList"
          ? "New list name"
          : input.kind === "addItem"
            ? "Item title"
            : "Edit item title";
      lines.push(truncateToWidth(`  ${theme.fg("accent", `${prompt}:`)} ${input.buffer}▌`, width));
      lines.push(truncateToWidth(`  ${theme.fg("dim", "enter confirm · esc cancel")}`, width));
    } else if (error !== null && error !== "") {
      lines.push("");
      lines.push(truncateToWidth(`  ${theme.fg("warning", `! ${error}`)}`, width));
    } else if (notice !== null && notice !== "") {
      lines.push("");
      lines.push(truncateToWidth(`  ${theme.fg("success", `✓ ${notice}`)}`, width));
    }

    // Help
    lines.push("");
    const move = (options.vim?.enabled ?? false) ? "[↑↓←→/hjkl] move" : "[↑↓←→] move";
    const help =
      mode === "lists"
        ? `[tab] items · [n] new · [d] delete · [c] copy · [space] toggle · ${move} · [enter] active · [esc] close`
        : `[tab] lists · [a] add · [x] toggle · [e] edit · [r] remove · [m] next · [c] copy · ${move} · [esc] close`;
    lines.push(truncateToWidth(`  ${theme.fg("dim", help)}`, width));

    cachedWidth = width;
    cachedLines = lines;
    cachedState = state;
    cachedSignature = signature;
    return lines;
  };

  const invalidate = (): void => {
    cachedWidth = undefined;
    cachedLines = undefined;
    cachedState = undefined;
    cachedSignature = undefined;
  };

  /**
   * Fingerprint of the overlay's own mutable state, used as part of the
   * render-cache key. The state snapshot is compared by object identity:
   * the store is immutable, so any mutation produces a fresh snapshot.
   */
  const thisSignature = (): string => {
    const inputPart = input === null ? "" : `${input.kind}:${input.buffer}`;
    return `${mode}:${listIndex}:${itemIndex}:${error ?? ""}:${notice ?? ""}:${inputPart}`;
  };

  const activeList = (state: TrackerState): TodoList | undefined => {
    // The items pane previews the list under the cursor while browsing the
    // lists pane; in items mode it follows the explicitly active list (the
    // one committed with enter), so item edits always target the active list.
    if (mode === "lists") {
      return state.lists[listIndex];
    }
    return state.lists.find((list) => list.id === state.activeListId);
  };

  const copyText = (text: string, label: string): void => {
    void writeClipboard(text).then(
      () => {
        notice = `Copied ${label}`;
        options.requestRender();
      },
      (cause: unknown) => {
        error = `Copy failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        options.requestRender();
      },
    );
  };

  /**
   * Apply a router movement intent. Up/down move the cursor of the focused
   * pane; left/right switch panes, so h/l mirror Tab.
   */
  const applyNavigation = (intent: NavigationIntent, state: TrackerState): void => {
    if (intent.dir === "up" || intent.dir === "down") {
      const step = intent.dir === "down" ? 1 : -1;
      if (mode === "lists") {
        const count = state.lists.length;
        if (count > 0) listIndex = wrap(listIndex + step, count);
      } else {
        const list = activeList(state);
        const count = list !== undefined ? orderedItems(list).length : 0;
        if (count > 0) itemIndex = wrap(itemIndex + step, count);
      }
      return;
    }
    mode = intent.dir === "right" ? "items" : "lists";
    syncCursors();
  };

  const handleListsKey = (data: string, state: TrackerState): boolean => {
    const lists = state.lists;
    if (lists.length === 0) {
      if (data === "n") {
        input = { kind: "newList", buffer: "" };
        return true;
      }
      return false;
    }
    if (matchesKey(data, Key.up)) {
      listIndex = (listIndex - 1 + lists.length) % lists.length;
      return true;
    }
    if (matchesKey(data, Key.down)) {
      listIndex = (listIndex + 1) % lists.length;
      return true;
    }
    if (matchesKey(data, Key.right)) {
      mode = "items";
      syncCursors();
      return true;
    }
    const list = lists[listIndex];
    if (list === undefined) return false;
    if (matchesKey(data, Key.enter)) {
      void runAction({ type: "setActive", listId: list.id }, () => {
        mode = "items";
        itemIndex = 0;
      });
      return true;
    }
    if (data === "n") {
      input = { kind: "newList", buffer: "" };
      return true;
    }
    if (data === "d") {
      void runAction({ type: "deleteList", listId: list.id });
      return true;
    }
    if (data === "c") {
      copyText(list.name, `list "${list.name}"`);
      return true;
    }
    if (data === " " || matchesKey(data, Key.space)) {
      // Toggle the highlighted list: selecting another list makes it active,
      // toggling the already-active list deselects it (hiding the widget).
      const target = state.activeListId === list.id ? null : list.id;
      void runAction({ type: "setActive", listId: target });
      return true;
    }
    return false;
  };

  const handleItemsKey = (data: string, state: TrackerState): boolean => {
    const list = activeList(state);
    if (list === undefined) {
      if (data === "n") {
        input = { kind: "newList", buffer: "" };
        return true;
      }
      return false;
    }
    // The items pane renders in derived order, so the cursor indexes that
    // array and every action reads the item's own id.
    const items = orderedItems(list);
    if (matchesKey(data, Key.up)) {
      if (items.length > 0) itemIndex = (itemIndex - 1 + items.length) % items.length;
      return true;
    }
    if (matchesKey(data, Key.down)) {
      if (items.length > 0) itemIndex = (itemIndex + 1) % items.length;
      return true;
    }
    if (matchesKey(data, Key.left)) {
      mode = "lists";
      syncCursors();
      return true;
    }
    if (matchesKey(data, Key.enter) || data === "x") {
      const item = items[itemIndex];
      if (item === undefined) return true;
      void runAction({
        type: "updateItem",
        listId: list.id,
        itemId: formatItemId(item.id),
        patch: { done: !item.done },
      });
      return true;
    }
    if (data === "a") {
      input = { kind: "addItem", listId: list.id, buffer: "" };
      return true;
    }
    if (data === "e") {
      const item = items[itemIndex];
      if (item === undefined) return true;
      input = {
        kind: "editItem",
        listId: list.id,
        itemId: formatItemId(item.id),
        buffer: item.title,
      };
      return true;
    }
    if (data === "r") {
      const item = items[itemIndex];
      if (item === undefined) return true;
      void runAction({ type: "removeItem", listId: list.id, itemId: formatItemId(item.id) });
      return true;
    }
    if (data === "m") {
      const item = items[itemIndex];
      if (item === undefined) return true;
      void runAction({ type: "moveMarker", listId: list.id, itemId: formatItemId(item.id) });
      return true;
    }
    if (data === "n") {
      input = { kind: "newList", buffer: "" };
      return true;
    }
    if (data === "c") {
      const item = items[itemIndex];
      if (item === undefined) return true;
      copyText(`${formatItemId(item.id)} ${item.title}`, `item "${item.title}"`);
      return true;
    }
    return false;
  };

  const handleInputMode = (data: string): void => {
    const current = input;
    if (current === null) return;
    if (matchesKey(data, Key.escape)) {
      input = null;
      error = null;
    } else if (matchesKey(data, Key.enter)) {
      input = null;
      const action: TrackerUiAction =
        current.kind === "newList"
          ? { type: "createList", name: current.buffer }
          : current.kind === "addItem"
            ? { type: "addItem", listId: current.listId, title: current.buffer }
            : {
                type: "updateItem",
                listId: current.listId,
                itemId: current.itemId,
                patch: { title: current.buffer },
              };
      void runAction(action);
    } else if (matchesKey(data, Key.backspace)) {
      current.buffer = current.buffer.slice(0, -1);
    } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
      // Printable character (single UTF-16 code unit).
      current.buffer += data;
    }
    options.requestRender();
  };

  const runAction = async (action: TrackerUiAction, afterSuccess?: () => void): Promise<void> => {
    const actionError = await options.onAction(action);
    if (actionError !== null && actionError !== "") {
      error = actionError;
    } else {
      error = null;
      afterSuccess?.();
      syncCursors();
    }
    options.requestRender();
  };

  const syncCursors = (): void => {
    const state = options.getState();
    const lists = state.lists;
    listIndex = lists.length === 0 ? 0 : clamp(listIndex, 0, lists.length - 1);
    const list = activeList(state);
    const items = list?.items ?? [];
    itemIndex = items.length === 0 ? 0 : clamp(itemIndex, 0, items.length - 1);
  };

  return { render, invalidate, handleInput, handleMouse };
};
