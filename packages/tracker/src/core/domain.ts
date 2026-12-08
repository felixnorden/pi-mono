import {
  Array as EffectArray,
  Effect,
  Option,
  Result,
  Schema,
  String as EffectString,
} from "effect";

/**
 * Domain model for the tracker extension.
 *
 * Schema classes double as their own TypeScript types (no separate
 * interfaces). The on-disk / session snapshot is the full `TrackerState`.
 *
 * Items carry a per-list integer `id` and a same-list `deps` list. Both were
 * added after the first release, so decode applies defaults for them and
 * `normalizeSnapshot` tolerates the older item shapes. `migrateState` then
 * turns a decoded snapshot into a state the store can rely on: every item has
 * a real id and every list has a counter above its ids.
 */

/**
 * An item id of 0 means "not assigned yet": a snapshot written before ids
 * existed, or an item whose legacy string id was dropped. `migrateState`
 * assigns the real id (the item's position for a legacy list).
 */
const itemId = Schema.Int.pipe(
  Schema.withDecodingDefaultType(Effect.succeed(0)),
  Schema.withConstructorDefault(Effect.succeed(0)),
);

/** Same-list dependencies, as `listName:id` references. */
const itemDeps = Schema.Array(Schema.String).pipe(
  Schema.withDecodingDefaultType(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/** Same-list group partners, as `listName:id` references; defaults to empty. */
const itemGroups = Schema.Array(Schema.String).pipe(
  Schema.withDecodingDefaultType(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/** The optional longer explanation of an item; defaults to empty. */
const itemDescription = Schema.String.pipe(
  Schema.withDecodingDefaultType(Effect.succeed("")),
  Schema.withConstructorDefault(Effect.succeed("")),
);

/**
 * A declared reference: a path the item must read (optionally narrowed to a
 * symbol or a line span), or a decision topic it depends on.
 */
const declaredReference = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("path"),
    path: Schema.String,
    symbol: Schema.optional(Schema.String),
    span: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("decision"),
    topic: Schema.String,
  }),
]);

/** A document the item will write. */
const declaredProduct = Schema.Struct({ path: Schema.String });

/** Declared references; defaults to empty, so an old item decodes without them. */
const itemRefs = Schema.Array(declaredReference).pipe(
  Schema.withDecodingDefaultType(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/** Declared products; defaults to empty, so an old item decodes without them. */
const itemProduces = Schema.Array(declaredProduct).pipe(
  Schema.withDecodingDefaultType(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

export type DeclaredReference = typeof declaredReference.Type;
export type DeclaredProduct = typeof declaredProduct.Type;

/**
 * Sentinel for a list that stored no item id counter, which means the snapshot
 * was written before item ids existed. `normalizeSnapshot` stamps it so
 * `migrateState` can tell such a list apart and reassign its ids by position.
 */
const LEGACY_ITEM_COUNTER = 0;

/** Per-list counter for the next item id. Strictly increasing, never reused. */
const itemCounter = Schema.Int.pipe(
  Schema.withDecodingDefaultType(Effect.succeed(1)),
  Schema.withConstructorDefault(Effect.succeed(1)),
);

/**
 * The list's chosen next item (`markerId`), or null when nothing is chosen.
 * Optional with a default, so a snapshot written before markers existed loads
 * as "no marker" and the derived marker takes over.
 */
const listMarker = Schema.NullOr(Schema.Int).pipe(
  Schema.withDecodingDefaultType(Effect.succeed(null)),
  Schema.withConstructorDefault(Effect.succeed(null)),
);

/**
 * The list's strict mode. Optional with a default, so an older snapshot loads
 * as soft: it refuses no work.
 */
const listStrict = Schema.Boolean.pipe(
  Schema.withDecodingDefaultType(Effect.succeed(false)),
  Schema.withConstructorDefault(Effect.succeed(false)),
);

export class TodoItem extends Schema.Class<TodoItem, { readonly brand: unique symbol }>(
  "tracker/TodoItem",
)({
  id: itemId,
  title: Schema.String,
  description: itemDescription,
  refs: itemRefs,
  produces: itemProduces,
  done: Schema.Boolean,
  deps: itemDeps,
  groups: itemGroups,
}) {}

export class TodoList extends Schema.Class<TodoList, { readonly brand: unique symbol }>(
  "tracker/TodoList",
)({
  id: Schema.Int,
  name: Schema.String,
  // Strictly-increasing counter ⇒ stable item ids, never reused after deletes.
  nextItemId: itemCounter,
  // The stored next choice; the effective marker is derived from it.
  markerId: listMarker,
  // Strict refuses work outside the active group; soft refuses nothing.
  strict: listStrict,
  items: Schema.Array(TodoItem),
}) {}

export class TrackerState extends Schema.Class<TrackerState, { readonly brand: unique symbol }>(
  "tracker/TrackerState",
)({
  lists: Schema.Array(TodoList),
  // null = no active list (avoids Option in the serialized snapshot)
  activeListId: Schema.NullOr(Schema.Int),
  // Strictly-increasing counter ⇒ stable list ids, never reused after deletes.
  nextListId: Schema.Int,
}) {}

/**
 * Fresh state: no lists, list counter starting at 1.
 *
 * State is always carried as real class instances: `Schema.Class` encode
 * requires instances (its Declaration checks the class marker), and the
 * constructors validate their input (`new TodoItem({ text: 42, ... })` throws).
 */
export const emptyState = (): TrackerState =>
  TrackerState.make({ lists: [], activeListId: null, nextListId: 1 });

// --------------------------------------------------------------------------
// Legacy snapshot tolerance
// --------------------------------------------------------------------------

/** A copy of `item` with a replaced id. */
const withId = (item: TodoItem, id: number): TodoItem =>
  TodoItem.make({
    id,
    title: item.title,
    description: item.description,
    refs: item.refs,
    produces: item.produces,
    done: item.done,
    deps: item.deps,
    groups: item.groups,
  });

/**
 * Reassign ids for one list and return it with a counter above every id.
 *
 * A list carrying the legacy sentinel was written before item ids existed, so
 * its stored ids (if any) mean nothing now: ids are assigned from each item's
 * position, which is what the old `listName:index` references resolved to.
 * Otherwise stored ids are kept and the counter is raised past the highest
 * one, so it never hands out an id twice.
 */
const migrateList = (list: TodoList): TodoList => {
  if (list.nextItemId === LEGACY_ITEM_COUNTER) {
    return TodoList.make({
      id: list.id,
      name: list.name,
      markerId: list.markerId,
      strict: list.strict,
      items: EffectArray.map(list.items, (item, index) => withId(item, index + 1)),
      nextItemId: list.items.length + 1,
    });
  }
  const highest = EffectArray.reduce(list.items, 0, (max, item) => Math.max(max, item.id));
  let counter = Math.max(list.nextItemId, highest + 1);
  const items = EffectArray.map(list.items, (item) => {
    if (item.id !== LEGACY_ITEM_COUNTER) return item;
    // A stray unassigned id (hand-edited snapshot): hand out a fresh one
    // rather than leave an item no reference can reach.
    const assigned = withId(item, counter);
    counter += 1;
    return assigned;
  });
  return TodoList.make({
    id: list.id,
    name: list.name,
    markerId: list.markerId,
    strict: list.strict,
    items,
    nextItemId: counter,
  });
};

/**
 * Make a decoded snapshot safe for the store: every item has a real id and
 * every list has a counter above its ids. Pure; called once per restore.
 */
export const migrateState = (state: TrackerState): TrackerState =>
  TrackerState.make({
    lists: EffectArray.map(state.lists, migrateList),
    activeListId: state.activeListId,
    nextListId: state.nextListId,
  });

/**
 * Drop a legacy `listName:index` string item id so the item decodes as
 * unassigned, and split a legacy `text` into a title and a description. An
 * older format stored the id as a string and the item content as one `text`
 * string; the schema now stores an integer id plus separate `title` and
 * `description` fields, and rejecting the snapshot would lose the whole
 * session.
 */
const normalizeItem = (item: unknown): unknown => {
  if (typeof item !== "object" || item === null || EffectArray.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const next: Record<string, unknown> = { ...record };
  let changed = false;
  if (typeof record.id === "string") {
    delete next.id;
    changed = true;
  }
  if (record.title === undefined && typeof record.text === "string") {
    const newline = Option.getOrElse(EffectString.indexOf(record.text, "\n"), () => -1);
    next.title = newline === -1 ? record.text : EffectString.slice(record.text, 0, newline);
    next.description = newline === -1 ? "" : EffectString.slice(record.text, newline + 1);
    delete next.text;
    changed = true;
  }
  return changed ? next : item;
};

/**
 * Tolerate item shapes written by older versions before the schema sees them.
 *
 * Two older shapes exist, described on `normalizeItem` and on
 * `LEGACY_ITEM_COUNTER`. Anything unrecognizable passes through untouched, so
 * the schema still reports the real error for malformed input.
 */
const normalizeSnapshot = (snapshot: unknown): unknown => {
  if (typeof snapshot !== "object" || snapshot === null || EffectArray.isArray(snapshot)) {
    return snapshot;
  }
  const state = snapshot as Record<string, unknown>;
  if (!EffectArray.isArray(state.lists)) return snapshot;
  let changed = false;
  const lists = EffectArray.map(state.lists, (list) => {
    if (typeof list !== "object" || list === null || EffectArray.isArray(list)) return list;
    const record = list as Record<string, unknown>;
    const next: Record<string, unknown> = { ...record };
    let listChanged = false;
    const rawItems = record.items;
    if (EffectArray.isArray(rawItems)) {
      const items = EffectArray.map(rawItems, normalizeItem);
      if (EffectArray.some(items, (item, index) => item !== rawItems[index])) {
        next.items = items;
        listChanged = true;
      }
    }
    if (typeof record.nextItemId !== "number") {
      next.nextItemId = LEGACY_ITEM_COUNTER;
      listChanged = true;
    }
    if (!listChanged) return list;
    changed = true;
    return next;
  });
  return changed ? { ...state, lists } : snapshot;
};

// --------------------------------------------------------------------------
// Codecs
// --------------------------------------------------------------------------

/**
 * Encode a `TrackerState` into its plain JSON shape (the session snapshot).
 * Guarantees the snapshot is JSON-serializable and schema-valid.
 */
export const encodeState = (state: TrackerState) =>
  Result.getOrThrow(Schema.encodeResult(TrackerState)(state));

/**
 * Encode a `TrackerState` into its plain JSON shape, as an Effect.
 * Fails with `SchemaError` in the error channel instead of throwing.
 */
export const encodeStateEffect = Schema.encodeEffect(TrackerState);

/**
 * Decode an untrusted snapshot (e.g. `data` from a session custom entry)
 * into a validated `TrackerState`. Fails with `SchemaError` on malformed
 * input; unknown extra keys are ignored for forward compatibility, and the
 * legacy item shapes accepted by `normalizeSnapshot` are tolerated.
 *
 * The result is not yet migrated: call `migrateState` (as
 * `TrackerPersistence.restore` does) before handing it to the store.
 */
export const decodeStateEffect = (snapshot: unknown) =>
  Schema.decodeUnknownEffect(TrackerState, { onExcessProperty: "ignore" })(
    normalizeSnapshot(snapshot),
  );
