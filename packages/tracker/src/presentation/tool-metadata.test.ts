import {
  Array as EffectArray,
  Option,
  Result,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { describe, expect, it } from "vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { compile } from "@earendil-works/pi-schema";
import { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import {
  TOOL_ACTIONS,
  TRACKER_TOOL_METADATA,
  TRACKER_TOOL_NAME,
  TITLE_LIMIT,
  TrackerToolParams,
  type TrackerCallValidation,
  doneMarkReminder,
  blockedDoneNote,
  validateTrackerCall,
} from "./tool-metadata.ts";

const paramsCheck = compile(TrackerToolParams);

/** True when the call passed validation. */
const accepted = (validation: TrackerCallValidation): boolean => Result.isSuccess(validation);

/** The refusal message; fails when the call was accepted instead. */
const refusal = (validation: TrackerCallValidation): string => {
  if (Result.isSuccess(validation)) throw new Error("expected a refusal");
  return validation.failure;
};

describe("tracker tool parameter schema", () => {
  it("accepts valid parameters for every action", () => {
    const valid: Array<Record<string, unknown>> = [
      { action: "list" },
      { action: "create_list", name: "Work" },
      { action: "create_list", name: "Work", activate: true },
      { action: "create_list", name: "Work", activate: false },
      {
        action: "create_list",
        name: "Work",
        initial_items: [{ title: "Fix bug" }, { title: "Write test" }],
      },
      {
        action: "create_list",
        name: "Work",
        initial_items: [{ title: "Fix bug" }],
        activate: false,
      },
      { action: "delete_list", list_id: 1 },
      { action: "set_active", list_id: 1 },
      { action: "set_active" },
      { action: "add_items", list_id: 1, items: [{ title: "Fix bug" }] },
      { action: "add_items", list_id: 1, items: [{ title: "Fix bug" }, { title: "Write test" }] },
      { action: "update_items", item_id: "Work:2", title: "New text", done: true },
      { action: "update_items", item_id: "Work:2" },
      {
        action: "update_items",
        list_id: 1,
        items: [
          { item_id: "Work:1", done: true },
          { item_id: "Work:2", title: "New text" },
        ],
      },
      { action: "remove_item", item_id: "Work:2" },
    ];
    for (const params of valid) {
      expect(paramsCheck.check(params), jsonText(params)).toBe(true);
    }
  });

  it("rejects unknown actions", () => {
    expect(paramsCheck.check({ action: "bogus" })).toBe(false);
    expect(paramsCheck.check({})).toBe(false);
  });

  it("rejects wrong parameter types", () => {
    expect(
      paramsCheck.check({
        action: "add_items",
        list_id: "one",
        items: [{ title: "x" }],
      }),
    ).toBe(false);
    expect(paramsCheck.check({ action: "create_list", name: 42 })).toBe(false);
    expect(paramsCheck.check({ action: "create_list", activate: "yes" })).toBe(false);
    expect(paramsCheck.check({ action: "update_items", done: "yes" })).toBe(false);
    expect(paramsCheck.check({ action: "add_items", list_id: 1, items: [1, "x"] })).toBe(false);
    expect(
      paramsCheck.check({
        action: "update_items",
        list_id: 1,
        items: [{ item_id: 1, done: "yes" }],
      }),
    ).toBe(false);
    expect(
      paramsCheck.check({
        // index inside the batch is the old positional field; patch objects are strict.
        action: "update_items",
        list_id: 1,
        items: [{ index: 1, done: true }],
      }),
    ).toBe(false);
    expect(paramsCheck.check({ action: "update_items", item_id: 2 })).toBe(false); // ids are strings
  });

  it("rejects empty batch arrays", () => {
    expect(paramsCheck.check({ action: "add_items", list_id: 1, items: [] })).toBe(false);
    expect(paramsCheck.check({ action: "update_items", items: [] })).toBe(false);
    expect(paramsCheck.check({ action: "create_list", name: "Work", initial_items: [] })).toBe(
      false,
    );
    expect(paramsCheck.check({ action: "create_list", name: "Work", initial_items: [1] })).toBe(
      false,
    );
    expect(paramsCheck.check({ action: "set_active", list_id: "one" })).toBe(false);
  });
});

describe("validateTrackerCall (error-nudging layer)", () => {
  it("accepts every valid call shape", () => {
    const valid: Array<Record<string, unknown>> = [
      { action: "list" },
      { action: "create_list", name: "Work" },
      {
        action: "create_list",
        name: "Work",
        initial_items: [{ title: "a" }, { title: "b" }],
        activate: false,
      },
      { action: "delete_list", list_id: 1 },
      { action: "set_active" },
      { action: "set_active", list_id: 1 },
      { action: "add_items", list_id: 1, items: [{ title: "x" }] },
      { action: "add_items", list_id: 1, items: [{ title: "a" }, { title: "b" }] },
      { action: "update_items", item_id: "Work:2" },
      { action: "update_items", item_id: "Work:2", title: "x", done: true },
      { action: "update_items", list_id: 1, items: [{ item_id: "Work:2", done: true }] },
      { action: "remove_item", item_id: "Work:2" },
    ];
    for (const call of valid) {
      const result = validateTrackerCall(call);
      expect(accepted(result), jsonText(call)).toBe(true);
    }
  });

  it("nudges on unknown fields with the accepted parameter list", () => {
    const result = validateTrackerCall({ action: "create_list", name: "Work", list_id: 1 });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("list_id");
    expect(refusal(result)).toContain("name");
    expect(refusal(result)).toContain("initial_items");
    expect(refusal(result)).toContain("activate");

    const bare = validateTrackerCall({ action: "list", name: "x" });
    expect(accepted(bare)).toBe(false);
    expect(refusal(bare)).toContain("accepts no parameters");

    // The old numeric contract (list_id + numeric item_id) is enforced by the
    // schema (item_id must be a string), not here; the mixed-form and
    // missing-list_id nudges below cover the batch contract.
    const batch = validateTrackerCall({
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "Work:2", done: true }],
    });
    expect(accepted(batch)).toBe(true);
  });

  it("nudges on missing required fields", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ action: "create_list" }, "'name'"],
      [{ action: "delete_list" }, "'list_id'"],
      [{ action: "add_items", list_id: 1 }, "'items'"],
      [{ action: "add_items", items: [{ title: "x" }] }, "'list_id'"],
      [{ action: "update_items" }, "'item_id'"],
      [{ action: "remove_item" }, "'item_id'"],
    ];
    for (const [call, expected] of cases) {
      const result = validateTrackerCall(call);
      expect(accepted(result), jsonText(call)).toBe(false);
      expect(refusal(result), jsonText(call)).toContain(expected);
    }
  });

  it("nudges on mixed update_items forms and an array title", () => {
    const mixed = validateTrackerCall({
      action: "update_items",
      item_id: "Work:2",
      items: [{ item_id: "Work:3" }],
    });
    expect(accepted(mixed)).toBe(false);
    expect(refusal(mixed)).toContain("not both");

    const missingList = validateTrackerCall({
      action: "update_items",
      items: [{ item_id: "Work:1", done: true }],
    });
    expect(accepted(missingList)).toBe(false);
    expect(refusal(missingList)).toContain("list_id");

    const arrayText = validateTrackerCall({
      action: "update_items",
      item_id: "Work:2",
      title: ["a"],
    });
    expect(accepted(arrayText)).toBe(false);
    expect(refusal(arrayText)).toContain("single string");
  });

  it("rejects top-level refs and produces on the update_items batch form", () => {
    // The batch form carries refs/produces inside each item. A top-level
    // refs/produces alongside `items` used to pass validation and was then
    // dropped, so the call reported success without the declaration.
    const extras = [
      { refs: [{ kind: "path", path: "src/a.ts" }] },
      { produces: [{ path: "out.md" }] },
    ] as const;
    for (const extra of extras) {
      const result = validateTrackerCall({
        action: "update_items",
        list_id: 1,
        items: [{ item_id: "Work:2", done: true }],
        ...extra,
      });
      expect(accepted(result), jsonText(extra)).toBe(false);
      expect(refusal(result)).toContain("not both");
    }
  });

  it("accepts add_items item objects and rejects a bare string or the old title container", () => {
    expect(
      accepted(
        validateTrackerCall({ action: "add_items", list_id: 1, items: [{ title: "Wire it" }] }),
      ),
    ).toBe(true);
    expect(
      accepted(
        validateTrackerCall({
          action: "add_items",
          list_id: 1,
          items: [
            {
              title: "Wire it",
              description: "detail",
              refs: [{ kind: "path", path: "src/a.ts" }],
              produces: [{ path: "out.md" }],
              deps: ["Work:1"],
            },
          ],
        }),
      ),
    ).toBe(true);

    // Every entry is an item object with a title.
    expect(accepted(validateTrackerCall({ action: "add_items", list_id: 1, items: ["a"] }))).toBe(
      false,
    );
    // The old title container is an unknown parameter now.
    const old = validateTrackerCall({ action: "add_items", list_id: 1, title: "Wire it" });
    expect(accepted(old)).toBe(false);
    expect(refusal(old)).toContain("items");
  });

  it("rejects an add_items entry that carries an item_id", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ item_id: "Work:1", title: "a" }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("item_id");
  });

  it("rejects an update_items entry without an item_id", () => {
    const result = validateTrackerCall({
      action: "update_items",
      list_id: 1,
      items: [{ title: "a" }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("item_id");
  });

  it("requires a title string in each add_items entry and points at the description", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ description: "x" }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("title");
    expect(refusal(result)).toContain("description");
  });

  it("rejects a bare string in create_list's initial_items", () => {
    const result = validateTrackerCall({
      action: "create_list",
      name: "Work",
      initial_items: ["a"],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("item object");
  });

  it("rejects a title over the cap and names the description", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: EffectString.repeat("a", TITLE_LIMIT + 1) }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain(String(TITLE_LIMIT));
    expect(refusal(result)).toContain("description");
    // The cap is inclusive: a title at the limit passes.
    expect(
      accepted(
        validateTrackerCall({
          action: "add_items",
          list_id: 1,
          items: [{ title: EffectString.repeat("a", TITLE_LIMIT) }],
        }),
      ),
    ).toBe(true);
  });

  it("rejects an over-cap title in create_list's initial_items", () => {
    const result = validateTrackerCall({
      action: "create_list",
      name: "Work",
      initial_items: [{ title: EffectString.repeat("a", TITLE_LIMIT + 1) }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain(String(TITLE_LIMIT));
    expect(refusal(result)).toContain("description");
  });

  it("rejects a reference without a kind, naming the accepted kinds", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: "x", refs: [{ path: "src/a.ts" }] }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("kind");
    expect(refusal(result)).toContain("path");
    expect(refusal(result)).toContain("decision");
  });

  it("rejects a path reference without a path", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: "x", refs: [{ kind: "path", symbol: "route" }] }],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("path");
  });

  it("accepts declared references and products in every shape", () => {
    const calls: Array<Record<string, unknown>> = [
      {
        action: "add_items",
        list_id: 1,
        items: [{ title: "x", refs: [{ kind: "path", path: "src/a.ts" }] }],
      },
      {
        action: "add_items",
        list_id: 1,
        items: [{ title: "x", refs: [{ kind: "decision", topic: "t" }] }],
      },
      {
        action: "add_items",
        list_id: 1,
        items: [{ title: "x", produces: [{ path: "docs/a.md" }] }],
      },
      {
        action: "create_list",
        name: "W",
        initial_items: [{ title: "a", refs: [{ kind: "decision", topic: "t" }] }],
      },
      { action: "update_items", item_id: "W:1", refs: [{ kind: "path", path: "src/a.ts" }] },
      {
        action: "update_items",
        list_id: 1,
        items: [{ item_id: "W:1", produces: [{ path: "a.md" }] }],
      },
    ];
    for (const call of calls) {
      expect(paramsCheck.check(call), jsonText(call)).toBe(true);
      expect(accepted(validateTrackerCall(call)), jsonText(call)).toBe(true);
    }
  });

  it("carries the reference guidance in the tool description", () => {
    // The field shapes live in the schema, which the model receives with the
    // call. The description states what a reference and a product are.
    const description = TRACKER_TOOL_METADATA.description;
    expect(description).toMatch(/A reference names/);
    expect(description).toMatch(/A product names/);
  });

  /** Every `description` string in the parameter schema, in declaration order. */
  const schemaDescriptions = (value: unknown, collected: string[] = []): string[] => {
    if (EffectArray.isArray(value)) {
      for (const entry of value) schemaDescriptions(entry, collected);
      return collected;
    }
    if (typeof value !== "object" || value === null) return collected;
    for (const [key, entry] of EffectRecord.toEntries(value as Record<string, unknown>)) {
      if (key === "description" && typeof entry === "string") collected.push(entry);
      else schemaDescriptions(entry, collected);
    }
    return collected;
  };

  it("keeps the title rule in the schema field the model receives", () => {
    // The description stopped repeating the field shapes, so the guard follows
    // the title rule to its new home instead of dropping it.
    const fields = schemaDescriptions(TRACKER_TOOL_METADATA.parameters);
    expect(
      EffectArray.some(fields, (text) => EffectString.includes(text, "one short action line")),
    ).toBe(true);
    expect(
      EffectArray.some(fields, (text) => EffectString.includes(text, "max 200 characters")),
    ).toBe(true);
  });

  it("nudges on unknown actions and non-object args", () => {
    const unknown = validateTrackerCall({ action: "bogus" });
    expect(accepted(unknown)).toBe(false);
    expect(refusal(unknown)).toContain("bogus");
    expect(refusal(unknown)).toContain(EffectArray.join(TOOL_ACTIONS, ", "));
    expect(accepted(validateTrackerCall("nope"))).toBe(false);
    expect(accepted(validateTrackerCall(undefined))).toBe(false);
    expect(accepted(validateTrackerCall([1]))).toBe(false);
  });

  it("accepts dependency declarations in every shape that supports them", () => {
    const valid: Array<Record<string, unknown>> = [
      { action: "create_list", name: "Work", initial_items: [{ title: "a", deps: ["Work:1"] }] },
      {
        action: "create_list",
        name: "Work",
        initial_items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
      },
      { action: "add_items", list_id: 1, items: [{ title: "b", deps: ["Work:1"] }] },
      {
        action: "add_items",
        list_id: 1,
        items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
      },
      { action: "update_items", item_id: "Work:2", deps: ["Work:1"] },
      { action: "update_items", item_id: "Work:2", deps: [] },
      { action: "update_items", list_id: 1, items: [{ item_id: "Work:2", deps: ["Work:1"] }] },
    ];
    for (const call of valid) {
      expect(paramsCheck.check(call), jsonText(call)).toBe(true);
      const result = validateTrackerCall(call);
      expect(accepted(result), jsonText(call)).toBe(true);
    }
  });

  it("rejects a deps list on an action that does not accept one", () => {
    const result = validateTrackerCall({ action: "remove_item", item_id: "Work:1", deps: [] });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("deps");
    expect(refusal(result)).toContain("item_id");
  });

  it("rejects a top-level deps list on add_items", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: "a" }],
      deps: ["Work:1"],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("deps");
  });

  it("rejects a batch entry that carries both an item_id and a stray index", () => {
    expect(
      paramsCheck.check({
        action: "update_items",
        list_id: 1,
        items: [{ item_id: "Work:1", index: 1, deps: [] }],
      }),
    ).toBe(false);
  });
});

describe("bare item ids", () => {
  it("list_id is required for a bare id and optional for a qualified one", () => {
    const valid = [
      { action: "remove_item", list_id: 1, item_id: "#2" },
      { action: "update_items", list_id: 1, item_id: "#2", done: true },
      { action: "remove_item", item_id: "Work:2" },
    ];
    for (const call of valid) {
      expect(paramsCheck.check(call), jsonText(call)).toBe(true);
      expect(accepted(validateTrackerCall(call)), jsonText(call)).toBe(true);
    }

    const bare = { action: "remove_item", item_id: "#2" };
    const result = validateTrackerCall(bare);
    expect(accepted(result), jsonText(bare)).toBe(false);
    expect(refusal(result)).toContain("list_id");
  });

  it("the needs-list message names the bare id in output form", () => {
    for (const itemId of ["9", "#9"]) {
      const result = validateTrackerCall({ action: "remove_item", item_id: itemId });
      expect(accepted(result), itemId).toBe(false);
      {
        expect(refusal(result), itemId).toBe(
          "Item #9 needs its list. Pass the 'list_id' parameter.",
        );
      }
    }
  });

  it("a bare item id on the update_items scalar form needs the list name", () => {
    const result = validateTrackerCall({ action: "update_items", item_id: "#2", done: true });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("list_id");
    expect(
      accepted(
        validateTrackerCall({ action: "update_items", list_id: 1, item_id: "#2", done: true }),
      ),
    ).toBe(true);
    expect(
      accepted(validateTrackerCall({ action: "update_items", item_id: "Work:2", done: true })),
    ).toBe(true);
  });

  it("deps and groups accept a bare id when list_id is present", () => {
    const result = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: "a" }, { title: "b", deps: ["#1"] }],
    });
    expect(accepted(result)).toBe(true);
  });

  it("the item_id description names #2", () => {
    const properties = (
      TrackerToolParams as unknown as {
        readonly properties?: Record<string, { readonly description?: string }>;
      }
    ).properties;
    const description = properties?.item_id?.description ?? "";
    expect(description).toContain("#2");
    expect(description).not.toContain("Work:2");
  });
});

describe("groups (the second edge label)", () => {
  it("item objects and item patches accept groups", () => {
    const added = validateTrackerCall({
      action: "add_items",
      list_id: 1,
      items: [{ title: "a" }, { title: "b", groups: ["#1"] }],
    });
    expect(accepted(added)).toBe(true);

    const patched = validateTrackerCall({
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "#1", groups: ["#2"] }],
    });
    expect(accepted(patched)).toBe(true);

    const scalar = validateTrackerCall({
      action: "update_items",
      list_id: 1,
      item_id: "#1",
      groups: ["#2"],
    });
    expect(accepted(scalar)).toBe(true);
  });

  it("enumerates groups in the item copy", () => {
    const description = TRACKER_TOOL_METADATA.description;
    expect(description).toContain("groups");
  });

  it("rejects groups on an action that does not accept an item patch", () => {
    const result = validateTrackerCall({
      action: "remove_item",
      list_id: 1,
      item_id: "#1",
      groups: [],
    });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("groups");
  });
});

describe("the copy names what the tool has", () => {
  const description = TRACKER_TOOL_METADATA.description;

  it("states the group tag rule once, from the group edge", () => {
    expect(description).not.toContain("more than one");
    expect(description).toContain("once a list has a group edge");
  });

  it("lists groups in both item-shape refusals", () => {
    const shape = "{title, description?, refs?, produces?, deps?, groups?}";
    expect(
      refusal(validateTrackerCall({ action: "add_items", list_id: 1, items: [42] })),
    ).toContain(shape);
    expect(refusal(validateTrackerCall({ action: "add_items", list_id: 1, items: [] }))).toContain(
      shape,
    );
  });

  it("says change where the sense is the verb", () => {
    expect(TRACKER_TOOL_METADATA.promptSnippet).toContain("then add, change, remove");
    const batch = EffectArray.findFirst(TRACKER_TOOL_METADATA.promptGuidelines, (text) =>
      EffectString.includes(text, "add_items with items"),
    );
    expect(Option.getOrUndefined(batch)).toContain("Add and change related tracker items");
    const refusals = [
      refusal(
        validateTrackerCall({ action: "update_items", items: [{ item_id: "Work:1", done: true }] }),
      ),
      refusal(validateTrackerCall({ action: "update_items", item_id: "Work:1", title: 42 })),
    ];
    for (const error of refusals) {
      expect(
        EffectString.replaceAll(EffectString.toLowerCase(error), "update_items", ""),
      ).not.toContain("update");
    }
  });
});

describe("update_items list-scoped fields", () => {
  it("accepts a list-scoped next without item patches", () => {
    const call = { action: "update_items", list_id: 1, next: "Work:2" };
    expect(paramsCheck.check(call), jsonText(call)).toBe(true);
    const result = validateTrackerCall(call);
    expect(accepted(result), jsonText(call)).toBe(true);
  });

  it("accepts a list-scoped next alongside item patches", () => {
    const call = {
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "Work:1", done: true }],
      next: "Work:2",
    };
    expect(paramsCheck.check(call), jsonText(call)).toBe(true);
    expect(accepted(validateTrackerCall(call))).toBe(true);
  });

  it("accepts a null next to clear the marker", () => {
    const call = { action: "update_items", list_id: 1, next: null };
    expect(paramsCheck.check(call), jsonText(call)).toBe(true);
    expect(accepted(validateTrackerCall(call))).toBe(true);
  });

  it("refuses item_id + next naming the missing list_id and does not infer the list", () => {
    const call = { action: "update_items", item_id: "Work:2", next: "Work:3" };
    const result = validateTrackerCall(call);
    expect(accepted(result), jsonText(call)).toBe(false);
    expect(refusal(result)).toContain("list_id");
  });

  it("rejects a call carrying neither item patches nor a list-scoped field", () => {
    const call = { action: "update_items", list_id: 1 };
    const result = validateTrackerCall(call);
    expect(accepted(result), jsonText(call)).toBe(false);
    expect(refusal(result)).toContain("item_id");
    expect(refusal(result)).toContain("next");
  });

  it("rejects an empty item batch even beside a list-scoped field", () => {
    const call = { action: "update_items", list_id: 1, next: "Work:2", items: [] };
    expect(paramsCheck.check(call), jsonText(call)).toBe(false);
    const result = validateTrackerCall(call);
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("items");
  });

  it("rejects an unknown field", () => {
    const call = { action: "update_items", list_id: 1, next: "Work:2", bogus: 1 };
    const result = validateTrackerCall(call);
    expect(accepted(result), jsonText(call)).toBe(false);
    expect(refusal(result)).toContain("bogus");
  });

  it("rejects a next that is neither a string nor null", () => {
    const result = validateTrackerCall({ action: "update_items", list_id: 1, next: 2 });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("next");
  });
});

describe("strict (the list mode)", () => {
  it("accepts strict alone and beside items", () => {
    const alone = { action: "update_items", list_id: 1, strict: true };
    const beside = {
      action: "update_items",
      list_id: 1,
      items: [{ item_id: "#1", done: true }],
      strict: true,
    };
    for (const call of [alone, beside]) {
      expect(paramsCheck.check(call), jsonText(call)).toBe(true);
      expect(accepted(validateTrackerCall(call)), jsonText(call)).toBe(true);
    }
  });

  it("refuses item_id + strict naming the missing list_id", () => {
    const result = validateTrackerCall({ action: "update_items", item_id: "#1", strict: true });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("list_id");
  });

  it("rejects a non-boolean strict", () => {
    expect(paramsCheck.check({ action: "update_items", list_id: 1, strict: "yes" })).toBe(false);
    const result = validateTrackerCall({ action: "update_items", list_id: 1, strict: "yes" });
    expect(accepted(result)).toBe(false);
    expect(refusal(result)).toContain("strict");
  });
});

describe("doneMarkReminder (terminal batch done-mark guard)", () => {
  it("reminds when one call marks two or more items done and clears the tracker", () => {
    const reminder = doneMarkReminder([{ done: true }, { done: true }], 0);
    expect(reminder).not.toBeNull();
    expect(reminder).toContain("same turn");
    expect(reminder).toContain("no open items");
    expect(reminder).toContain("2 items");
  });

  it("is silent when a multi-done batch leaves open items (mid-turn progress)", () => {
    // Two done marks but other work still open: not a terminal batch.
    expect(doneMarkReminder([{ done: true }, { done: true }], 1)).toBeNull();
    // Multi-done batch, post-call state unknown: stay quiet rather than guess.
    expect(doneMarkReminder([{ done: true }, { done: true }])).toBeNull();
  });

  it("is silent for single done marks, text-only batches, and empty batches", () => {
    expect(doneMarkReminder([{ done: true }], 0)).toBeNull();
    expect(doneMarkReminder([{}, {}], 0)).toBeNull(); // text-only/no-op patches
    expect(doneMarkReminder([], 0)).toBeNull();
  });

  it("does not count reopening (done: false) as marking done", () => {
    expect(doneMarkReminder([{ done: true }, { done: false }], 0)).toBeNull();
  });
});

describe("blockedDoneNote (advisory done-blocked guard)", () => {
  /** A one-list state: `deps[i]` are the refs of item i, ids 1..n. */
  const stateWith = (
    deps: ReadonlyArray<readonly string[]>,
    done: readonly number[],
  ): TrackerState =>
    TrackerState.make({
      lists: [
        TodoList.make({
          id: 1,
          name: "Work",
          nextItemId: deps.length + 1,
          items: EffectArray.map(deps, (itemDeps, index) =>
            TodoItem.make({
              id: index + 1,
              title: `item ${index + 1}`,
              done: done.includes(index),
              deps: itemDeps,
            }),
          ),
        }),
      ],
      activeListId: null,
      nextListId: 1,
    });

  it("notes the done dependents of a reopened item", () => {
    const state = stateWith([[], ["Work:1"]], [1]);

    const note = blockedDoneNote([{ id: "Work:1", done: false }], state);

    expect(note).not.toBeNull();
    expect(note).toContain("#2");
    expect(note).toContain("done but blocked");
  });

  it("is silent when a patch leaves no done item unsatisfied", () => {
    const state = stateWith([[], ["Work:1"]], [1]);

    expect(blockedDoneNote([{ id: "Work:1", done: true }], state)).toBeNull();
    expect(blockedDoneNote([{ id: "Work:1", title: "new" }], state)).toBeNull();
    expect(blockedDoneNote([], state)).toBeNull();
  });

  it("notes a done item that a dependency edit left waiting", () => {
    const state = stateWith([[], ["Work:1"]], [1]);

    const note = blockedDoneNote([{ id: "Work:2", deps: ["Work:1"] }], state);

    expect(note).not.toBeNull();
    expect(note).toContain("#2 is done but now waits on #1");
  });

  it("is silent when a dependency edit leaves a done item satisfied", () => {
    const done = stateWith([[], ["Work:1"]], [0, 1]);
    expect(blockedDoneNote([{ id: "Work:2", deps: ["Work:1"] }], done)).toBeNull();
    // Clearing is never a problem, and an open item's annotation already
    // reports its own blockers.
    expect(blockedDoneNote([{ id: "Work:2", deps: [] }], done)).toBeNull();
    expect(
      blockedDoneNote([{ id: "Work:2", deps: ["Work:1"] }], stateWith([[], ["Work:1"]], [])),
    ).toBeNull();
  });

  it("names an item once when a reopen and a dependency edit both hit it", () => {
    const state = stateWith([[], ["Work:1"]], [1]);

    const note = blockedDoneNote(
      [
        { id: "Work:1", done: false },
        { id: "Work:2", deps: ["Work:1"] },
      ],
      state,
    );

    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    expect(note?.match(/#2/g) ?? []).toHaveLength(1);
  });

  it("is silent when no dependent is done", () => {
    const state = stateWith([[], ["Work:1"]], []);

    expect(blockedDoneNote([{ id: "Work:1", done: false }], state)).toBeNull();
  });

  it("ignores a patch id that does not resolve", () => {
    const state = stateWith([[], ["Work:1"]], [1]);

    expect(blockedDoneNote([{ id: "?", done: false }], state)).toBeNull();
    expect(blockedDoneNote([{ id: "Other:1", done: false }], state)).toBeNull();
    expect(blockedDoneNote([{ id: "Work:9", done: false }], state)).toBeNull();
  });
});

describe("tracker tool prompt metadata", () => {
  it("closes the description with the instruction to load the skill", () => {
    expect(
      EffectString.endsWith(
        TRACKER_TOOL_METADATA.description,
        "Before you plan a body of work, load the tracker-workflow skill.",
      ),
    ).toBe(true);
  });

  it("routes planning work to the skill in exactly one guideline", () => {
    expect(TRACKER_TOOL_METADATA.promptGuidelines[2]).toBe(
      "Plan work with the tracker by loading the tracker-workflow skill.",
    );
    expect(
      EffectArray.filter(TRACKER_TOOL_METADATA.promptGuidelines, (text) =>
        EffectString.includes(text, "tracker-workflow"),
      ),
    ).toHaveLength(1);
  });

  it("every guideline names the tracker tool", () => {
    for (const guideline of TRACKER_TOOL_METADATA.promptGuidelines) {
      expect(guideline, guideline).toContain(TRACKER_TOOL_NAME);
    }
  });

  it("description and snippet are non-empty and cover every action", () => {
    expect(TRACKER_TOOL_METADATA.description.length).toBeGreaterThan(0);
    expect(TRACKER_TOOL_METADATA.promptSnippet.length).toBeGreaterThan(0);
    for (const action of TOOL_ACTIONS) {
      expect(TRACKER_TOOL_METADATA.description, `description should mention ${action}`).toContain(
        action,
      );
    }
  });

  it("states the dependency rules in the description", () => {
    expect(TRACKER_TOOL_METADATA.description).toContain("blocked");
    expect(TRACKER_TOOL_METADATA.description).toContain("Ready now");
    expect(TRACKER_TOOL_METADATA.description).toContain("cannot be removed");
    // A dependency-free list carries no (blocked by ...) note and no Ready now
    // line, so the description has to say what that means.
    // The line follows the list's dependencies, not its blocked rows: a list
    // whose dependencies are all satisfied still prints it.
    expect(TRACKER_TOOL_METADATA.description).toContain("A list with no dependency");
    // The done-row note and the order rule are stated too.
    expect(TRACKER_TOOL_METADATA.description).toContain("waiting on");
    expect(TRACKER_TOOL_METADATA.description).toContain("applied in order");
  });

  it("runs tool calls sequentially to avoid mutation races", () => {
    expect(TRACKER_TOOL_METADATA.executionMode).toBe("sequential");
  });
});
