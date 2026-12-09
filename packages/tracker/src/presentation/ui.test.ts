/* oxlint-disable effecttsgo/async-function -- these tests drive a promise-shaped host double, so they keep the async form */
import { assert, it, vi } from "@effect/vitest";
import { jsonText, themeDouble } from "@ftrdotdev/pi-test-kit";
import { visibleWidth } from "@earendil-works/pi-tui";
import { VimRouter } from "@ftrdotdev/pi-tui";
import { Array as EffectArray, Effect, Option, String as EffectString } from "effect";
import { orderedItems } from "../core/deps.ts";
import { at } from "../core/at.ts";
import { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import { buildView } from "../core/view.ts";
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
 * plain text that assertions can search.
 */
const identityTheme = themeDouble();

/** A realistic two-list state: Work is the active list. */
const twoListState = (): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        items: [
          TodoItem.make({ title: "write plan", done: true }),
          TodoItem.make({ title: "implement tracker", done: false }),
        ],
      }),
      TodoList.make({
        id: 2,
        name: "Home",
        items: [TodoItem.make({ title: "water plants", done: false })],
      }),
    ],
    activeListId: 1,
    nextListId: 3,
  });

/** Assert `text` does not contain `needle` (@effect/vitest lacks doesNotMatch). */
const notContain = (text: string, needle: string): void => {
  assert.equal(
    EffectString.includes(text, needle),
    false,
    `expected text not to contain ${jsonText(needle)}`,
  );
};

interface OverlayHarness {
  readonly overlay: TrackerOverlayHandle;
  readonly actions: TrackerUiAction[];
}

/** Build a real `VimRouter` service gated on `enabled`. */
const vimRouter = (enabled: boolean): VimRouter["Service"] =>
  Effect.service(VimRouter).pipe(Effect.provide(VimRouter.layer(() => enabled)), Effect.runSync);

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
        current = TrackerState.make({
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

// --------------------------------------------------------------------------
// Interactive overlay: items pane follows the focused list
// --------------------------------------------------------------------------

it("overlay renders a multi-line description as separate lines", () => {
  const list = TodoList.make({
    id: 1,
    name: "Work",
    items: [
      TodoItem.make({ id: 1, title: "multi", description: "first line\nsecond line", done: false }),
    ],
  });
  const h = makeOverlay(TrackerState.make({ lists: [list], activeListId: 1, nextListId: 2 }));
  const lines = h.overlay.render(80);
  assert.equal(
    EffectArray.some(lines, (line) => EffectString.includes(line, "\n")),
    false,
  );
  const text = EffectArray.join(lines, "\n");
  assert.include(text, "first line");
  assert.include(text, "second line");
});

it("previews the focused list's items while navigating the lists pane", () => {
  const h = makeOverlay(twoListState());
  const text = () => EffectArray.join(h.overlay.render(80), "\n");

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

  await vi.waitFor(() => {
    assert.deepStrictEqual(h.actions, [{ type: "setActive", listId: 2 }]);
  });
  const text = EffectArray.join(h.overlay.render(80), "\n");
  assert.match(text, /Items — Home/);
  assert.match(text, /water plants/);
});

it("items pane follows the active list in items mode (preview is not a commit)", () => {
  const h = makeOverlay(twoListState());
  h.overlay.handleInput("\x1b[B"); // preview Home
  h.overlay.handleInput("\t"); // switch to items without committing
  const text = EffectArray.join(h.overlay.render(80), "\n");

  // No enter was pressed, so the items pane still targets the active list.
  assert.match(text, /Items — Work/);
  assert.match(text, /write plan/);
});

// --------------------------------------------------------------------------
// Vim navigation (h/j/k/l) behind the vim toggle
// --------------------------------------------------------------------------

it("hjkl moves the list cursor and switches panes when vim is on", () => {
  const h = makeOverlay(twoListState(), { router: vimRouter(true), enabled: true });
  const text = () => EffectArray.join(h.overlay.render(80), "\n");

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
  const text = () => EffectArray.join(h.overlay.render(80), "\n");

  h.overlay.handleInput("j");
  assert.match(text(), /Items — Work/);
  h.overlay.handleInput("l");
  assert.match(text(), /\[tab\] items/); // still lists mode
});

it("arrow left and right switch panes", () => {
  const h = makeOverlay(twoListState());
  const text = () => EffectArray.join(h.overlay.render(80), "\n");

  h.overlay.handleInput("\x1b[C"); // right
  assert.match(text(), /\[tab\] lists/);
  h.overlay.handleInput("\x1b[D"); // left
  assert.match(text(), /\[tab\] items/);
});

it("help shows hjkl only when vim is on", () => {
  const off = makeOverlay(twoListState(), { router: vimRouter(false), enabled: false });
  const offText = EffectArray.join(off.overlay.render(200), "\n");
  assert.match(offText, /\[↑↓←→\] move/);
  assert.equal(EffectString.includes(offText, "hjkl"), false);

  const on = makeOverlay(twoListState(), { router: vimRouter(true), enabled: true });
  assert.match(EffectArray.join(on.overlay.render(200), "\n"), /\[↑↓←→\/hjkl\] move/);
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
  assert.match(EffectArray.join(h.overlay.render(80), "\n"), /Items — Home/);
});

// --------------------------------------------------------------------------
// The next marker in the overlay
// --------------------------------------------------------------------------

it("emits a moveMarker action when m is pressed on the selected row", async () => {
  const h = makeOverlay(stateWith(listWithDeps([[], []])));
  h.overlay.handleInput("\t"); // items pane
  h.overlay.handleInput("\x1b[B"); // cursor to item 2

  h.overlay.handleInput("m");

  await vi.waitFor(() => {
    assert.deepStrictEqual(h.actions, [{ type: "moveMarker", listId: 1, itemId: "#2" }]);
  });
});

it("shows the list's strict mode in the header", () => {
  const strict = makeOverlay(stateWith(listWithDeps([[], []], [], { strict: true })));
  const soft = makeOverlay(stateWith(listWithDeps([[], []])));

  assert.match(EffectArray.join(strict.overlay.render(80), "\n"), /Strict: on/);
  assert.match(EffectArray.join(soft.overlay.render(80), "\n"), /Strict: off/);
});

it("shows an error returned by onAction in its error line", async () => {
  const actions: TrackerUiAction[] = [];
  const overlay = makeTrackerOverlay({
    getState: () => stateWith(listWithDeps([[], []])),
    theme: identityTheme,
    requestRender: () => {},
    onAction: async (action) => {
      actions.push(action);
      return "#2 is outside the active group (‹1›: #1). Finish #1 first.";
    },
    onClose: () => {},
  });
  overlay.handleInput("\t");
  overlay.handleInput("\x1b[B");

  overlay.handleInput("m");

  await vi.waitFor(() => {
    assert.match(EffectArray.join(overlay.render(80), "\n"), /outside the active group/);
  });
  assert.deepStrictEqual(actions, [{ type: "moveMarker", listId: 1, itemId: "#2" }]);
});

it("keeps the cursor positional while the marker is authoritative", () => {
  // The marker is item 3; the cursor starts on item 1.
  const list = listWithDeps([[], [], []], [], { markerId: 3 });
  const overlay = makeOverlay(stateWith(list)).overlay;
  overlay.handleInput("\t"); // items pane, cursor stays on item 1
  const text = EffectArray.join(overlay.render(80), "\n");

  const cursorRow = Option.getOrUndefined(
    EffectArray.findFirst(EffectString.split(text, "\n"), (line) =>
      EffectString.includes(line, "item 1"),
    ),
  );
  const markerRow = Option.getOrUndefined(
    EffectArray.findFirst(EffectString.split(text, "\n"), (line) =>
      EffectString.includes(line, "item 3"),
    ),
  );

  assert.match(cursorRow ?? "", /→/);
  assert.match(markerRow ?? "", /●/);
});

// --------------------------------------------------------------------------
// Widget pane
// --------------------------------------------------------------------------

it("widget renders the active list's items", () => {
  const lines = renderTrackerWidget(twoListState(), identityTheme, 40);
  const text = EffectArray.join(lines, "\n");
  assert.match(text, /Work \(1\/2\)/);
  assert.match(text, /write plan/);
  notContain(text, "water plants");
});

it("widget renders nothing when no list is active (bridge hides it)", () => {
  const state = TrackerState.make({
    lists: twoListState().lists,
    activeListId: null,
    nextListId: twoListState().nextListId,
  });
  assert.deepStrictEqual(renderTrackerWidget(state, identityTheme, 40), []);
});

it("widget shows a dimmed description line truncated to the width", () => {
  const description = EffectString.repeat("x", 120);
  const list = TodoList.make({
    id: 1,
    name: "Work",
    items: [TodoItem.make({ id: 1, title: "long item", description, done: false })],
  });
  const state = TrackerState.make({ lists: [list], activeListId: 1, nextListId: 2 });
  const width = 40;
  const lines = renderTrackerWidget(state, identityTheme, width);
  const text = EffectArray.join(lines, "\n");
  assert.include(text, "long item");
  notContain(text, description);
  const descriptionLine = Option.getOrUndefined(
    EffectArray.findFirst(lines, (line) => EffectString.includes(line, "x")),
  );
  assert.isDefined(descriptionLine);
  assert.isAtMost(visibleWidth(descriptionLine!), width);
});

it("widget collapses a multi-line description into one line", () => {
  const list = TodoList.make({
    id: 1,
    name: "Work",
    items: [
      TodoItem.make({ id: 1, title: "multi", description: "first line\nsecond line", done: false }),
    ],
  });
  const state = TrackerState.make({ lists: [list], activeListId: 1, nextListId: 2 });
  const lines = renderTrackerWidget(state, identityTheme, 60);
  assert.equal(
    EffectArray.some(lines, (line) => EffectString.includes(line, "\n")),
    false,
  );
  assert.include(EffectArray.join(lines, "\n"), "first line second line");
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
  assert.match(EffectArray.join(lines, "\n"), /Work \(1\/2\)/);
  wrapper.invalidate();
  assert.match(EffectArray.join(wrapper.render(40), "\n"), /Work \(1\/2\)/);
  assert.deepStrictEqual(wrapper.render(40), lines);
});

// --------------------------------------------------------------------------
// Widget collapse planning (lists larger than the row budget)
// --------------------------------------------------------------------------

/** A list of `count` items; the first `done` items are done. */
const listOfCount = (count: number, done: number): TodoList =>
  TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: count + 1,
    items: Array.from({ length: count }, (_, index) =>
      TodoItem.make({ id: index + 1, title: `item ${index + 1}`, done: index < done }),
    ),
  });

/**
 * A list whose item `i + 1` has ids `1..n`, dependency set `deps[i]`, and is
 * done when `i` is in `done`.
 */
const listWithDeps = (
  deps: ReadonlyArray<readonly string[]>,
  done: readonly number[] = [],
  options: {
    readonly markerId?: number | null;
    readonly groups?: ReadonlyArray<readonly string[]>;
    readonly strict?: boolean;
  } = {},
): TodoList =>
  TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: deps.length + 1,
    markerId: options.markerId ?? null,
    strict: options.strict ?? false,
    items: EffectArray.map(deps, (itemDeps, index) =>
      TodoItem.make({
        id: index + 1,
        title: `item ${index + 1}`,
        done: done.includes(index),
        deps: itemDeps,
        groups: options.groups?.[index] ?? [],
      }),
    ),
  });

/** A copy of `list` with the given stored marker. */
const listWithMarker = (list: TodoList, markerId: number): TodoList =>
  TodoList.make({
    id: list.id,
    name: list.name,
    nextItemId: list.nextItemId,
    markerId,
    items: list.items,
  });

const stateWith = (list: TodoList): TrackerState =>
  TrackerState.make({ lists: [list], activeListId: list.id, nextListId: 2 });

const shownIndexes = (rows: readonly WidgetRow[]): number[] =>
  EffectArray.flatMap(rows, (row) => (row.kind === "item" ? [row.index] : []));

const ellipsisCount = (rows: readonly WidgetRow[]): number =>
  EffectArray.filter(rows, (row) => row.kind === "ellipsis").length;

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
  const text = EffectArray.join(renderTrackerWidget(stateWith(list), identityTheme, 60), "\n");

  assert.match(text, /⋮/);
  // The rendered item rows stay within the budget instead of printing all 30.
  const itemLines = EffectArray.filter(EffectString.split(text, "\n"), (line) =>
    /item \d+/.test(line),
  );
  assert.isAtMost(itemLines.length, 12);
});

// --------------------------------------------------------------------------
// Current item marker
// --------------------------------------------------------------------------

it("marks the current item (first not-done) with a filled circle", () => {
  // Item 1 is done, so item 2 is the current item.
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listOfCount(4, 1)), identityTheme, 40),
    "\n",
  );

  assert.match(text, /● item 2/);
  assert.match(text, /○ item 3/);
  assert.match(text, /✓ item 1/);
  // Only the current item carries the filled circle.
  assert.equal(EffectString.includes(text, "● item 1"), false);
  assert.equal(EffectString.includes(text, "● item 3"), false);
});

it("marks no item as current when every item is done", () => {
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listOfCount(3, 3)), identityTheme, 40),
    "\n",
  );
  assert.equal(EffectString.includes(text, "●"), false);
});

it("marks the effective marker when it differs from the first ready item", () => {
  // Item 1 is ready but item 2 is the stored choice, so the filled circle sits
  // on item 2 and item 1 stays a plain ready row.
  const list = TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: 3,
    markerId: 2,
    items: [
      TodoItem.make({ id: 1, title: "item 1", done: false }),
      TodoItem.make({ id: 2, title: "item 2", done: false }),
    ],
  });

  const text = EffectArray.join(renderTrackerWidget(stateWith(list), identityTheme, 40), "\n");

  assert.match(text, /● item 2/);
  assert.match(text, /○ item 1/);
  assert.equal(EffectString.includes(text, "● item 1"), false);
});

it("distinguishes a set marker from an auto one", () => {
  const chosen = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], []], [], { markerId: 2 })), identityTheme, 40),
    "\n",
  );
  const auto = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], []])), identityTheme, 40),
    "\n",
  );

  assert.match(chosen, /\(set\)/);
  assert.match(auto, /\(auto\)/);
  assert.notStrictEqual(chosen, auto);
});

// --------------------------------------------------------------------------
// Group tags
// --------------------------------------------------------------------------

/** Two chains joined by one group edge: one component of four items. */
const joinedList = (): TodoList =>
  listWithDeps([[], ["Work:1"], [], ["Work:3"]], [], {
    groups: [[], ["Work:3"], [], ["Work:2"]],
  });

it("collects the group's members in a rounded gutter", () => {
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(joinedList()), identityTheme, 40),
    "\n",
  );

  // One component, so both members carry the same ordinal; the bar sits
  // between the state glyph and the title.
  assert.match(text, /╭1 item 2/);
  assert.match(text, /╰1 item 4/);
  // The widget carries the group in the gutter, not in the `‹n›` tag.
  assert.equal(EffectString.includes(text, "‹"), false);
});

it("leaves a row outside the group out of the bar", () => {
  const lines = renderTrackerWidget(stateWith(joinedList()), identityTheme, 40);
  const outsider = EffectArray.findFirst(lines, (line) => EffectString.includes(line, "item 1"));
  const row = Option.getOrThrow(outsider);

  assert.equal(EffectString.includes(row, "╭"), false);
  assert.equal(EffectString.includes(row, "╰"), false);
  assert.equal(EffectString.includes(row, "│1"), false);
});

it("omits the gutter for a list without a group edge", () => {
  // A plain dependency-only list renders exactly as it did before groups.
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], ["Work:1"]])), identityTheme, 40),
    "\n",
  );

  assert.equal(EffectString.includes(text, "‹"), false);
  // A gutter always puts a digit right after its bar or corner; the box border does not.
  assert.equal(/[╭╰│]\d/.test(text), false);
});

it("the gutter's ordinal agrees with the view's component ordinal", () => {
  const list = joinedList();
  const view = buildView(list);
  const text = EffectArray.join(renderTrackerWidget(stateWith(list), identityTheme, 40), "\n");

  const ordinal = at(view.componentByIndex, 1);
  assert.match(text, new RegExp(`╭${ordinal} item 2`));
});

it("keeps the widget window centred on the marker", () => {
  // The stored marker sits in the middle of a list too long to show at once.
  const list = listWithMarker(listOfCount(30, 0), 15);
  const view = buildView(list);

  const plan = planWidgetItems({ name: list.name, items: view.ordered }, 12, view.marker?.index);

  assert.include(shownIndexes(plan), view.marker!.index);
  assert.isAtMost(plan.length, 12);
  assert.strictEqual(ellipsisCount(plan), 2);
});

// --------------------------------------------------------------------------
// Readiness markers and derived order
// --------------------------------------------------------------------------

it("marks the first ready item as current, not the first open item", () => {
  // Item 1 is done; item 2 waits for item 3, so item 2 is blocked and item 3
  // is the first ready item.
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], ["Work:3"], []], [0])), identityTheme, 40),
    "\n",
  );

  assert.match(text, /● item 3/);
  assert.match(text, /⊘ item 2/);
  assert.match(text, /✓ item 1/);
});

it("renders a blocked item with the blocked glyph", () => {
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], ["Work:1"]])), identityTheme, 40),
    "\n",
  );

  assert.match(text, /⊘ item 2/);
});

it("starts every item text at the same column, whatever the marker", () => {
  // Item 1 is done, item 2 waits for item 4 (blocked), items 3 and 4 are ready.
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([[], ["Work:4"], [], []], [0])), identityTheme, 40),
    "\n",
  );

  const lines = EffectArray.filter(EffectString.split(text, "\n"), (line) => /item \d+/.test(line));
  const columns = EffectArray.map(lines, (line) =>
    visibleWidth(
      EffectString.slice(line, 0, Option.getOrThrow(EffectString.indexOf(line, "item"))),
    ),
  );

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
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listWithDeps([["Work:2"], []])), identityTheme, 40),
    "\n",
  );

  assert.isBelow(
    Option.getOrThrow(EffectString.indexOf(text, "item 2")),
    Option.getOrThrow(EffectString.indexOf(text, "item 1")),
  );
});

it("a dependency-free list renders exactly as before", () => {
  const text = EffectArray.join(
    renderTrackerWidget(stateWith(listOfCount(3, 1)), identityTheme, 40),
    "\n",
  );

  assert.match(text, /✓ item 1/);
  assert.match(text, /● item 2/);
  assert.match(text, /○ item 3/);
  notContain(text, "⊘");
});

it("planner anchors on the first ready item, not the first open item", () => {
  // Item 1 is done; item 2 waits for item 30. The first open item is item 2
  // and the first ready item is item 3.
  const list = TodoList.make({
    id: 1,
    name: "Work",
    nextItemId: 31,
    items: Array.from({ length: 30 }, (_, index) =>
      TodoItem.make({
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

  const text = EffectArray.join(h.overlay.render(80), "\n");

  assert.match(text, /item 2/);
  assert.match(text, /\(blocked by #1\)/);
});

it("annotates a done item whose dependency is open again in the overlay", () => {
  // Item 2 is done while item 1, which it waits for, is open: the state a
  // reopen or a dependency edit produces. The row is not "blocked", so it
  // says what it waits on.
  const h = makeOverlay(stateWith(listWithDeps([[], ["Work:1"]], [1])));

  const text = EffectArray.join(h.overlay.render(80), "\n");

  assert.match(text, /item 2/);
  assert.match(text, /\(waiting on #1\)/);
  notContain(text, "blocked by");
});

it("paints the selected overlay row with the selection background", () => {
  // Marker theme: `style()` records the background token so the test can see
  // the selection paint without a real terminal theme.
  const markerTheme = themeDouble({
    style: (text, options) => {
      // Only a background token is marked; a concrete terminal color is not.
      const bg = typeof options.bg === "string" ? options.bg : undefined;
      return bg === undefined ? text : `[${bg}]${text}[/${bg}]`;
    },
  });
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
  assert.strictEqual(
    EffectArray.filter(lines, (line) => EffectString.includes(line, "[selectedBg]")).length,
    1,
  );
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
  await vi.waitFor(() => {
    assert.deepStrictEqual(copied, ["Work"]);
  });
  assert.ok(EffectArray.some(overlay.render(80), (line) => EffectString.includes(line, "Copied")));
});

it("copies the selected item reference and text (c in the items pane)", async () => {
  const { overlay, copied } = makeCopyOverlay();
  overlay.handleInput("\t"); // switch to the items pane
  overlay.handleInput("c");
  await vi.waitFor(() => {
    assert.strictEqual(copied.length, 1);
    assert.match(copied[0]!, /^#\d+ /);
  });
});

it("moves the selection on wheel events", () => {
  const h = makeOverlay(twoListState());
  assert.ok(EffectString.includes(EffectArray.join(h.overlay.render(80), "\n"), "→ ● Work"));
  h.overlay.handleMouse({
    type: "wheel",
    wheelDelta: 1,
  } as Parameters<TrackerOverlayHandle["handleMouse"]>[0]);
  assert.ok(EffectString.includes(EffectArray.join(h.overlay.render(80), "\n"), "→ Home"));
});

// --------------------------------------------------------------------------
// Group gutter
// --------------------------------------------------------------------------

/** A list with one group {1, 3}, an ungrouped row 2, and a description on 3. */
const gutterState = (): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        items: [
          TodoItem.make({ id: 1, title: "design", done: false, groups: ["Work:3"] }),
          TodoItem.make({ id: 2, title: "spare", done: false }),
          TodoItem.make({
            id: 3,
            title: "plan",
            done: false,
            groups: ["Work:1"],
            description: "the longer detail",
          }),
        ],
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });

it("widget collects a group's members in a rounded gutter", () => {
  const lines = renderTrackerWidget(gutterState(), identityTheme, 60);
  const text = EffectArray.join(lines, "\n");

  assert.match(text, /╭1 design/);
  assert.match(text, /╰1 plan/);
  // The widget carries the group in the gutter, not in the `‹n›` tag.
  notContain(text, "‹1›");
});

it("widget leaves a row that is not a group member outside the bar", () => {
  const lines = renderTrackerWidget(gutterState(), identityTheme, 60);
  const spare = Option.getOrThrow(
    EffectArray.findFirst(lines, (line) => EffectString.includes(line, "spare")),
  );

  assert.equal(EffectString.includes(spare, "╭"), false);
  assert.equal(EffectString.includes(spare, "╰"), false);
  assert.equal(EffectString.includes(spare, "│1"), false);
});

it("widget indents a grouped row's description past the gutter", () => {
  const lines = renderTrackerWidget(gutterState(), identityTheme, 60);
  const detail = Option.getOrThrow(
    EffectArray.findFirst(lines, (line) => EffectString.includes(line, "the longer detail")),
  );

  // The box border, one pad column, then the row indent and the gutter.
  assert.match(detail, /^│ {8}the longer detail/);
});

it("overlay collects a group's members in the same gutter", () => {
  const harness = makeOverlay(gutterState());
  const text = EffectArray.join(harness.overlay.render(80), "\n");

  assert.match(text, /╭1 design/);
  assert.match(text, /╰1 plan/);
});

it("overlay indents a grouped row's description past the gutter", () => {
  const harness = makeOverlay(gutterState());
  const lines = harness.overlay.render(80);
  const detail = Option.getOrThrow(
    EffectArray.findFirst(lines, (line) => EffectString.includes(line, "the longer detail")),
  );

  assert.match(detail, /^ {7}the longer detail/);
});
