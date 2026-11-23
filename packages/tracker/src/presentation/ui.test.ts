import { assert, it } from "@effect/vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { VimRouter } from "@ftrdotdev/pi-tui";
import { Effect } from "effect";
import { orderedItems } from "../core/deps.ts";
import { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import {
  makeTrackerOverlay,
  makeTrackerWidget,
  planWidgetItems,
  renderTrackerWidget,
  type TrackerOverlayHandle,
  type TrackerUiAction,
  type WidgetRow,
} from "./ui.ts";

/**
 * Identity theme: styles pass text through unchanged, so render output is
 * plain text that assertions can search. The overlay and widget only use
 * `fg`, `bold`, `strikethrough` and `style`, which this stub covers.
 */
const baseTheme = {
  fg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
  strikethrough: (text: string): string => text,
  style: (text: string): string => text,
};

const identityTheme = baseTheme as unknown as Theme;

/** A realistic two-list state: Work is the active list. */
const twoListState = (): TrackerState =>
  new TrackerState({
    lists: [
      new TodoList({
        id: 1,
        name: "Work",
        items: [
          new TodoItem({ title: "write plan", done: true }),
          new TodoItem({ title: "implement tracker", done: false }),
        ],
      }),
      new TodoList({
        id: 2,
        name: "Home",
        items: [new TodoItem({ title: "water plants", done: false })],
      }),
    ],
    activeListId: 1,
    nextListId: 3,
  });

/** Assert `text` does not contain `needle` (@effect/vitest lacks doesNotMatch). */
const notContain = (text: string, needle: string): void => {
  assert.equal(
    text.includes(needle),
    false,
    `expected text not to contain ${JSON.stringify(needle)}`,
  );
};

interface OverlayHarness {
  readonly overlay: TrackerOverlayHandle;
  readonly actions: TrackerUiAction[];
}

/** Build a real `VimRouter` service gated on `enabled`. */
const vimRouter = (enabled: boolean): VimRouter["Service"] =>
  Effect.runSync(Effect.service(VimRouter).pipe(Effect.provide(VimRouter.make(() => enabled))));

/**
 * Build an overlay over a scripted state. `onAction` mirrors the real
 * bridge's `set_active` handling (the only action the tests exercise), so
 * the snapshot passed to `getState` follows the same object-identity rules
 * as the live mirror in `src/index.ts`.
 */
const makeOverlay = (
  initial: TrackerState,
  vim?: { readonly router: VimRouter["Service"]; readonly enabled: boolean },
): OverlayHarness => {
  let current = initial;
  const actions: TrackerUiAction[] = [];
  const overlay = makeTrackerOverlay({
    getState: () => current,
    theme: identityTheme,
    requestRender: () => {},
    onAction: async (action) => {
      actions.push(action);
      if (action.type === "setActive") {
        current = new TrackerState({
          lists: current.lists,
          activeListId: action.listId,
          nextListId: current.nextListId,
        });
      }
      return null;
    },
    onClose: () => {},
    ...(vim === undefined ? {} : { vim }),
  });
  return { overlay, actions };
};

/** Flush the microtask queue so fire-and-forget `runAction` continuations land. */
const flushAsync = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// --------------------------------------------------------------------------
// Interactive overlay: items pane follows the focused list
// --------------------------------------------------------------------------

it("overlay renders a multi-line description as separate lines", () => {
  const list = new TodoList({
    id: 1,
    name: "Work",
    items: [
      new TodoItem({ id: 1, title: "multi", description: "first line\nsecond line", done: false }),
    ],
  });
  const h = makeOverlay(new TrackerState({ lists: [list], activeListId: 1, nextListId: 2 }));
  const lines = h.overlay.render(80);
  assert.equal(
    lines.some((line) => line.includes("\n")),
    false,
  );
  const text = lines.join("\n");
  assert.include(text, "first line");
  assert.include(text, "second line");
});

it("previews the focused list's items while navigating the lists pane", () => {
  const h = makeOverlay(twoListState());
  const text = () => h.overlay.render(80).join("\n");

  // The cursor starts on the active list (Work) and previews its items.
  assert.match(text(), /Items — Work/);
  assert.match(text(), /write plan/);

  // Moving the cursor to Home previews Home's items instead of the active
  // list's — the reported bug (items pane stuck on the active list).
  h.overlay.handleInput("\x1b[B");
  assert.match(text(), /Items — Home/);
  assert.match(text(), /water plants/);
  notContain(text(), "write plan");

  // And back.
  h.overlay.handleInput("\x1b[A");
  assert.match(text(), /Items — Work/);
  assert.match(text(), /write plan/);
});

it("enter commits the focused list as active and opens its items", async () => {
  const h = makeOverlay(twoListState());
  h.overlay.handleInput("\x1b[B"); // focus Home
  h.overlay.handleInput("\r"); // commit
  await flushAsync();

  assert.deepStrictEqual(h.actions, [{ type: "setActive", listId: 2 }]);
  const text = h.overlay.render(80).join("\n");
  assert.match(text, /Items — Home/);
  assert.match(text, /water plants/);
});

it("items pane follows the active list in items mode (preview is not a commit)", () => {
  const h = makeOverlay(twoListState());
  h.overlay.handleInput("\x1b[B"); // preview Home
  h.overlay.handleInput("\t"); // switch to items without committing
  const text = h.overlay.render(80).join("\n");

  // No enter was pressed, so the items pane still targets the active list.
  assert.match(text, /Items — Work/);
  assert.match(text, /write plan/);
});

// --------------------------------------------------------------------------
// Vim navigation (h/j/k/l) behind the vim toggle
// --------------------------------------------------------------------------

it("hjkl moves the list cursor and switches panes when vim is on", () => {
  const h = makeOverlay(twoListState(), { router: vimRouter(true), enabled: true });
  const text = () => h.overlay.render(80).join("\n");

  // j previews the next list; k returns to the previous one.
  h.overlay.handleInput("j");
  assert.match(text(), /Items — Home/);
  h.overlay.handleInput("k");
  assert.match(text(), /Items — Work/);

  // l opens the items pane; h returns to the lists pane.
  h.overlay.handleInput("l");
  assert.match(text(), /\[tab\] lists/);
  h.overlay.handleInput("h");
  assert.match(text(), /\[tab\] items/);
});

it("hjkl is inert when the vim toggle is off", () => {
  const h = makeOverlay(twoListState(), { router: vimRouter(false), enabled: false });
  const text = () => h.overlay.render(80).join("\n");

  h.overlay.handleInput("j");
  assert.match(text(), /Items — Work/);
  h.overlay.handleInput("l");
  assert.match(text(), /\[tab\] items/); // still lists mode
});

it("arrow left and right switch panes", () => {
  const h = makeOverlay(twoListState());
  const text = () => h.overlay.render(80).join("\n");

  h.overlay.handleInput("\x1b[C"); // right
  assert.match(text(), /\[tab\] lists/);
  h.overlay.handleInput("\x1b[D"); // left
  assert.match(text(), /\[tab\] items/);
});

it("help shows hjkl only when vim is on", () => {
  const off = makeOverlay(twoListState(), { router: vimRouter(false), enabled: false });
  const offText = off.overlay.render(200).join("\n");
  assert.match(offText, /\[↑↓←→\] move/);
  assert.equal(offText.includes("hjkl"), false);

  const on = makeOverlay(twoListState(), { router: vimRouter(true), enabled: true });
  assert.match(on.overlay.render(200).join("\n"), /\[↑↓←→\/hjkl\] move/);
});

// --------------------------------------------------------------------------
// Render caching (tui.md "Performance" / "Invalidation and Theme Changes")
// --------------------------------------------------------------------------

it("overlay caches render output and clears it on invalidate (theme change)", () => {
  const h = makeOverlay(twoListState());
  const first = h.overlay.render(80);

  // Same width, unchanged inputs: the exact cached lines are returned.
  assert.strictEqual(h.overlay.render(80), first);

  // Width change: recomputed.
  assert.notStrictEqual(h.overlay.render(120), first);

  // invalidate() (called by the TUI on theme changes) clears the cache.
  h.overlay.invalidate();
  assert.notStrictEqual(h.overlay.render(80), first);
});

it("overlay recomputes when the state snapshot changes", () => {
  const h = makeOverlay(twoListState());
  const first = h.overlay.render(80);

  // Space toggles the active list; the bridge swaps in a fresh snapshot.
  // Same width and overlay signature, but new state identity: recompute.
  h.overlay.handleInput(" ");
  assert.notStrictEqual(h.overlay.render(80), first);
});

it("overlay recomputes when the cursor moves", () => {
  const h = makeOverlay(twoListState());
  const first = h.overlay.render(80);

  h.overlay.handleInput("\x1b[B"); // listIndex changed → signature changed
  assert.notStrictEqual(h.overlay.render(80), first);
  assert.match(h.overlay.render(80).join("\n"), /Items — Home/);
});

// --------------------------------------------------------------------------
// Widget pane
// --------------------------------------------------------------------------

it("widget renders the active list's items", () => {
  const lines = renderTrackerWidget(twoListState(), identityTheme, 40);
  const text = lines.join("\n");
  assert.match(text, /Work \(1\/2\)/);
  assert.match(text, /write plan/);
  notContain(text, "water plants");
});

it("widget renders nothing when no list is active (bridge hides it)", () => {
  const state = new TrackerState({
    lists: twoListState().lists,
    activeListId: null,
    nextListId: twoListState().nextListId,
  });
  assert.deepStrictEqual(renderTrackerWidget(state, identityTheme, 40), []);
});

it("widget shows a dimmed description line truncated to the width", () => {
  const description = "x".repeat(120);
  const list = new TodoList({
    id: 1,
    name: "Work",
    items: [new TodoItem({ id: 1, title: "long item", description, done: false })],
  });
  const state = new TrackerState({ lists: [list], activeListId: 1, nextListId: 2 });
  const width = 40;
  const lines = renderTrackerWidget(state, identityTheme, width);
  const text = lines.join("\n");
  assert.include(text, "long item");
  notContain(text, description);
  const descriptionLine = lines.find((line) => line.includes("x"));
  assert.isDefined(descriptionLine);
  assert.isAtMost(visibleWidth(descriptionLine!), width);
});

it("widget collapses a multi-line description into one line", () => {
  const list = new TodoList({
    id: 1,
    name: "Work",
    items: [
      new TodoItem({ id: 1, title: "multi", description: "first line\nsecond line", done: false }),
    ],
  });
  const state = new TrackerState({ lists: [list], activeListId: 1, nextListId: 2 });
  const lines = renderTrackerWidget(state, identityTheme, 60);
  assert.equal(
    lines.some((line) => line.includes("\n")),
    false,
  );
  assert.include(lines.join("\n"), "first line second line");
});

it("widget survives the setWidget bridge wrapper (render/invalidate handed off by reference)", () => {
  // Mirrors the tracker bridge: `return { render: widget.render, invalidate: widget.invalidate }`.
  // pi calls render as a method of the wrapper; closure components carry no
  // `this`, so the hand-off is safe by construction (resume-crash regression).
  // oxlint-disable typescript/unbound-method -- intentional seam regression:
  // closure components must survive detached hand-off.
  const widget = makeTrackerWidget(twoListState(), identityTheme);
  const wrapper = { render: widget.render, invalidate: widget.invalidate };
  // oxlint-enable typescript/unbound-method
  const lines = wrapper.render(40);
  assert.match(lines.join("\n"), /Work \(1\/2\)/);
  wrapper.invalidate();
  assert.match(wrapper.render(40).join("\n"), /Work \(1\/2\)/);
  assert.deepStrictEqual(wrapper.render(40), lines);
});

// --------------------------------------------------------------------------
// Widget collapse planning (lists larger than the row budget)
// --------------------------------------------------------------------------

/** A list of `count` items; the first `done` items are done. */
const listOfCount = (count: number, done: number): TodoList =>
  new TodoList({
    id: 1,
    name: "Work",
    nextItemId: count + 1,
    items: Array.from(
      { length: count },
      (_, index) => new TodoItem({ id: index + 1, title: `item ${index + 1}`, done: index < done }),
    ),
  });

/**
 * A list whose item `i + 1` has ids `1..n`, dependency set `deps[i]`, and is
 * done when `i` is in `done`.
 */
const listWithDeps = (
  deps: ReadonlyArray<readonly string[]>,
  done: readonly number[] = [],
): TodoList =>
  new TodoList({
    id: 1,
    name: "Work",
    nextItemId: deps.length + 1,
    items: deps.map(
      (itemDeps, index) =>
        new TodoItem({
          id: index + 1,
          title: `item ${index + 1}`,
          done: done.includes(index),
          deps: itemDeps,
        }),
    ),
  });

const stateWith = (list: TodoList): TrackerState =>
  new TrackerState({ lists: [list], activeListId: list.id, nextListId: 2 });

const shownIndexes = (rows: readonly WidgetRow[]): number[] =>
  rows.flatMap((row) => (row.kind === "item" ? [row.index] : []));

const ellipsisCount = (rows: readonly WidgetRow[]): number =>
  rows.filter((row) => row.kind === "ellipsis").length;

it("planner returns every item with no ellipsis when the list fits", () => {
  const plan = planWidgetItems(listOfCount(3, 1), 12);
  assert.deepStrictEqual(shownIndexes(plan), [0, 1, 2]);
  assert.strictEqual(ellipsisCount(plan), 0);
});

it("planner keeps the first item, the current item, and the last item inside the budget", () => {
  // The first 12 items are done, so item 13 (index 12) is current.
  const plan = planWidgetItems(listOfCount(30, 12), 12);
  const shown = shownIndexes(plan);

  assert.isAtMost(plan.length, 12);
  assert.include(shown, 0);
  assert.include(shown, 12);
  assert.include(shown, 29);
  // The window leaves a hidden gap on each side of itself.
  assert.strictEqual(ellipsisCount(plan), 2);
});

it("planner omits the leading ellipsis when the window touches the first item", () => {
  // Nothing is done, so item 1 (index 0) is current and the window starts there.
  const plan = planWidgetItems(listOfCount(30, 0), 12);
  const shown = shownIndexes(plan);

  assert.deepStrictEqual(shown.slice(0, 2), [0, 1]);
  assert.include(shown, 29);
  assert.strictEqual(ellipsisCount(plan), 1);
});

it("planner follows the current item as work progresses", () => {
  const early = planWidgetItems(listOfCount(40, 3), 12);
  const late = planWidgetItems(listOfCount(40, 35), 12);

  assert.include(shownIndexes(early), 3);
  assert.include(shownIndexes(late), 35);
  // The window moves with the current item, so each plan hides the other's
  // current position.
  assert.equal(shownIndexes(early).includes(35), false);
  assert.equal(shownIndexes(late).includes(3), false);
});

it("planner anchors the last item when every item is done", () => {
  const plan = planWidgetItems(listOfCount(30, 30), 12);
  assert.include(shownIndexes(plan), 0);
  assert.include(shownIndexes(plan), 29);
  assert.isAtMost(plan.length, 12);
});

it("planner emits an ellipsis between rendered items only when items are hidden", () => {
  // Property: each gap between consecutive rendered items is at least two
  // indexes wide, and every such gap has exactly one ellipsis row.
  for (const done of [0, 5, 17, 29]) {
    const plan = planWidgetItems(listOfCount(30, done), 12);
    const shown = shownIndexes(plan);
    let expectedEllipses = 0;
    for (let i = 1; i < shown.length; i += 1) {
      if (shown[i]! > shown[i - 1]! + 1) expectedEllipses += 1;
    }
    assert.strictEqual(ellipsisCount(plan), expectedEllipses, `done=${done}`);
  }
});

it("widget renders a vertical ellipsis and hides collapsed items", () => {
  const list = listOfCount(30, 5);
  const text = renderTrackerWidget(stateWith(list), identityTheme, 60).join("\n");

  assert.match(text, /⋮/);
  // The rendered item rows stay within the budget instead of printing all 30.
  const itemLines = text.split("\n").filter((line) => /item \d+/.test(line));
  assert.isAtMost(itemLines.length, 12);
});

// --------------------------------------------------------------------------
// Current item marker
// --------------------------------------------------------------------------

it("marks the current item (first not-done) with a filled circle", () => {
  // Item 1 is done, so item 2 is the current item.
  const text = renderTrackerWidget(stateWith(listOfCount(4, 1)), identityTheme, 40).join("\n");

  assert.match(text, /● item 2/);
  assert.match(text, /○ item 3/);
  assert.match(text, /✓ item 1/);
  // Only the current item carries the filled circle.
  assert.equal(text.includes("● item 1"), false);
  assert.equal(text.includes("● item 3"), false);
});

it("marks no item as current when every item is done", () => {
  const text = renderTrackerWidget(stateWith(listOfCount(3, 3)), identityTheme, 40).join("\n");
  assert.equal(text.includes("●"), false);
});

// --------------------------------------------------------------------------
// Readiness markers and derived order
// --------------------------------------------------------------------------

it("marks the first ready item as current, not the first open item", () => {
  // Item 1 is done; item 2 waits for item 3, so item 2 is blocked and item 3
  // is the first ready item.
  const text = renderTrackerWidget(
    stateWith(listWithDeps([[], ["Work:3"], []], [0])),
    identityTheme,
    40,
  ).join("\n");

  assert.match(text, /● item 3/);
  assert.match(text, /⊘ item 2/);
  assert.match(text, /✓ item 1/);
});

it("renders a blocked item with the blocked glyph", () => {
  const text = renderTrackerWidget(
    stateWith(listWithDeps([[], ["Work:1"]])),
    identityTheme,
    40,
  ).join("\n");

  assert.match(text, /⊘ item 2/);
});

it("starts every item text at the same column, whatever the marker", () => {
  // Item 1 is done, item 2 waits for item 4 (blocked), items 3 and 4 are ready.
  const text = renderTrackerWidget(
    stateWith(listWithDeps([[], ["Work:4"], [], []], [0])),
    identityTheme,
    40,
  ).join("\n");

  const lines = text.split("\n").filter((line) => /item \d+/.test(line));
  const columns = lines.map((line) => visibleWidth(line.slice(0, line.indexOf("item"))));

  // Every marker state is on screen: done, current ready, other ready, blocked.
  assert.isAtLeast(lines.length, 4);
  assert.match(text, /✓ item 1/);
  assert.match(text, /● item 3/);
  assert.match(text, /○ item 4/);
  assert.match(text, /⊘ item 2/);
  // Every marker is padded to the same two columns, so the text column is
  // flush even for the blocked rows.
  assert.strictEqual(new Set(columns).size, 1);
});

it("renders items in dependency order, not stored order", () => {
  // Item 1 waits for item 2, so item 2 renders first.
  const text = renderTrackerWidget(
    stateWith(listWithDeps([["Work:2"], []])),
    identityTheme,
    40,
  ).join("\n");

  assert.isBelow(text.indexOf("item 2"), text.indexOf("item 1"));
});

it("a dependency-free list renders exactly as before", () => {
  const text = renderTrackerWidget(stateWith(listOfCount(3, 1)), identityTheme, 40).join("\n");

  assert.match(text, /✓ item 1/);
  assert.match(text, /● item 2/);
  assert.match(text, /○ item 3/);
  notContain(text, "⊘");
});

it("planner anchors on the first ready item, not the first open item", () => {
  // Item 1 is done; item 2 waits for item 30. The first open item is item 2
  // and the first ready item is item 3.
  const list = new TodoList({
    id: 1,
    name: "Work",
    nextItemId: 31,
    items: Array.from(
      { length: 30 },
      (_, index) =>
        new TodoItem({
          id: index + 1,
          title: `item ${index + 1}`,
          done: index === 0,
          deps: index === 1 ? ["Work:30"] : [],
        }),
    ),
  });
  // Item 2 sits last in the derived order, after everything it waits for.
  const ordered = { name: list.name, items: orderedItems(list) };

  // A one-row budget shows the anchor alone, so the shown index is the window
  // centre: position 1 is item 3, the first ready item.
  assert.deepStrictEqual(shownIndexes(planWidgetItems(ordered, 1)), [1]);
});

it("annotates a blocked item in the overlay items pane", () => {
  const h = makeOverlay(stateWith(listWithDeps([[], ["Work:1"]])));

  const text = h.overlay.render(80).join("\n");

  assert.match(text, /item 2/);
  assert.match(text, /\(blocked by #Work:1\)/);
});

it("annotates a done item whose dependency is open again in the overlay", () => {
  // Item 2 is done while item 1, which it waits for, is open: the state a
  // reopen or a dependency edit produces. The row is not "blocked", so it
  // says what it waits on.
  const h = makeOverlay(stateWith(listWithDeps([[], ["Work:1"]], [1])));

  const text = h.overlay.render(80).join("\n");

  assert.match(text, /item 2/);
  assert.match(text, /\(waiting on #Work:1\)/);
  notContain(text, "blocked by");
});

it("paints the selected overlay row with the selection background", () => {
  // Marker theme: `style()` records the background token so the test can see
  // the selection paint without a real terminal theme.
  const markerTheme = {
    ...baseTheme,
    style: (text: string, options: { bg?: string }) =>
      options.bg === undefined ? text : `[${options.bg}]${text}[/${options.bg}]`,
  } as unknown as Theme;
  const overlay = makeTrackerOverlay({
    getState: () => twoListState(),
    theme: markerTheme,
    requestRender: () => {},
    onAction: async () => null,
    onClose: () => {},
  });
  // The lists pane opens with the first list selected, so its row carries the
  // background and unselected rows do not.
  const lines = overlay.render(80);
  assert.strictEqual(lines.filter((line) => line.includes("[selectedBg]")).length, 1);
});

/** Overlay with a recording clipboard, so copy tests never touch the OS. */
const makeCopyOverlay = (): { overlay: TrackerOverlayHandle; copied: string[] } => {
  const copied: string[] = [];
  const overlay = makeTrackerOverlay({
    getState: () => twoListState(),
    theme: identityTheme,
    requestRender: () => {},
    onAction: async () => null,
    onClose: () => {},
    copyText: async (text) => {
      copied.push(text);
    },
  });
  return { overlay, copied };
};

it("copies the selected list and reports it (c in the lists pane)", async () => {
  const { overlay, copied } = makeCopyOverlay();
  overlay.handleInput("c");
  await flushAsync();
  assert.deepStrictEqual(copied, ["Work"]);
  assert.ok(overlay.render(80).some((line) => line.includes("Copied")));
});

it("copies the selected item reference and text (c in the items pane)", async () => {
  const { overlay, copied } = makeCopyOverlay();
  overlay.handleInput("\t"); // switch to the items pane
  overlay.handleInput("c");
  await flushAsync();
  assert.strictEqual(copied.length, 1);
  assert.match(copied[0]!, /^Work:\d+ /);
});

it("moves the selection on wheel events", () => {
  const h = makeOverlay(twoListState());
  assert.ok(h.overlay.render(80).join("\n").includes("→ ● Work"));
  h.overlay.handleMouse({
    type: "wheel",
    wheelDelta: 1,
  } as Parameters<TrackerOverlayHandle["handleMouse"]>[0]);
  assert.ok(h.overlay.render(80).join("\n").includes("→ Home"));
});
