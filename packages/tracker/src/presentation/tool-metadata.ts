/**
 * Static metadata for the tracker tool: action enum, parameter schema, result
 * contract, and the prompt-facing strings. Everything here is free of runtime
 * state; behavior (execute and rendering) lives in index.ts.
 */
import {
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";
import {
  dependentsOf,
  displayRef,
  formatItemId,
  formatItemRef,
  isBareItemId,
  parseItemRef,
  unsatisfiedDeps,
} from "../core/deps.ts";
import {
  Array as EffectArray,
  Result,
  Schema as EffectSchema,
  Record as EffectRecord,
  Option,
} from "effect";
import type { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import type { EncodedState } from "../core/persistence.ts";

/** A value quoted as JSON, for a refusal message the model reads. */
const quoted = (value: unknown): string =>
  Result.getOrElse(
    EffectSchema.encodeResult(EffectSchema.fromJsonString(EffectSchema.Unknown))(value),
    () => String(value),
  );

/** Tracker tool actions, in the same order as the store operations. */
export const TOOL_ACTIONS = [
  "list",
  "create_list",
  "delete_list",
  "set_active",
  "add_items",
  "update_items",
  "remove_item",
] as const;

export type TrackerToolAction = (typeof TOOL_ACTIONS)[number];

/**
 * The action enum keeps an explicit `type: "string"`. Some providers reject an
 * enum without a type, and TypeBox's `StringEnum` existed for that reason.
 */
const actionSchema: Schema<TrackerToolAction> = {
  type: "string",
  ...oneOf(TOOL_ACTIONS, { description: "Tracker operation to perform" }),
};

export const TRACKER_TOOL_NAME = "tracker";
export const TRACKER_TOOL_LABEL = "Tracker";

/**
 * How an item is declared when it is created: bare text, or an object that
 * also carries the same-list items it must wait for.
 */
const depsSchema = arr(
  str({
    description:
      "A dependency as an item id: #1, or listName:id like Work:1 when the call has no list_id.",
  }),
  {
    description: "Same-list items that must be done before this one.",
  },
);

/** The second edge label: same-list items that share this item's group. */
const groupsSchema = arr(
  str({
    description:
      "A group partner as an item id: #1, or listName:id like Work:1 when the call has no list_id.",
  }),
  {
    description:
      "Same-list items in this item's group. A group edge never changes order and never blocks.",
  },
);

/** The item-title cap. Enforced only at the tool input, never persisted. */
export const TITLE_LIMIT = 200;

const titleField = str({
  description:
    "Item title: one short action line (max 200 characters). Move longer detail into 'description'.",
});

const descriptionField = str({
  description:
    "Optional: the longer explanation of the item. Put the essential detail in the first paragraph.",
});

/** A declared reference: a path (optionally narrowed to a symbol or span) or a decision topic. */
const referenceSchema = union([
  obj({
    kind: lit("path"),
    path: str({ description: "The file path this item must read next." }),
    symbol: opt(str({ description: "A symbol inside the path." })),
    span: opt(str({ description: 'A line span, e.g. "12-14" or "12".' })),
  }),
  obj({
    kind: lit("decision"),
    topic: str({ description: "The decision the item depends on." }),
  }),
]);

const refsSchema = arr(referenceSchema, {
  description:
    "Optional: the files, symbols, regions, or decisions this item must read after the completed item finishes.",
});

const producesSchema = arr(obj({ path: str({ description: "A document the item will write." }) }), {
  description: "Optional: every document this item will write.",
});

/** One new item, as the strict item object both add paths accept. */
const ItemObjectSchema = obj({
  title: titleField,
  description: opt(descriptionField),
  refs: opt(refsSchema),
  produces: opt(producesSchema),
  deps: opt(depsSchema),
  groups: opt(groupsSchema),
});

/** One `update_items` patch: the item id plus the fields to replace. */
const UpdatePatchSchema = obj({
  item_id: str({
    description:
      "The item's number in the list, written #2. Ids are permanent: removing an item does not change the other ids.",
  }),
  title: opt(str({ description: "Replacement title for the item." })),
  description: opt(str({ description: "Replacement description for the item." })),
  refs: opt(refsSchema),
  produces: opt(producesSchema),
  done: opt(bool({ description: "true marks the item done, false reopens it." })),
  deps: opt(
    arr(
      str({
        description:
          "A dependency as an item id: #1, or listName:id like Work:1 when the call has no list_id.",
      }),
      {
        description:
          "Replacement dependency set for this item. Pass [] to clear. Must not form a cycle.",
      },
    ),
  ),
  groups: opt(groupsSchema),
});

/** One item to add, as the tool accepts it. */
export type TrackerItemSpec = Static<typeof ItemObjectSchema>;
/** One update_items patch, as the tool accepts it. */
export type TrackerUpdatePatch = Static<typeof UpdatePatchSchema>;

/**
 * Parameter schema for the tracker tool.
 *
 * The schema enforces *types* (strings, numbers, array shapes, the action
 * enum) but stays permissive about field presence and unknown fields: those
 * are validated at runtime by `validateTrackerCall`, so every incorrect call
 * receives a precise, actionable error message instead of a generic schema
 * rejection.
 */
export const TrackerToolParams = obj(
  {
    action: actionSchema,
    list_id: opt(
      num({
        description:
          "List id, as shown by the list action. Required for delete_list, add_items, and for update_items with items, next or strict; optional for set_active (omit to deselect). Needed with a bare item id (#2); optional with listName:id like Work:2.",
      }),
    ),
    item_id: opt(
      str({
        description:
          "The item's number in the list, written #2. Ids are permanent: removing an item does not change the other ids. A list-qualified id is accepted when the call has no list_id. Required for update_items with a single item's fields and for remove_item.",
      }),
    ),
    name: opt(str({ description: "Name for the new list. Required for create_list." })),
    initial_items: opt(
      arr(ItemObjectSchema, {
        description:
          "For create_list: initial items, each {title, description?, refs?, produces?, deps?, groups?}, added when the list is created.",
        minItems: 1,
      }),
    ),
    activate: opt(
      bool({
        description:
          "For create_list: switch the active list to the new list (defaults to true; pass false to keep the current active list).",
      }),
    ),
    title: opt(
      str({
        description: "For update_items: the replacement title for the item (max 200 characters).",
      }),
    ),
    description: opt(descriptionField),
    refs: opt(refsSchema),
    produces: opt(producesSchema),
    done: opt(
      bool({ description: "For update_items: true marks the item done, false reopens it." }),
    ),
    deps: opt(
      arr(
        str({
          description:
            "A dependency as an item id: #1, or listName:id like Work:1 when the call has no list_id.",
        }),
        {
          description:
            "For update_items: the replacement dependency set (same-list items that must be done first). Pass [] to clear. Must not form a cycle.",
        },
      ),
    ),
    groups: opt(groupsSchema),
    next: opt(
      nullable(
        str({
          description:
            "For update_items: the item to work on next, as an item id (#2) or listName:id like Work:2. Pass null to clear it. Requires list_id.",
        }),
      ),
    ),
    strict: opt(
      bool({
        description:
          "For update_items: true refuses work outside the active group, false allows it. Requires list_id.",
      }),
    ),
    items: opt(
      arr(union([ItemObjectSchema, UpdatePatchSchema]), {
        description:
          "For add_items: the item objects to add, each {title, description?, refs?, produces?, deps?, groups?}. For update_items: one entry per item to change, each with an item_id.",
        minItems: 1,
      }),
    ),
  },
  // Unknown top-level fields are tolerated and reported by `validateTrackerCall`.
  { open: true },
);

export type TrackerToolParams = Static<typeof TrackerToolParams>;

/** Parameters each action accepts (besides `action` itself). */
const ACTION_PARAMS: Readonly<Record<TrackerToolAction, readonly string[]>> = {
  list: [],
  create_list: ["name", "initial_items", "activate"],
  delete_list: ["list_id"],
  set_active: ["list_id"],
  add_items: ["list_id", "items"],
  update_items: [
    "list_id",
    "item_id",
    "title",
    "description",
    "refs",
    "produces",
    "done",
    "deps",
    "groups",
    "next",
    "strict",
    "items",
  ],
  remove_item: ["list_id", "item_id"],
};

/** Outcome of `validateTrackerCall`; on success the params are safe to use. */
export type TrackerCallValidation = Result.Result<TrackerToolParams, string>;

/** A refusal the agent can act on: the message names exactly what to fix. */
const refuse = (message: string): TrackerCallValidation => Result.fail(message);

/** Every title a call declares, in any accepted shape. */
const declaredTitles = (record: Record<string, unknown>): readonly string[] => {
  const titles: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") titles.push(value);
    else if (EffectArray.isArray(value)) EffectArray.forEach(value, collect);
    else if (typeof value === "object" && value !== null) {
      const title = (value as Record<string, unknown>).title;
      if (typeof title === "string") titles.push(title);
    }
  };
  collect(record.title);
  collect(record.initial_items);
  if (EffectArray.isArray(record.items)) {
    for (const patch of record.items) {
      if (typeof patch !== "object" || patch === null) continue;
      const title = (patch as Record<string, unknown>).title;
      if (typeof title === "string") titles.push(title);
    }
  }
  return titles;
};

/** The title-cap error, naming where the detail belongs. */
const titleLimitError = (title: string): string =>
  `Item title is ${title.length} characters, over the ${TITLE_LIMIT}-character limit. ` +
  "Move the detail into 'description'.";

/** The first declared title over the cap, or undefined. */
const firstLongTitle = (record: Record<string, unknown>): string | undefined =>
  Option.getOrUndefined(
    EffectArray.findFirst(declaredTitles(record), (title) => title.length > TITLE_LIMIT),
  );

/** The first malformed declared reference, or null. Names the field to fix. */
const referenceError = (refs: unknown, where = "refs"): string | null => {
  if (refs === undefined) return null;
  if (!EffectArray.isArray(refs)) return `${where} must be an array of declared references`;
  for (const [index, ref] of refs.entries()) {
    if (typeof ref !== "object" || ref === null || EffectArray.isArray(ref)) {
      return `${where}[${index}] must be an object with a 'kind' of "path" or "decision"`;
    }
    const record = ref as Record<string, unknown>;
    if (record.kind === "path") {
      if (typeof record.path !== "string" || record.path.length === 0) {
        return `${where}[${index}] is a path reference and requires a 'path' string`;
      }
    } else if (record.kind === "decision") {
      if (typeof record.topic !== "string" || record.topic.length === 0) {
        return `${where}[${index}] is a decision reference and requires a 'topic' string`;
      }
    } else {
      return `${where}[${index}].kind must be "path" or "decision" (got ${quoted(record.kind)})`;
    }
  }
  return null;
};

/** The first malformed declared product, or null. */
const producesError = (produces: unknown, where = "produces"): string | null => {
  if (produces === undefined) return null;
  if (!EffectArray.isArray(produces)) return `${where} must be an array of declared products`;
  for (const [index, product] of produces.entries()) {
    if (
      typeof product !== "object" ||
      product === null ||
      typeof (product as Record<string, unknown>).path !== "string"
    ) {
      return `${where}[${index}] requires a 'path' string`;
    }
  }
  return null;
};

/** The first declaration problem anywhere in the call, or null. */
const firstDeclarationError = (record: Record<string, unknown>): string | null => {
  const direct = referenceError(record.refs) ?? producesError(record.produces);
  if (direct !== null) return direct;
  const containers = [
    ...(EffectArray.isArray(record.items) ? record.items : []),
    ...(EffectArray.isArray(record.initial_items) ? record.initial_items : []),
  ];
  for (const entry of containers) {
    if (typeof entry !== "object" || entry === null || EffectArray.isArray(entry)) continue;
    const nested = firstDeclarationError(entry as Record<string, unknown>);
    if (nested !== null) return nested;
  }
  return null;
};

/** The first entry that is not an item object with a title, or null. */
const firstItemObjectError = (items: readonly unknown[], where: string): string | null => {
  for (const [index, entry] of items.entries()) {
    if (typeof entry !== "object" || entry === null || EffectArray.isArray(entry)) {
      return `${where}[${index}] must be an item object {title, description?, refs?, produces?, deps?, groups?}`;
    }
    if (typeof (entry as Record<string, unknown>).title !== "string") {
      return `${where}[${index}] requires a 'title' string (one short action line; put longer detail in 'description')`;
    }
  }
  return null;
};

/**
 * The first `add_items` entry that is not an item object with a title, or
 * null. The `items` field is shared with `update_items`, whose entries carry
 * `item_id`; that field belongs to the patch form and is rejected here.
 */
const firstAddEntryError = (items: readonly unknown[]): string | null => {
  for (const [index, entry] of items.entries()) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      !EffectArray.isArray(entry) &&
      (entry as Record<string, unknown>).item_id !== undefined
    ) {
      return `items[${index}] carries 'item_id', which update_items uses; add_items entries are {title, ...}`;
    }
  }
  return firstItemObjectError(items, "items");
};

/** The first `update_items` entry that carries no `item_id`, or null. */
const firstUpdateEntryError = (items: readonly unknown[]): string | null => {
  for (const [index, entry] of items.entries()) {
    if (typeof entry !== "object" || entry === null || EffectArray.isArray(entry)) {
      return `items[${index}] must be an object with an item_id and the fields to change`;
    }
    if (typeof (entry as Record<string, unknown>).item_id !== "string") {
      return `items[${index}] requires an 'item_id' string`;
    }
  }
  return null;
};

/**
 * A bare item id cannot resolve without its list. Refuse it instead of
 * inferring the list from another parameter.
 */
const bareIdWithoutList = (record: Record<string, unknown>): string | null => {
  const itemId = record.item_id;
  if (typeof itemId !== "string" || !isBareItemId(itemId)) return null;
  if (record.list_id !== undefined) return null;
  return `Item ${displayRef(itemId)} needs its list. Pass the 'list_id' parameter.`;
};

/**
 * Runtime validation for a tracker call — the error-nudging layer.
 *
 * The parameter schema only enforces types; this checks what the schema
 * cannot express (presence of required fields per action, unknown fields,
 * the mutually exclusive update_items forms) and returns an actionable error
 * message naming exactly what to fix. `execute` surfaces that message to the
 * agent, so an incorrect call self-corrects on the next attempt.
 */
export function validateTrackerCall(args: unknown): TrackerCallValidation {
  if (typeof args !== "object" || args === null || EffectArray.isArray(args)) {
    return refuse("tracker arguments must be an object with an 'action' field");
  }
  const record = args as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== "string" || !(TOOL_ACTIONS as readonly string[]).includes(action)) {
    return refuse(
      `Unknown tracker action ${quoted(action)}; expected one of: ${EffectArray.join(TOOL_ACTIONS, ", ")}`,
    );
  }
  const typed = action as TrackerToolAction;
  const allowed = ACTION_PARAMS[typed];
  const unexpected = EffectArray.filter(
    EffectRecord.keys(record),
    (key) => key !== "action" && !allowed.includes(key),
  );
  if (unexpected.length > 0) {
    return refuse(
      allowed.length === 0
        ? `tracker ${typed} accepts no parameters; unexpected: ${EffectArray.join(unexpected, ", ")}`
        : `tracker ${typed} does not accept ${EffectArray.join(unexpected, ", ")}; it accepts: ${EffectArray.join(allowed, ", ")}`,
    );
  }
  switch (typed) {
    case "create_list":
      if (record.name === undefined) {
        return refuse("create_list requires the 'name' parameter (the new list's name).");
      }
      if (EffectArray.isArray(record.initial_items)) {
        const problem = firstItemObjectError(record.initial_items, "initial_items");
        if (problem !== null) return refuse(problem);
      }
      break;
    case "delete_list":
      if (record.list_id === undefined) {
        return refuse("delete_list requires the 'list_id' parameter.");
      }
      break;
    case "add_items": {
      if (record.list_id === undefined) {
        return refuse("add_items requires the 'list_id' parameter.");
      }
      if (!EffectArray.isArray(record.items) || record.items.length === 0) {
        return refuse(
          "add_items requires the 'items' parameter: one or more item objects " +
            "{title, description?, refs?, produces?, deps?, groups?}.",
        );
      }
      const problem = firstAddEntryError(record.items);
      if (problem !== null) return refuse(problem);
      break;
    }
    case "update_items": {
      // List-scoped fields apply to the whole list, so they require list_id and
      // are never inferred from an item id.
      const listScoped = EffectArray.filter(
        ["next", "strict"],
        (field) => record[field] !== undefined,
      );
      for (const field of listScoped) {
        if (record.list_id === undefined) {
          return refuse(
            `update_items: '${field}' applies to a whole list; pass the 'list_id' parameter (the list to change).`,
          );
        }
      }
      if (record.next !== undefined && record.next !== null && typeof record.next !== "string") {
        return refuse(
          "update_items: 'next' must be an item id (#2 or listName:id) or null to clear it.",
        );
      }
      if (record.strict !== undefined && typeof record.strict !== "boolean") {
        return refuse("update_items: 'strict' must be true or false.");
      }
      if (record.items !== undefined) {
        // Batch form: list_id + items (id-based, one list).
        if (
          record.item_id !== undefined ||
          record.title !== undefined ||
          record.description !== undefined ||
          record.refs !== undefined ||
          record.produces !== undefined ||
          record.done !== undefined ||
          record.deps !== undefined
        ) {
          return refuse(
            "update_items: pass either item_id with title/description/refs/produces/done/deps (one item) or list_id + items (several items in one list), not both.",
          );
        }
        if (record.list_id === undefined) {
          return refuse(
            "update_items with 'items' requires the 'list_id' parameter (the list whose items are being changed).",
          );
        }
        if (EffectArray.isArray(record.items) && record.items.length === 0) {
          return refuse(
            "update_items: 'items' must not be empty; omit it to change only the list ('next').",
          );
        }
        if (EffectArray.isArray(record.items)) {
          const problem = firstUpdateEntryError(record.items);
          if (problem !== null) return refuse(problem);
        }
      } else if (record.item_id !== undefined) {
        if (record.title !== undefined && typeof record.title !== "string") {
          return refuse(
            "update_items: 'title' must be a single string; use 'items' to change several items in one call.",
          );
        }
        const bare = bareIdWithoutList(record);
        if (bare !== null) return refuse(bare);
      } else if (listScoped.length === 0) {
        return refuse(
          "update_items requires 'item_id' with the item's fields (one item) or 'list_id' with 'items', 'next' or 'strict' (the list itself).",
        );
      }
      break;
    }
    case "remove_item": {
      if (record.item_id === undefined) {
        return refuse("remove_item requires the 'item_id' parameter.");
      }
      const bare = bareIdWithoutList(record);
      if (bare !== null) return refuse(bare);
      break;
    }

    default:
      // list and set_active need nothing beyond `action` (set_active may omit list_id to deselect).
      break;
  }
  const long = firstLongTitle(record);
  if (long !== undefined) return refuse(titleLimitError(long));
  const declaration = firstDeclarationError(record);
  if (declaration !== null) return refuse(declaration);
  return Result.succeed(args as TrackerToolParams);
}

/** Structured result payload attached to tool calls, consumed by the renderers. */
export interface TrackerToolDetails {
  action: TrackerToolAction;
  error?: string | undefined;
  listId?: number | undefined;
  /** `listName:id`, as shown by the list action. */
  itemId?: string | undefined;
  list?: TodoList | undefined;
  /** Items affected by an add_items/update_items call, in creation/patch order. */
  items?: TodoItem[] | undefined;
  /** Full state snapshot, only for the `list` action (for rendering). */
  snapshot?: EncodedState | undefined;
}

/**
 * One applied `update_items` patch, as the advisory helpers need it: the display
 * id plus whatever fields the caller changed.
 */
export interface AppliedUpdatePatch {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly done?: boolean;
  readonly deps?: readonly string[];
}

/**
 * Advisory note for a call that leaves a done item unsatisfied, which the two
 * edit paths can do:
 *
 * - A reopen (`done: false`): the reopen does not cascade, so its done
 *   dependents stay done and are now blocked.
 * - A dependency edit (`deps`): a done item can be given a dependency that is
 *   still open, and nothing else would report it.
 *
 * Returns null when neither applies. Advisory text, never a rejection. Each
 * affected item is named once, so a batch that hits both paths still produces
 * one sentence about it.
 *
 * @param patches the update_items patches that were applied, in call order.
 * @param state the state after the call. A reopen only changes the reopened
 *   item and a dependency edit only changes the patched item, so the other
 *   items' done flags are the same before and after.
 */
export const blockedDoneNote = (
  patches: readonly AppliedUpdatePatch[],
  state: TrackerState,
): string | null => {
  const notes: string[] = [];
  const reported = new Set<string>();
  for (const patch of patches) {
    const parsed = parseItemRef(patch.id);
    if (parsed === null) continue;
    const list = Option.getOrUndefined(
      EffectArray.findFirst(state.lists, (candidate) => candidate.name === parsed.name),
    );
    if (list === undefined) continue;
    const index = Option.getOrElse(
      EffectArray.findFirstIndex(list.items, (item) => item.id === parsed.id),
      () => -1,
    );
    if (index === -1) continue;
    // One key per item, in stored form, so a bare display id never collides.
    const keyOf = (id: number): string => formatItemRef(list.name, id);
    if (patch.done === false) {
      const blocked = EffectArray.filter(
        EffectArray.map(
          EffectArray.filter(
            EffectArray.flatMap(dependentsOf(list, index), (dependent) => {
              const item = list.items[dependent];
              return item === undefined ? [] : [item];
            }),
            (item) => item.done,
          ),
          (item) => item.id,
        ),
        (id) => !reported.has(keyOf(id)),
      );
      if (blocked.length > 0) {
        for (const id of blocked) reported.add(keyOf(id));
        const one = blocked.length === 1;
        notes.push(
          `Note: ${displayRef(patch.id)} is open again, so ${EffectArray.join(EffectArray.map(blocked, formatItemId), ", ")} ` +
            `${one ? "is" : "are"} done but blocked. Reopen or re-plan ${one ? "it" : "them"}.`,
        );
      }
    }
    if (
      patch.deps !== undefined &&
      list.items[index]?.done === true &&
      !reported.has(keyOf(parsed.id))
    ) {
      const open = EffectArray.map(unsatisfiedDeps(list, index), displayRef);
      if (open.length > 0) {
        reported.add(keyOf(parsed.id));
        const one = open.length === 1;
        notes.push(
          `Note: ${displayRef(patch.id)} is done but now waits on ${EffectArray.join(open, ", ")}, ` +
            `${one ? "which is" : "which are"} still open. Reopen it or clear ` +
            `${one ? "that dependency" : "those dependencies"}.`,
        );
      }
    }
  }
  return notes.length === 0 ? null : EffectArray.join(notes, "\n");
};

/**
 * Anti-pattern guard: the tracker guideline says to mark each item done in
 * the same turn it completes and never batch the marking at the end. A call
 * that marks two or more items done at once AND leaves no open items behind is
 * the terminal-batch signature — the agent did all its work, then finished the
 * list in one sweep. Returns a reminder (or null when the call is fine); it is
 * advisory text, never a rejection, so legitimate same-turn multi-completions
 * (when work is still open) still pass silently.
 *
 * @param patches the update_items patches in call order.
 * @param openRemaining number of not-done items across all lists *after* the
 *   call (0 means the batch cleared the whole tracker). Pass undefined when
 *   the post-call state isn't known.
 */
export const doneMarkReminder = (
  patches: readonly { readonly done?: boolean }[],
  openRemaining?: number,
): string | null => {
  const doneCount = EffectArray.filter(patches, (patch) => patch.done ?? false).length;
  // Only the terminal batch — two or more done marks with nothing left open —
  // is flagged. Batches that finish several items while other work remains are
  // normal mid-turn progress and stay quiet. When the post-call open count is
  // unknown (not 0) we stay quiet rather than guess at a terminal batch.
  if (doneCount < 2) return null;
  if (openRemaining !== 0) return null;
  return (
    `Note: this call completed ${doneCount} items and left no open items. ` +
    "Mark each item done in the same turn it completes, not all at the end."
  );
};

const TRACKER_TOOL_DESCRIPTION =
  "Manage todolists and track progress. Use for task lists, checklists, milestones, and step-by-step " +
  "work. Keep tasks in tracker, not in chat or files.\n" +
  "A reference names a file, symbol, region, or decision the item must read next. A product names " +
  "a document the item will write.\n" +
  "Two items share a group when a dependency or a groups field connects them. The active group is " +
  "the group that holds the next item.\n" +
  "A list can be strict. Strict refuses completing an item outside the active group, and moving " +
  "next outside it. It also refuses clearing next when the tracker would move it out. The error " +
  "names the group. Reopening is never refused.\n" +
  "An item that other items depend on cannot be removed until those dependencies change. A deps " +
  "edit can leave a done item waiting: the result notes any done item left unsatisfied.\n" +
  "The list action prints one line per list, as [1] Work — 2/5 (active) — Strict: on, then one " +
  "row per item, as [x] #2: title. An open row carries a group tag, as ‹1›, once a list has a " +
  "group edge.\n" +
  "Below the rows come Ready now: #1, #2, or Ready now: (none), then Next: #2 (set) when you " +
  "chose it or (auto) when the tracker moved it. A list with no dependency prints no Ready now " +
  "line.\n" +
  "A row ends (blocked by #1) when an open item waits. A row ends (waiting on #1) when a done " +
  "item's dependency is open.\n" +
  "Each action accepts only its own parameters; any other argument is rejected with the list it " +
  "accepts.\n" +
  "- list: no parameters\n" +
  "- create_list: name, initial_items, activate\n" +
  "- delete_list: list_id; remove_item: item_id\n" +
  "- set_active: list_id, or omit it to hide the widget\n" +
  "- add_items: list_id and items; each entry is {title, description?, refs?, produces?, deps?, " +
  "groups?}\n" +
  "- update_items: one item with item_id, or list_id and items; add next and strict to the " +
  "list_id call. Never mix the two forms. deps and groups replace the whole set; pass [] to " +
  "clear. Items are applied in order, so later items win and a blocker can be completed in the " +
  "same call.\n" +
  'Example: update_items list_id=2 items=[{item_id: "Work:2", done: true}, {item_id: "Work:3", ' +
  'deps: ["Work:1"]}]\n' +
  "Before you plan a body of work, load the tracker-workflow skill.";

const TRACKER_TOOL_PROMPT_SNIPPET =
  "Manage todolists and track progress: create lists with initial items, then add, change, remove " +
  "and complete items.";

const TRACKER_TOOL_PROMPT_GUIDELINES = [
  "Use tracker for todo lists, checklists, and multi-step work. Put progress in tracker, not in prose.",
  "Break work into tracker items up front. One item per deliverable.",
  "Plan work with the tracker by loading the tracker-workflow skill.",
  "Mark each tracker item done in the same turn it completes. Never mark them all done at the end.",
  "Add and change related tracker items in one call. Use add_items with items, or update_items with list_id and items.",
  "Before starting work, call tracker with action list. Work from the list, not from memory. Re-check it when the task drifts.",
  "Copy tracker item ids from the list action output, as listName:id (e.g. Work:2). Ids are permanent, so a reference stays valid after a removal.",
  "Give a tracker item references for what it must read next. Give it products for the documents it will write. Both let tracker keep the next step moving after completed work leaves the context.",
  "Give a tracker item dependencies when it must wait for another item. Pass deps on the item, or use the {title, deps} form.",
  "Dependencies in tracker live in the same list and must not form a cycle.",
  "Pick up an unblocked tracker item. Completing a blocked item fails, so finish its dependencies first.",
  "Set the next item with update_items list_id + next, or leave it and follow the item the tracker names.",
  "When a tracker call fails, read the error and fix what it names. Retry with corrected parameters in the same turn; never repeat the same failing call.",
  "Pass activate: false to keep the tracker's current list when you create another.",
  "Use set_active to show a tracker list in the widget, or omit list_id to hide it.",
];

/** Metadata block spread into `pi.registerTool` in index.ts. */
export const TRACKER_TOOL_METADATA = {
  name: TRACKER_TOOL_NAME,
  label: TRACKER_TOOL_LABEL,
  description: TRACKER_TOOL_DESCRIPTION,
  promptSnippet: TRACKER_TOOL_PROMPT_SNIPPET,
  promptGuidelines: TRACKER_TOOL_PROMPT_GUIDELINES,
  parameters: TrackerToolParams,
  executionMode: "sequential",
} as const;
