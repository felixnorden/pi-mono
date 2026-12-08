/* oxlint-disable effecttsgo/instance-of-schema -- this file asserts class identity, which a structural check cannot prove */
import { assert, it } from "@effect/vitest";
import { jsonText, jsonValue, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Array as EffectArray, Effect, Option, Result } from "effect";
import { migrationStateArbitrary, trackerStateArbitrary } from "../../test-support/generators.ts";
import {
  decodeStateEffect,
  emptyState,
  encodeState,
  migrateState,
  TodoItem,
  TodoList,
  TrackerState,
} from "./domain.ts";

/**
 * Round-trip helpers compare *encoded* forms (plain JSON) instead of decoded
 * values, because `Schema.Class` decode produces class instances while the
 * fixtures are plain object literals — encoding both sides normalizes them.
 */
const roundTripsTo = (state: TrackerState, snapshot: unknown) =>
  assert.deepStrictEqual(encodeState(decodeOrThrow(snapshot)), encodeState(state));

const decodeOrThrow = (snapshot: unknown): TrackerState =>
  Effect.runSync(decodeStateEffect(snapshot));

/** A realistic two-list state used by several tests. */
const sampleState = (): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        nextItemId: 3,
        items: [
          TodoItem.make({ id: 1, title: "write plan", done: true }),
          TodoItem.make({ id: 2, title: "implement tracker", done: false }),
        ],
      }),
      TodoList.make({
        id: 2,
        name: "Home",
        nextItemId: 2,
        items: [TodoItem.make({ id: 1, title: "water plants", done: false })],
      }),
    ],
    activeListId: 1,
    nextListId: 3,
  });

it("emptyState produces the canonical empty snapshot", () => {
  assert.deepStrictEqual(encodeState(emptyState()), {
    lists: [],
    activeListId: null,
    nextListId: 1,
  });
});

it.prop(
  "any tracker state round-trips through encode and decode",
  { state: trackerStateArbitrary },
  ({ state }) => {
    // Compare encoded forms: decoding applies the schema's defaults, so the
    // decoded value diffs from the fixture on those fields.
    assert.deepStrictEqual(encodeState(decodeOrThrow(encodeState(state))), encodeState(state));
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "an encoded tracker snapshot is plain JSON",
  { state: trackerStateArbitrary },
  ({ state }) => {
    const encoded = encodeState(state);
    assert.deepStrictEqual(jsonValue(jsonText(encoded)), encoded);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("encoded snapshots carry item ids, deps, and the list counter", () => {
  const encoded = encodeState(sampleState());
  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    encoded.lists[0]?.items.map((i) => [i.id, i.deps]),
    [
      [1, []],
      [2, []],
    ],
  );
  assert.strictEqual(encoded.lists[0]?.nextItemId, 3);
});

it("decoded values are real class instances", () => {
  const decoded = decodeOrThrow(encodeState(sampleState()));
  const firstItem = decoded.lists[0]?.items[0];
  assert(firstItem instanceof TodoItem);
  assert(decoded.lists[0] instanceof TodoList);
  assert(decoded instanceof TrackerState);
});

it("constructors validate their input", () => {
  // Invalid types / missing fields throw at construction time. (The invalid
  // inputs are cast because the constructor signature is already typed.)
  assert.throws(() => TodoItem.make({ title: 42, done: false } as never));
  assert.throws(() => TodoItem.make({ title: "x" } as never));
  assert.throws(() => TrackerState.make({} as never));
});

it("an old snapshot without a marker decodes to no marker and still round-trips", () => {
  const snapshot = {
    lists: [
      { id: 1, name: "Work", nextItemId: 2, items: [{ id: 1, title: "x", done: false, deps: [] }] },
    ],
    activeListId: 1,
    nextListId: 2,
  };

  const decoded = decodeOrThrow(snapshot);

  assert.strictEqual(decoded.lists[0]?.markerId, null);
  assert.strictEqual(encodeState(decoded).lists[0]?.markerId ?? null, null);
  assert.strictEqual(migrateState(decoded).lists[0]?.markerId, null);
});

it("an old snapshot without strict decodes to soft", () => {
  const snapshot = {
    lists: [
      {
        id: 1,
        name: "Work",
        nextItemId: 2,
        markerId: null,
        items: [{ id: 1, title: "x", done: false, deps: [] }],
      },
    ],
    activeListId: 1,
    nextListId: 2,
  };

  const decoded = decodeOrThrow(snapshot);

  assert.strictEqual(decoded.lists[0]?.strict, false);
  assert.strictEqual(migrateState(decoded).lists[0]?.strict, false);
});

it("a stored marker survives migration", () => {
  const state = TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        nextItemId: 2,
        markerId: 1,
        strict: true,
        items: [TodoItem.make({ id: 1, title: "x", done: false })],
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });

  assert.strictEqual(migrateState(state).lists[0]?.markerId, 1);
  assert.strictEqual(migrateState(state).lists[0]?.strict, true);
  assert.strictEqual(decodeOrThrow(encodeState(state)).lists[0]?.markerId, 1);
  assert.strictEqual(decodeOrThrow(encodeState(state)).lists[0]?.strict, true);
});

it("activeListId: null round-trips as null (not undefined)", () => {
  const decoded = decodeOrThrow(encodeState(emptyState()));
  assert(decoded.activeListId === null);
  assert("activeListId" in encodeState(decoded));
  assert.strictEqual(encodeState(decoded).activeListId, null);
});

it("unknown extra keys are ignored (forward compatibility)", () => {
  const state = sampleState();
  const encoded = encodeState(state);
  const snapshot = { ...encoded, futureKey: { anything: 1 } };
  // An extra key inside a valid list object is tolerated too.
  const listWithExtra = { ...encoded.lists[0]!, extra: true };
  const nested = { ...encoded, lists: [listWithExtra, ...encoded.lists.slice(1)] };
  roundTripsTo(state, snapshot);
  roundTripsTo(state, nested);
});

it("rejects a snapshot with the wrong field type", () => {
  const result = Effect.result(decodeStateEffect({ lists: 42 })).pipe(Effect.runSync);
  if (!Result.isFailure(result)) assert.fail("expected a failure");
  const failure = Result.getFailure(result).pipe(Option.getOrThrow);
  assert.strictEqual(failure._tag, "SchemaError");
  assert.match(failure.message, /lists/i);
});

it("rejects a snapshot with an invalid item field", () => {
  const bad = {
    lists: [{ id: 1, name: "Work", items: [{ title: "x", done: "yes" }] }],
    activeListId: null,
    nextListId: 2,
  };
  const result = Effect.result(decodeStateEffect(bad)).pipe(Effect.runSync);
  if (!Result.isFailure(result)) assert.fail("expected a failure");
});

it("drops a legacy string item id so old sessions stay loadable", () => {
  // An older format stored the item id as a "listName:index" string. The
  // schema now stores an integer id, so a string id is dropped before decode:
  // the item decodes as unassigned and migrateState gives it its position.
  const legacy = {
    lists: [{ id: 1, name: "Work", items: [{ id: "Work:1", text: "x", done: false }] }],
    activeListId: null,
    nextListId: 2,
    nextItemId: 9,
  };
  const decoded = decodeOrThrow(legacy);
  assert.deepStrictEqual(decoded.lists[0]?.items, [TodoItem.make({ title: "x", done: false })]);
});

it("splits a legacy text item into a title and a description", () => {
  const legacy = {
    lists: [
      {
        id: 1,
        name: "Work",
        items: [{ id: 1, text: "Short title\nMore detail", done: false, deps: [] }],
      },
    ],
    activeListId: null,
    nextListId: 2,
  };
  const migrated = migrateState(decodeOrThrow(legacy));
  const item = migrated.lists[0]!.items[0]!;
  assert.strictEqual(item.title, "Short title");
  assert.strictEqual(item.description, "More detail");
});

it("a single-line legacy text item becomes a title with an empty description", () => {
  const legacy = {
    lists: [
      { id: 1, name: "Work", items: [{ id: 1, text: "Just a title", done: false, deps: [] }] },
    ],
    activeListId: null,
    nextListId: 2,
  };
  const migrated = migrateState(decodeOrThrow(legacy));
  const item = migrated.lists[0]!.items[0]!;
  assert.strictEqual(item.title, "Just a title");
  assert.strictEqual(item.description, "");
});

it("enforces Int list ids (fractional ids are rejected)", () => {
  const bad = {
    lists: [{ id: 1.5, name: "Work", items: [] }],
    activeListId: null,
    nextListId: 2,
  };
  const result = Effect.result(decodeStateEffect(bad)).pipe(Effect.runSync);
  if (!Result.isFailure(result)) assert.fail("expected a failure");
});

it("rejects a snapshot missing required fields", () => {
  const result = Effect.result(decodeStateEffect({ lists: [] })).pipe(Effect.runSync);
  if (!Result.isFailure(result)) assert.fail("expected a failure");
});

it("rejects non-object input", () => {
  for (const bad of ["not json", 42, null, undefined, [1, 2]]) {
    const result = Effect.result(decodeStateEffect(bad)).pipe(Effect.runSync);
    if (!Result.isFailure(result)) assert.fail(`expected ${jsonText(bad)} to fail`);
  }
});

it.prop(
  "migration gives every item a positive id",
  { state: migrationStateArbitrary },
  ({ state }) => {
    for (const list of migrateState(state).lists) {
      assert(EffectArray.every(list.items, (item) => item.id >= 1));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "migration leaves each list counter above the highest item id",
  { state: migrationStateArbitrary },
  ({ state }) => {
    for (const list of migrateState(state).lists) {
      assert(list.nextItemId > Math.max(0, ...EffectArray.map(list.items, (item) => item.id)));
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "migration is idempotent",
  { state: migrationStateArbitrary },
  ({ state }) => {
    assert.deepStrictEqual(
      encodeState(migrateState(migrateState(state))),
      encodeState(migrateState(state)),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "migration preserves titles, completion flags, descriptions, references and dependencies",
  { state: migrationStateArbitrary },
  ({ state }) => {
    const migrated = migrateState(state);
    assert.strictEqual(migrated.lists.length, state.lists.length);
    for (const [listIndex, list] of state.lists.entries()) {
      const after = migrated.lists[listIndex]!;
      assert.strictEqual(after.items.length, list.items.length);
      for (const [position, item] of list.items.entries()) {
        const kept = after.items[position]!;
        assert.strictEqual(kept.title, item.title);
        assert.strictEqual(kept.done, item.done);
        assert.strictEqual(kept.description, item.description);
        assert.deepStrictEqual(kept.refs, item.refs);
        assert.deepStrictEqual(kept.produces, item.produces);
        assert.deepStrictEqual(kept.deps, item.deps);
      }
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
