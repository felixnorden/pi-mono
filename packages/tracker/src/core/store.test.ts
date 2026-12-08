import { assert, layer } from "@effect/vitest";
import {
  Array as EffectArray,
  Effect,
  Option,
  Result,
  Schema,
  String as EffectString,
} from "effect";
import { parseItemRef, componentsOf } from "./deps.ts";
import { TodoList, TrackerState, decodeStateEffect, encodeState, migrateState } from "./domain.ts";
import { TrackerStore, type TrackerError } from "./store.ts";

/** A JSON string as `unknown`: the text an assertion message carries. */
const JsonText = Schema.fromJsonString(Schema.Unknown);

/**
 * `buildPerTest` gives every case its own store (`TrackerStore.layer` builds one
 * `Ref` per build), so no case can leak state into the next (D14).
 */
layer(TrackerStore.layer, { buildPerTest: true })("TrackerStore", (it) => {
  // Fresh-store law (D14): the harness must build one store per test, so an
  // earlier case cannot leak a list into this one.
  it.effect("each test starts from an empty store (seed)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;
      yield* store.createList("Work");
      assert.strictEqual((yield* store.state).lists.length, 1);
    }),
  );

  it.effect("each test starts from an empty store", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;
      assert.strictEqual((yield* store.state).lists.length, 0);
    }),
  );

  it.effect("createList adds a list and advances the counter", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      assert.strictEqual(list.id, 1);
      assert.deepStrictEqual(list.items, []);

      const state = yield* store.state;
      assert.strictEqual(state.lists.length, 1);
      assert.strictEqual(state.lists[0]?.name, "Work");
      assert.strictEqual(state.nextListId, 2);
    }),
  );

  it.effect("createList trims whitespace", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("  Work  ");
      assert.strictEqual(list.name, "Work");
    }),
  );

  it.effect("createList rejects empty names", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      for (const bad of ["", "   "]) {
        const result = yield* Effect.result(store.createList(bad));
        if (!Result.isFailure(result)) assert.fail(`expected "${bad}" to be rejected`);
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        assert.strictEqual(failure.reason, "EmptyText");
        assert.strictEqual(failure._tag, "TrackerError");
      }
    }),
  );

  it.effect("createList rejects duplicate names (case-sensitive)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work");
      const result = yield* Effect.result(store.createList("Work"));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).reason,
        "DuplicateListName",
      );

      // Different case is a different name.
      const other = yield* store.createList("work");
      assert.strictEqual(other.id, 2);
    }),
  );

  it.effect("createList makes the first list active", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const state = yield* store.state;
      assert.strictEqual(state.activeListId, list.id);
    }),
  );

  it.effect("createList switches to the new list by default (activate opt-out)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      const b = yield* store.createList("B");
      assert.strictEqual((yield* store.state).activeListId, b.id);
      assert.notStrictEqual(b.id, a.id);
    }),
  );

  it.effect("createList with activate=false keeps the current active list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      yield* store.createList("B", { activate: false });
      assert.strictEqual((yield* store.state).activeListId, a.id);
    }),
  );

  it.effect("createList with activate=false on an empty state leaves no active list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("A", { activate: false });
      assert.strictEqual((yield* store.state).activeListId, null);
    }),
  );

  it.effect("createList with initial items creates the list with its items in one call", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b"] });
      assert.strictEqual(list.id, 1);
      assert.deepStrictEqual(
        EffectArray.map(list.items, (i) => [i.title, i.done]),
        [
          ["a", false],
          ["b", false],
        ],
      );

      const state = yield* store.state;
      assert.strictEqual(state.nextListId, 2);
      assert.strictEqual(state.activeListId, list.id); // activates by default
    }),
  );

  it.effect("createList trims initial item texts", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["  a  ", "b"] });
      assert.deepStrictEqual(
        EffectArray.map(list.items, (i) => i.title),
        ["a", "b"],
      );
    }),
  );

  it.effect("createList rejects empty initial item texts atomically", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const before = yield* store.state;
      for (const bad of [["a", ""], ["a", "   "], [""]]) {
        const result = yield* Effect.result(store.createList("Work", { initialItems: bad }));
        const shown = yield* Schema.encodeEffect(JsonText)(bad);
        if (!Result.isFailure(result)) assert.fail(shown);
        assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "EmptyText");
        // No list, no items, no counter movement.
        const after = yield* store.state;
        assert.deepStrictEqual(after, before);
      }
    }),
  );

  it.effect("createList with initial items and activate=false keeps the previous active list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      const b = yield* store.createList("B", { initialItems: ["x"], activate: false });
      assert.strictEqual((yield* store.state).activeListId, a.id);
      assert.strictEqual((yield* store.state).lists[1]?.items.length, 1);
      assert.strictEqual(b.items.length, 1);
    }),
  );

  it.effect("createList rejects duplicate names even with initial items", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work");
      const result = yield* Effect.result(store.createList("Work", { initialItems: ["x"] }));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).reason,
        "DuplicateListName",
      );
    }),
  );

  it.effect("deleting the active list clears it; creating again re-activates", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      yield* store.deleteList(a.id);
      assert.strictEqual((yield* store.state).activeListId, null);

      const c = yield* store.createList("C");
      assert.strictEqual((yield* store.state).activeListId, c.id);
    }),
  );

  it.effect("setActiveList with null clears the active list (deselect)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("A");
      yield* store.setActiveList(null);
      assert.strictEqual((yield* store.state).activeListId, null);
    }),
  );

  it.effect("deleteList removes the list and resets the active pointer", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      yield* store.createList("B");
      yield* store.setActiveList(a.id);
      yield* store.deleteList(a.id);

      const state = yield* store.state;
      assert.strictEqual(state.lists.length, 1);
      assert.strictEqual(state.lists[0]?.name, "B");
      assert.strictEqual(state.activeListId, null);
    }),
  );

  it.effect("deleteList keeps the active pointer when deleting another list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      const b = yield* store.createList("B");
      yield* store.setActiveList(a.id);
      yield* store.deleteList(b.id);

      const state = yield* store.state;
      assert.strictEqual(state.activeListId, a.id);
    }),
  );

  it.effect("deleteList fails for an unknown list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const result = yield* Effect.result(store.deleteList(99));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ListNotFound");
      assert.strictEqual(failure.listId, 99); // optional field populated
    }),
  );

  it.effect("setActiveList accepts null to clear and rejects unknown ids", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      yield* store.setActiveList(a.id);
      assert.strictEqual((yield* store.state).activeListId, a.id);

      yield* store.setActiveList(null);
      assert.strictEqual((yield* store.state).activeListId, null);

      const bad = yield* Effect.result(store.setActiveList(7));
      if (!Result.isFailure(bad)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(bad).pipe(Option.getOrThrow).reason, "ListNotFound");
    }),
  );

  it.effect("addItem appends a pending item", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const item = yield* store.addItem(list.id, "write plan");
      assert.strictEqual(item.title, "write plan");
      assert.strictEqual(item.done, false);

      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.items.length, 1);
    }),
  );

  it.effect("addItem trims text and rejects empty text", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const item = yield* store.addItem(list.id, "  ship  ");
      assert.strictEqual(item.title, "ship");

      for (const bad of ["", "   "]) {
        const result = yield* Effect.result(store.addItem(list.id, bad));
        if (!Result.isFailure(result)) assert.fail(`expected "${bad}" to be rejected`);
        assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "EmptyText");
      }
    }),
  );

  it.effect("addItems appends several items in order", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const items = yield* store.addItems(list.id, ["a", "b", "c"]);
      assert.deepStrictEqual(
        EffectArray.map(items, (i) => [i.title, i.done]),
        [
          ["a", false],
          ["b", false],
          ["c", false],
        ],
      );

      const state = yield* store.state;
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        state.lists[0]?.items.map((i) => i.title),
        ["a", "b", "c"],
      );
    }),
  );

  it.effect("addItems trims texts", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const items = yield* store.addItems(list.id, ["  a  ", "b"]);
      assert.deepStrictEqual(
        EffectArray.map(items, (i) => i.title),
        ["a", "b"],
      );
    }),
  );

  it.effect("addItems rejects empty texts atomically", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const before = yield* store.state;

      for (const bad of [["a", ""], ["a", "   "], [""]]) {
        const result = yield* Effect.result(store.addItems(list.id, bad));
        const shown = yield* Schema.encodeEffect(JsonText)(bad);
        if (!Result.isFailure(result)) assert.fail(shown);
        assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "EmptyText");
        const after = yield* store.state;
        assert.deepStrictEqual(after, before);
      }
    }),
  );

  it.effect("addItem fails for an unknown list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const result = yield* Effect.result(store.addItem(42, "x"));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ListNotFound");
    }),
  );

  it.effect("addItems fails for an unknown list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const result = yield* Effect.result(store.addItems(42, ["x"]));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ListNotFound");
    }),
  );

  it.effect("addItems with a single text behaves like addItem", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const items = yield* store.addItems(list.id, ["write plan"]);
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0]?.title, "write plan");
      assert.strictEqual(items[0]?.done, false);
    }),
  );

  it.effect("updateItem sets done", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");
      const updated = yield* store.updateItem(undefined, "Work:1", { done: true });
      assert.strictEqual(updated.done, true);
      assert.strictEqual(updated.title, "write plan");

      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.items[0]?.done, true);
    }),
  );

  it.effect("updateItem sets the task text", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");
      const updated = yield* store.updateItem(undefined, "Work:1", { title: "ship it" });
      assert.strictEqual(updated.title, "ship it");
      assert.strictEqual(updated.done, false); // untouched field preserved

      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.items[0]?.title, "ship it");
    }),
  );

  it.effect("updateItem combines text and done in one patch", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");
      const updated = yield* store.updateItem(undefined, "Work:1", { title: "done!", done: true });
      assert.strictEqual(updated.title, "done!");
      assert.strictEqual(updated.done, true);
    }),
  );

  it.effect("keeps the description across a title-only patch", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, { title: "T", description: "D" });
      const updated = yield* store.updateItem(undefined, "Work:1", { title: "T2" });
      assert.strictEqual(updated.title, "T2");
      assert.strictEqual(updated.description, "D");
      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.items[0]?.description, "D");
    }),
  );

  it.effect("round-trips a path reference with its symbol and span", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, {
        title: "route",
        refs: [{ kind: "path", path: "src/a.ts", symbol: "route", span: "12-14" }],
      });
      const item = (yield* store.state).lists[0]!.items[0]!;
      assert.deepStrictEqual(item.refs, [
        { kind: "path", path: "src/a.ts", symbol: "route", span: "12-14" },
      ]);
    }),
  );

  it.effect("round-trips a decision reference", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, {
        title: "shape",
        refs: [{ kind: "decision", topic: "storage shape" }],
      });
      const item = (yield* store.state).lists[0]!.items[0]!;
      assert.deepStrictEqual(item.refs, [{ kind: "decision", topic: "storage shape" }]);
    }),
  );

  it.effect("an update patch replaces the whole declaration list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, {
        title: "two refs",
        refs: [
          { kind: "path", path: "src/a.ts" },
          { kind: "decision", topic: "old" },
        ],
      });
      yield* store.updateItem(undefined, "Work:1", { refs: [{ kind: "decision", topic: "new" }] });
      const item = (yield* store.state).lists[0]!.items[0]!;
      assert.deepStrictEqual(item.refs, [{ kind: "decision", topic: "new" }]);
    }),
  );

  it.effect("updateItem with an empty patch is a no-op", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");
      const stateBefore = yield* store.state;
      const result = yield* store.updateItem(undefined, "Work:1", {});
      const stateAfter = yield* store.state;

      assert.strictEqual(result.title, "write plan");
      assert.deepStrictEqual(stateAfter, stateBefore);
    }),
  );

  it.effect("updateItem rejects empty task text", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");
      const stateBefore = yield* store.state;

      const result = yield* Effect.result(store.updateItem(undefined, "Work:1", { title: "  " }));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "EmptyText");

      // State unchanged after the failed mutation.
      const after = yield* store.state;
      assert.deepStrictEqual(after, stateBefore);
    }),
  );

  it.effect("updateItems applies several patches within one list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItems(list.id, ["a", "b", "c"]);

      const updated = yield* store.updateItems(list.id, [
        { itemId: "Work:1", done: true },
        { itemId: "Work:2", title: "bee" },
        { itemId: "Work:3", title: "sea", done: true },
      ]);
      // Returned in patch order, with the final state of each item.
      assert.deepStrictEqual(
        EffectArray.map(updated, (i) => [i.title, i.done]),
        [
          ["a", true],
          ["bee", false],
          ["sea", true],
        ],
      );
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((i) => [i.title, i.done]),
        [
          ["a", true],
          ["bee", false],
          ["sea", true],
        ],
      );
    }),
  );

  it.effect("updateItems fails atomically for an unknown item id", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      const before = yield* store.state;

      const result = yield* Effect.result(
        store.updateItems(list.id, [
          { itemId: "Work:1", done: true },
          { itemId: "Work:99", done: true },
        ]),
      );
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ItemNotFound");
      // The valid patch in the batch was not applied.
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("updateItems fails for a missing list", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const result = yield* Effect.result(
        store.updateItems(999, [{ itemId: "Work:1", done: true }]),
      );
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ListNotFound");
    }),
  );

  it.effect("updateItems rejects empty replacement text atomically", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      const before = yield* store.state;

      const result = yield* Effect.result(
        store.updateItems(list.id, [
          { itemId: "Work:1", done: true },
          { itemId: "Work:1", title: "  " },
        ]),
      );
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "EmptyText");
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("updateItems with duplicate item id: the last patch wins", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");

      const updated = yield* store.updateItems(list.id, [
        { itemId: "Work:1", title: "first" },
        { itemId: "Work:1", title: "second", done: true },
      ]);
      assert.deepStrictEqual(
        EffectArray.map(updated, (i) => [i.title, i.done]),
        [
          ["second", true],
          ["second", true],
        ],
      );
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((i) => [i.title, i.done]),
        [["second", true]],
      );
    }),
  );

  it.effect("updateItem rejects malformed ids with a format hint", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work");
      for (const bad of ["Work", "Work:", ":1", "Work:0", "Work:x", "Work:007"]) {
        const result = yield* Effect.result(store.updateItem(undefined, bad, { done: true }));
        if (!Result.isFailure(result)) assert.fail(`expected "${bad}" to be rejected`);
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        assert.strictEqual(failure.reason, "ItemNotFound");
        assert.match(failure.message, /listName:id/);
      }
    }),
  );

  it.effect("updateItem fails for unknown list or item", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "write plan");

      const noList = yield* Effect.result(store.updateItem(undefined, "Nope:1", { done: true }));
      if (!Result.isFailure(noList)) assert.fail("expected a failure");
      const noListFailure = Result.getFailure(noList).pipe(Option.getOrThrow);
      assert.strictEqual(noListFailure.reason, "ItemNotFound");
      assert.match(noListFailure.message, /no list named "Nope"/);
      assert.match(noListFailure.message, /Work/); // names the available list

      const noItem = yield* Effect.result(store.updateItem(undefined, "Work:99", { done: true }));
      if (!Result.isFailure(noItem)) assert.fail("expected a failure");
      const failure = Result.getFailure(noItem).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ItemNotFound");
      assert.strictEqual(failure.listId, list.id);
      assert.strictEqual(failure.itemId, "Work:99");
      assert.match(failure.message, /#1/); // lists the available ids
    }),
  );

  it.effect("removeItem removes only the target item (later ids stay stable)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      yield* store.addItem(list.id, "b");
      yield* store.addItem(list.id, "c");

      yield* store.removeItem(undefined, "Work:2");

      const state = yield* store.state;
      const items = state.lists[0]?.items ?? [];
      assert.deepStrictEqual(
        EffectArray.map(items, (i) => i.title),
        ["a", "c"],
      );
    }),
  );

  it.effect("removeItem fails for unknown list or item", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");

      const noList = yield* Effect.result(store.removeItem(undefined, "Nope:1"));
      if (!Result.isFailure(noList)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(noList).pipe(Option.getOrThrow).reason, "ItemNotFound");

      const noItem = yield* Effect.result(store.removeItem(undefined, "Work:99"));
      if (!Result.isFailure(noItem)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(noItem).pipe(Option.getOrThrow).reason, "ItemNotFound");
    }),
  );

  it.effect("a bare id with no list names the id in output form", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      const expected = "Item #9 needs its list. Pass list_id.";

      for (const itemId of ["9", "#9"]) {
        const removed = yield* Effect.result(store.removeItem(undefined, itemId));
        if (!Result.isFailure(removed)) assert.fail(`expected a failure for ${itemId}`);
        assert.strictEqual(
          Result.getFailure(removed).pipe(Option.getOrThrow).message,
          expected,
          itemId,
        );
      }

      const updated = yield* Effect.result(store.updateItem(undefined, "9", { done: true }));
      if (!Result.isFailure(updated)) assert.fail("expected a failure for updateItem");
      assert.strictEqual(Result.getFailure(updated).pipe(Option.getOrThrow).message, expected);
    }),
  );

  it.effect("failed mutations leave the state untouched", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "keep me");

      const before = yield* store.state;
      yield* Effect.result(store.addItem(999, "x")); // ListNotFound
      yield* Effect.result(store.addItem(list.id, "   ")); // EmptyText
      yield* Effect.result(store.updateItem(undefined, "Work:999", { done: true })); // ItemNotFound
      yield* Effect.result(store.deleteList(999)); // ListNotFound
      yield* Effect.result(store.createList("Work")); // DuplicateListName
      yield* Effect.result(store.setActiveList(999)); // ListNotFound
      const after = yield* store.state;

      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("item references are stable ids (listName:id) and survive removal", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const a = yield* store.createList("A");
      const b = yield* store.createList("B");
      yield* store.deleteList(a.id);
      const c = yield* store.createList("C");
      yield* store.addItem(b.id, "one");
      yield* store.addItem(b.id, "two");

      // Ids are per-list counters, assigned in creation order.
      const first = yield* store.updateItem(undefined, "B:1", { done: true });
      assert.strictEqual(first.title, "one");
      assert.strictEqual(first.done, true);

      // Removing "one" leaves a gap: "two" keeps id 2 instead of becoming B:1.
      yield* store.removeItem(undefined, "B:1");
      const stale = yield* Effect.result(store.updateItem(undefined, "B:1", { done: true }));
      if (!Result.isFailure(stale)) assert.fail("expected a failure");
      const second = yield* store.updateItem(undefined, "B:2", { done: true });
      assert.strictEqual(second.title, "two");

      // New items take the next counter value, never the gap.
      yield* store.addItem(b.id, "three");
      const third = yield* store.updateItem(undefined, "B:3", { done: true });
      assert.strictEqual(third.title, "three");

      // List ids are still strictly monotonic, never reused after deletes.
      assert.strictEqual(c.id, 3);
      assert.strictEqual((yield* store.state).nextListId, 4);
    }),
  );

  it.effect("createList assigns sequential ids to initial items", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b", "c"] });

      assert.deepStrictEqual(
        EffectArray.map(list.items, (i) => i.id),
        [1, 2, 3],
      );
      assert.strictEqual((yield* store.state).lists[0]?.nextItemId, 4);
    }),
  );

  it.effect("addItem assigns the list counter and advances it", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b"] });
      const item = yield* store.addItem(list.id, "c");

      assert.strictEqual(item.id, 3);
      assert.strictEqual((yield* store.state).lists[0]?.nextItemId, 4);
    }),
  );

  it.effect("removeItem leaves a gap and does not renumber later items", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.removeItem(undefined, "Work:2");

      const list = (yield* store.state).lists[0];
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        list?.items.map((i) => i.id),
        [1, 3],
      );
      assert.strictEqual(list?.nextItemId, 4);
    }),
  );

  it.effect("a removed id is never reused", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.removeItem(undefined, "Work:2");
      const item = yield* store.addItem(list.id, "d");

      assert.strictEqual(item.id, 4);
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((i) => i.id),
        [1, 3, 4],
      );
    }),
  );

  it.effect("updateItem resolves by id, not by position", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.removeItem(undefined, "Work:1");

      const updated = yield* store.updateItem(undefined, "Work:3", { title: "cee" });

      assert.strictEqual(updated.title, "cee");
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((i) => [i.id, i.title]),
        [
          [2, "b"],
          [3, "cee"],
        ],
      );
    }),
  );

  it.effect("updateItem preserves the item id", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      const updated = yield* store.updateItem(undefined, "Work:1", { done: true, title: "ay" });

      assert.strictEqual(updated.id, 1);
      assert.strictEqual((yield* store.state).lists[0]?.nextItemId, 2);
    }),
  );

  it.effect("updateItems preserves every item id in the batch", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      const updated = yield* store.updateItems(list.id, [
        { itemId: "Work:1", done: true },
        { itemId: "Work:3", title: "cee" },
      ]);

      assert.deepStrictEqual(
        EffectArray.map(updated, (i) => i.id),
        [1, 3],
      );
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((i) => i.id),
        [1, 2, 3],
      );
    }),
  );

  it.effect("the not-found message lists the available ids after a gap", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.removeItem(undefined, "Work:2");
      const before = yield* store.state;

      const result = yield* Effect.result(store.updateItem(undefined, "Work:9", { done: true }));
      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ItemNotFound");
      assert.match(failure.message, /#1/);
      assert.match(failure.message, /#3/);
      assert.equal(EffectString.includes(failure.message, "#2"), false);
      // A stale reference changes nothing.
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("list names may contain colons (ids split on the last colon)", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work:2024");
      yield* store.addItem(list.id, "a");

      const updated = yield* store.updateItem(undefined, "Work:2024:1", { done: true });
      assert.strictEqual(updated.title, "a");
      assert.strictEqual(updated.done, true);
    }),
  );

  it.effect("createList accepts initial items with dependencies", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });

      assert.deepStrictEqual(
        EffectArray.map(list.items, (i) => i.deps),
        [[], ["Work:1"]],
      );
    }),
  );

  it.effect("addItems accepts a mix of bare strings and objects with dependencies", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      const items = yield* store.addItems(list.id, ["b", { title: "c", deps: ["Work:2"] }]);

      assert.deepStrictEqual(
        EffectArray.map(items, (i) => i.id),
        [2, 3],
      );
      assert.deepStrictEqual(items[1]?.deps, ["Work:2"]);
    }),
  );

  it.effect("a dependency can name a sibling created by the same call", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const items = yield* store.addItems(list.id, ["a", { title: "b", deps: ["Work:1"] }]);

      assert.deepStrictEqual(items[1]?.deps, ["Work:1"]);
    }),
  );

  it.effect("a dependency on a missing item is refused and leaves state untouched", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      yield* store.addItem(list.id, "a");
      const before = yield* store.state;

      const result = yield* Effect.result(store.addItem(list.id, "b", ["Work:9"]));

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "DependencyNotFound");
      assert.match(failure.message, /#9/);
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a malformed dependency reference is refused", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work");
      const before = yield* store.state;

      for (const bad of ["nonsense", "Work:0", ":1"]) {
        const result = yield* Effect.result(store.addItem(list.id, "a", [bad]));
        const shown = yield* Schema.encodeEffect(JsonText)(bad);
        if (!Result.isFailure(result)) assert.fail(`expected ${shown} to be rejected`);
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        assert.strictEqual(failure.reason, "DependencyNotFound");
        assert.match(failure.message, /listName:id/);
      }
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a dependency on another list is refused", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const work = yield* store.createList("Work");
      yield* store.createList("Home", { initialItems: ["x"] });
      const before = yield* store.state;

      const result = yield* Effect.result(store.addItem(work.id, "b", ["Home:1"]));

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "CrossListDependency");
      assert.match(failure.message, /Home/);
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a dependency that closes a cycle is refused, with the path named", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });
      const before = yield* store.state;

      const result = yield* Effect.result(
        store.updateItem(undefined, "Work:1", { deps: ["Work:2"] }),
      );

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "DependencyCycle");
      assert.match(failure.message, /#1/);
      assert.match(failure.message, /#2/);
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("deps replaces the dependency set, and an empty array clears it", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItem(undefined, "Work:2", { deps: ["Work:1"] });
      assert.deepStrictEqual((yield* store.state).lists[0]?.items[1]?.deps, ["Work:1"]);

      yield* store.updateItem(undefined, "Work:2", { deps: [] });
      assert.deepStrictEqual((yield* store.state).lists[0]?.items[1]?.deps, []);
    }),
  );

  it.effect("a cycle closed by a later batch patch is refused", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b"] });
      const before = yield* store.state;

      // Patches apply in order, so the first one is legal on its own and the
      // second closes the cycle. The batch fails atomically.
      const result = yield* Effect.result(
        store.updateItems(list.id, [
          { itemId: "Work:1", deps: ["Work:2"] },
          { itemId: "Work:2", deps: ["Work:1"] },
        ]),
      );

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).reason,
        "DependencyCycle",
      );
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a batch patch cannot make an item depend on itself", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a"] });
      const before = yield* store.state;

      const result = yield* Effect.result(
        store.updateItems(list.id, [{ itemId: "Work:1", deps: ["Work:1"] }]),
      );

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).reason,
        "DependencyCycle",
      );
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("dependencies survive an encode and restore round trip", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });

      const after = yield* store.state;
      const snapshot = encodeState(after);
      const decoded = yield* decodeStateEffect(snapshot);
      const restored = migrateState(decoded);

      assert.deepStrictEqual(restored.lists[0]?.items[1]?.deps, ["Work:1"]);
      assert.strictEqual(restored.lists[0]?.items[1]?.id, 2);
    }),
  );

  it.effect("completing a blocked item is refused and leaves state untouched", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", { title: "b", deps: ["Work:1"] }] });
      const before = yield* store.state;

      const result = yield* Effect.result(store.updateItem(undefined, "Work:2", { done: true }));

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ItemBlocked");
      assert.match(failure.message, /#1/);
      assert.match(failure.message, /blocked/);
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a blocked item can still be un-completed", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      // "b" is done, then its dependency is reopened, so "b" is blocked but
      // must stay reopenable (only completion is gated).
      yield* store.createList("Work", { initialItems: ["a", { title: "b", deps: ["Work:1"] }] });
      yield* store.updateItem(undefined, "Work:1", { done: true });
      yield* store.updateItem(undefined, "Work:2", { done: true });
      yield* store.updateItem(undefined, "Work:1", { done: false });

      const reopened = yield* store.updateItem(undefined, "Work:2", { done: false });

      assert.strictEqual(reopened.done, false);
    }),
  );

  it.effect("completing a ready item unblocks its dependents", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", { title: "b", deps: ["Work:1"] }] });
      yield* store.updateItem(undefined, "Work:1", { done: true });

      const completed = yield* store.updateItem(undefined, "Work:2", { done: true });

      assert.strictEqual(completed.done, true);
    }),
  );

  it.effect("reopening a dependency is allowed and does not cascade", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", { title: "b", deps: ["Work:1"] }] });
      yield* store.updateItem(undefined, "Work:1", { done: true });
      yield* store.updateItem(undefined, "Work:2", { done: true });

      yield* store.updateItem(undefined, "Work:1", { done: false });

      const items = (yield* store.state).lists[0]?.items;
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        items?.map((i) => i.done),
        [false, true],
      );
    }),
  );

  it.effect("removing a depended-on item is refused and names the dependents", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", { title: "b", deps: ["Work:1"] }] });
      const before = yield* store.state;

      const result = yield* Effect.result(store.removeItem(undefined, "Work:1"));

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ItemDependedOn");
      assert.match(failure.message, /#2/);
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("removing an item nothing depends on succeeds and leaves other deps intact", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", {
        initialItems: ["a", "b", { title: "c", deps: ["Work:2"] }],
      });
      yield* store.removeItem(undefined, "Work:1");

      const list = (yield* store.state).lists[0];
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        list?.items.map((i) => i.id),
        [2, 3],
      );
      assert.deepStrictEqual(list?.items[1]?.deps, ["Work:2"]);
    }),
  );

  it.effect("a batch applies its patches in order, so one call can complete a chain", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }, { title: "c", deps: ["Work:2"] }],
      });

      // Each completion unblocks the next patch, exactly as three sequential
      // calls would.
      const updated = yield* store.updateItems(list.id, [
        { itemId: "Work:1", done: true },
        { itemId: "Work:2", done: true },
        { itemId: "Work:3", done: true },
      ]);

      assert.deepStrictEqual(
        EffectArray.map(updated, (item) => item.done),
        [true, true, true],
      );
    }),
  );

  it.effect("a batch still refuses a completion that is out of order", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });
      const before = yield* store.state;

      // The blocker is named, but later in the array. Order is what counts, so
      // the whole batch fails atomically.
      const result = yield* Effect.result(
        store.updateItems(list.id, [
          { itemId: "Work:2", done: true },
          { itemId: "Work:1", done: true },
        ]),
      );

      if (!Result.isFailure(result)) assert.fail("expected a failure");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ItemBlocked");
      const after = yield* store.state;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect("a batch keeps an earlier patch to the same item", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });

      // Items are addressed by id and the patches are one per item in the
      // documented form, but nothing stops a caller from sending two for the
      // same item. Sequential calls would keep both changes.
      const updated = yield* store.updateItems(list.id, [
        { itemId: "Work:2", deps: [] },
        { itemId: "Work:2", done: true },
      ]);

      assert.strictEqual(updated[0]?.done, true);
      assert.deepStrictEqual(updated[0]?.deps, []);
    }),
  );

  it.effect("a batch can complete a dependent once its blocker is done", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", {
        initialItems: ["a", { title: "b", deps: ["Work:1"] }],
      });
      yield* store.updateItem(undefined, "Work:1", { done: true });

      const updated = yield* store.updateItems(list.id, [{ itemId: "Work:2", done: true }]);

      assert.strictEqual(updated[0]?.done, true);
    }),
  );

  it.effect("a list-scoped next sets markerId and is preserved by a later item rebuild", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [], { next: "Work:1" });
      yield* store.addItem(1, "c");

      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.markerId, 1);
    }),
  );

  it.effect("a list-scoped next may be set beside item patches in one call", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [{ itemId: "Work:2", done: true }], { next: "Work:1" });

      const state = yield* store.state;
      assert.strictEqual(state.lists[0]?.markerId, 1);
      assert.strictEqual(state.lists[0]?.items[1]?.done, true);
    }),
  );

  it.effect("a null next clears the marker", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      yield* store.updateItems(1, [], { next: "Work:1" });
      yield* store.updateItems(1, [], { next: null });

      assert.strictEqual((yield* store.state).lists[0]?.markerId, null);
    }),
  );

  it.effect("next accepts a same-list reference and refuses a malformed or cross-list one", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      yield* store.createList("Home");
      yield* store.updateItems(1, [], { next: "Work:1" });

      for (const bad of ["Work:9", "Home:1", "Work"]) {
        const result = yield* Effect.result(store.updateItems(1, [], { next: bad }));
        if (!Result.isFailure(result)) assert.fail(`expected ${bad} to be refused`);
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        assert.strictEqual(failure.reason, "ItemNotFound", bad);
      }
      assert.strictEqual((yield* store.state).lists[0]?.markerId, 1);
    }),
  );

  it.effect("a bare id resolves when the list is named, and a qualified id still resolves", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(list.id, [{ itemId: "#2", done: true }]);
      assert.strictEqual((yield* store.state).lists[0]?.items[1]?.done, true);

      yield* store.updateItems(list.id, [{ itemId: "Work:1", done: true }]);
      assert.strictEqual((yield* store.state).lists[0]?.items[0]?.done, true);

      yield* store.updateItems(list.id, [{ itemId: "2", done: false }]);
      assert.strictEqual((yield* store.state).lists[0]?.items[1]?.done, false);

      // Storage keeps the qualified form, so a snapshot and a classifier call
      // still name the list.
      yield* store.addItem(list.id, { title: "c", deps: ["#1"] });
      assert.deepStrictEqual((yield* store.state).lists[0]?.items[2]?.deps, ["Work:1"]);
    }),
  );

  it("a bare id needs the list name and a qualified id carries it", () => {
    assert.strictEqual(parseItemRef("#2"), null);
    assert.deepStrictEqual(parseItemRef("#2", "Work"), { name: "Work", id: 2 });
    assert.deepStrictEqual(parseItemRef("2", "Work"), { name: "Work", id: 2 });
    assert.deepStrictEqual(parseItemRef("Work:2"), { name: "Work", id: 2 });
  });

  it.effect("a cross-list id is refused", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      yield* store.createList("Home", { initialItems: ["b"] });
      const result = yield* Effect.result(store.updateItems(1, [{ itemId: "Home:1", done: true }]));
      if (!Result.isFailure(result)) assert.fail("expected a refusal");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "ItemNotFound");
      assert.match(failure.message, /Home/);
      assert.match(failure.message, /Work/);
      assert.strictEqual((yield* store.state).lists[0]?.items[0]?.done, false);
    }),
  );

  it.effect("not-found and blocked messages use bare ids", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", {
        initialItems: ["a", "b", { title: "c", deps: ["Work:1"] }],
      });
      const notFound = yield* Effect.result(store.updateItems(1, [{ itemId: "#9", done: true }]));
      if (!Result.isFailure(notFound)) assert.fail("expected a refusal");
      assert.strictEqual(
        Result.getFailure(notFound).pipe(Option.getOrThrow).message,
        "#9 is not in list Work. Available: #1, #2, #3.",
      );
      // Every accepted input form is named back in output form: a bare `9` and a
      // qualified `Work:9` both read `#9`, never a placeholder.
      for (const itemId of ["9", "Work:9"]) {
        const bare = yield* Effect.result(store.updateItems(1, [{ itemId, done: true }]));
        if (!Result.isFailure(bare)) assert.fail(`expected ${itemId} to be refused`);
        assert.strictEqual(
          Result.getFailure(bare).pipe(Option.getOrThrow).message,
          "#9 is not in list Work. Available: #1, #2, #3.",
          itemId,
        );
      }

      const blocked = yield* Effect.result(store.updateItems(1, [{ itemId: "#3", done: true }]));
      if (!Result.isFailure(blocked)) assert.fail("expected a refusal");
      assert.strictEqual(
        Result.getFailure(blocked).pipe(Option.getOrThrow).message,
        "#3 is blocked by #1. Finish #1 first, or clear #3's dependency.",
      );
    }),
  );

  it.effect("updateItem and removeItem take the bare id beside the list id", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      const list = yield* store.createList("Work", { initialItems: ["a", "b"] });
      const updated = yield* store.updateItem(list.id, "#2", { done: true });
      assert.strictEqual(updated.done, true);
      yield* store.removeItem(list.id, "#1");
      assert.deepStrictEqual(
        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
        (yield* store.state).lists[0]?.items.map((item) => item.id),
        [2],
      );
    }),
  );

  it.effect("a bare id without a list id is refused naming list_id", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      const result = yield* Effect.result(store.updateItem(undefined, "#1", { done: true }));
      if (!Result.isFailure(result)) assert.fail("expected a refusal");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).message,
        "Item #1 needs its list. Pass list_id.",
      );
    }),
  );

  it.effect("a group replacement records both sides and is idempotent", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [{ itemId: "#1", groups: ["#2"] }]);
      let state = yield* store.state;
      assert.deepStrictEqual(state.lists[0]?.items[1]?.groups, ["Work:1"]);

      // Repeating the same replacement changes nothing.
      yield* store.updateItems(1, [{ itemId: "#1", groups: ["#2"] }]);
      state = yield* store.state;
      assert.deepStrictEqual(state.lists[0]?.items[0]?.groups, ["Work:2"]);
      assert.deepStrictEqual(state.lists[0]?.items[1]?.groups, ["Work:1"]);
    }),
  );

  it.effect("groups refuses a cross-list, missing or self reference in the dependency order", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a"] });
      yield* store.createList("Home", { initialItems: ["x"] });
      const reasons: string[] = [];
      for (const bad of [["Home:1"], ["Work:9"], ["Work:1"], ["nonsense"]]) {
        const result = yield* Effect.result(store.updateItems(1, [{ itemId: "#1", groups: bad }]));
        if (!Result.isFailure(result))
          assert.fail(`expected ${EffectArray.join(bad, ", ")} to be refused`);
        const failure = Result.getFailure(result).pipe(Option.getOrThrow);
        reasons.push(failure.reason);
        assert.match(failure.message, /#1|nonsense/, EffectArray.join(bad, ","));
      }
      assert.deepStrictEqual(reasons, [
        "CrossListDependency",
        "DependencyNotFound",
        "DependencyCycle",
        "DependencyNotFound",
      ]);
      assert.deepStrictEqual((yield* store.state).lists[0]?.items[0]?.groups, []);
    }),
  );

  it.effect(
    "an item keeps its groups through a rebuild, and clearing one side unfuses the pair",
    () =>
      Effect.gen(function* () {
        const store = yield* TrackerStore;

        yield* store.createList("Work", { initialItems: ["a", "b"] });
        yield* store.updateItems(1, [{ itemId: "#1", groups: ["#2"] }]);
        yield* store.addItem(1, "c");
        assert.deepStrictEqual((yield* store.state).lists[0]?.items[0]?.groups, ["Work:2"]);

        yield* store.updateItems(1, [{ itemId: "#1", groups: [] }]);
        const state = yield* store.state;
        assert.deepStrictEqual(state.lists[0]?.items[0]?.groups, []);
        assert.deepStrictEqual(state.lists[0]?.items[1]?.groups, []);
        assert.strictEqual(componentsOf(state.lists[0]!).members.length, 3);
      }),
  );

  it.effect("removing an item strips its id from every partner's groups", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [{ itemId: "#1", groups: ["#2"] }]);
      yield* store.removeItem(1, "#1");

      const state = yield* store.state;
      assert.deepStrictEqual(state.lists[0]?.items[0]?.groups, []);
    }),
  );

  it.effect("completing an item outside the active group is refused under strict", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.updateItems(1, [{ itemId: "#2", groups: ["#1"] }]);
      yield* store.updateItems(1, [], { next: "#1", strict: true });

      const result = yield* Effect.result(store.updateItems(1, [{ itemId: "#3", done: true }]));
      if (!Result.isFailure(result)) assert.fail("expected a refusal");
      const failure = Result.getFailure(result).pipe(Option.getOrThrow);
      assert.strictEqual(failure.reason, "StrictBoundary");
      assert.match(failure.message, /#1/);
      assert.match(failure.message, /#2/);
      assert.strictEqual((yield* store.state).lists[0]?.items[2]?.done, false);
    }),
  );

  it.effect(
    "a completion that would move the marker out of the way is still refused because the refusal reads the current view",
    () =>
      Effect.gen(function* () {
        const store = yield* TrackerStore;

        yield* store.createList("Work", { initialItems: ["a", "b"] });
        yield* store.updateItems(1, [], { next: "#1", strict: true });

        const result = yield* Effect.result(
          store.updateItems(1, [
            { itemId: "#1", done: true },
            { itemId: "#2", done: true },
          ]),
        );
        if (!Result.isFailure(result)) assert.fail("expected a refusal");
        assert.strictEqual(
          Result.getFailure(result).pipe(Option.getOrThrow).reason,
          "StrictBoundary",
        );
        const state = yield* store.state;
        assert.strictEqual(state.lists[0]?.items[0]?.done, false);
        assert.strictEqual(state.lists[0]?.items[1]?.done, false);
      }),
  );

  it.effect("moving the marker outside the active group is refused under strict", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.updateItems(1, [{ itemId: "#2", groups: ["#1"] }]);
      yield* store.updateItems(1, [], { next: "#1", strict: true });

      const result = yield* Effect.result(store.updateItems(1, [], { next: "#3" }));
      if (!Result.isFailure(result)) assert.fail("expected a refusal");
      assert.strictEqual(
        Result.getFailure(result).pipe(Option.getOrThrow).reason,
        "StrictBoundary",
      );
      assert.strictEqual((yield* store.state).lists[0]?.markerId, 1);
    }),
  );

  it.effect(
    "clearing the marker is refused when the derived marker would leave the active group",
    () =>
      Effect.gen(function* () {
        const store = yield* TrackerStore;

        yield* store.createList("Work", { initialItems: ["a", "b"] });
        yield* store.updateItems(1, [], { next: "#2", strict: true });

        const result = yield* Effect.result(store.updateItems(1, [], { next: null }));
        if (!Result.isFailure(result)) assert.fail("expected a refusal");
        assert.strictEqual(
          Result.getFailure(result).pipe(Option.getOrThrow).reason,
          "StrictBoundary",
        );
        assert.strictEqual((yield* store.state).lists[0]?.markerId, 2);
      }),
  );

  it.effect("reopening an item outside the active group is allowed under strict", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [{ itemId: "#2", done: true }]);
      yield* store.updateItems(1, [], { next: "#1", strict: true });

      const updated = yield* store.updateItems(1, [{ itemId: "#2", done: false }]);
      assert.strictEqual(updated[0]?.done, false);
    }),
  );

  it.effect("strict never refuses an automatic advance", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b"] });
      yield* store.updateItems(1, [], { next: "#1", strict: true });

      // Completing the marker item advances the marker into another
      // component; strict gates the user's moves, never the tracker's.
      const updated = yield* store.updateItems(1, [{ itemId: "#1", done: true }]);
      assert.strictEqual(updated[0]?.done, true);
      assert.strictEqual((yield* store.state).lists[0]?.markerId, 1);
    }),
  );

  it.effect("a soft list refuses neither completion nor marker move across groups", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", { initialItems: ["a", "b", "c"] });
      yield* store.updateItems(1, [{ itemId: "#2", groups: ["#1"] }]);
      yield* store.updateItems(1, [], { next: "#1" });

      const completed = yield* store.updateItems(1, [{ itemId: "#3", done: true }]);
      assert.strictEqual(completed[0]?.done, true);
      yield* store.updateItems(1, [], { next: "#3" });
      assert.strictEqual((yield* store.state).lists[0]?.markerId, 3);
    }),
  );

  it.effect("a dependency-blocked completion keeps ItemBlocked priority over strict", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("Work", {
        initialItems: ["a", "b", { title: "c", deps: ["Work:2"] }],
      });
      yield* store.updateItems(1, [{ itemId: "#2", groups: ["#3"] }]);
      yield* store.updateItems(1, [], { next: "#1", strict: true });

      const result = yield* Effect.result(store.updateItems(1, [{ itemId: "#3", done: true }]));
      if (!Result.isFailure(result)) assert.fail("expected a refusal");
      assert.strictEqual(Result.getFailure(result).pipe(Option.getOrThrow).reason, "ItemBlocked");
    }),
  );

  it.effect("strict survives every item mutation, not only the batched form", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      // Each mutation rebuilds the item array through `withItems`; a rebuild
      // that forgets `strict` would silently turn the mode off.
      const paths: ReadonlyArray<
        readonly [string, (listId: number) => Effect.Effect<unknown, TrackerError>]
      > = [
        ["addItem", (listId) => store.addItem(listId, "d")],
        ["addItems", (listId) => store.addItems(listId, ["d"])],
        ["updateItem", (listId) => store.updateItem(listId, "#2", { title: "b2" })],
        ["updateItems", (listId) => store.updateItems(listId, [{ itemId: "#2", title: "b3" }])],
        ["removeItem", (listId) => store.removeItem(listId, "#3")],
      ];
      for (const [name, mutate] of paths) {
        const list = yield* store.createList(name, { initialItems: ["a", "b", "c"] });
        yield* store.updateItems(list.id, [], { next: "#1", strict: true });
        yield* Effect.ignore(mutate(list.id));
        const strict = Option.getOrUndefined(
          EffectArray.findFirst((yield* store.state).lists, (entry) => entry.id === list.id),
        )?.strict;
        assert.strictEqual(strict, true, `${name} cleared strict`);
      }
    }),
  );

  it.effect("reset replaces the whole state", () =>
    Effect.gen(function* () {
      const store = yield* TrackerStore;

      yield* store.createList("A");
      const restored = TrackerState.make({
        lists: [TodoList.make({ id: 5, name: "R", items: [] })],
        activeListId: 5,
        nextListId: 6,
      });
      yield* store.reset(restored);

      const state = yield* store.state;
      assert.deepStrictEqual(state, restored);
    }),
  );
});
