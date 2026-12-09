/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
/* oxlint-disable effecttsgo/async-function -- these tests drive a promise-shaped host double, so they keep the async form */
/**
 * The copy pass's guard: every string a user or the model reads uses the
 * vocabulary table's words, and no rendered string uses an internal word. The
 * check is a whole-surface invariant, so a later slice's new string is caught
 * here instead of drifting into a second vocabulary.
 */
import type {
  AgentToolResult,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Array as EffectArray,
  Effect,
  Option,
  Result,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { trackerApiDouble, trackerCtxDouble } from "../../test-support/doubles.ts";
import { nudgeMessage, nudgeNotice } from "../compaction/nudge.ts";
import { resumePointer } from "../compaction/pointer.ts";
import { truncationNotice } from "../compaction/settle.ts";
import { TodoItem, TodoList, TrackerState } from "../core/domain.ts";
import tracker from "../index.ts";
import {
  TRACKER_TOOL_METADATA,
  blockedDoneNote,
  doneMarkReminder,
  validateTrackerCall,
} from "./tool-metadata.ts";
import { makeTrackerOverlay, renderTrackerWidget } from "./ui.ts";

/** Words that describe the implementation, never the product. */
const INTERNAL_WORDS = [
  "component",
  "chunk",
  "marker",
  "settle",
  "boundary",
  "seam",
  "frontier",
  "declar",
  "dag",
  "scalar form",
  "patch",
  "batch",
  "nudge",
  "floor",
  "band",
  "chosen",
  "advanced",
];

/** Every `description` string in a JSON schema, in declaration order. */
const descriptions = (value: unknown, collected: string[] = []): string[] => {
  if (EffectArray.isArray(value)) {
    for (const entry of value) descriptions(entry, collected);
    return collected;
  }
  if (typeof value !== "object" || value === null) return collected;
  for (const [key, entry] of EffectRecord.toEntries(value as Record<string, unknown>)) {
    if (key === "description" && typeof entry === "string") collected.push(entry);
    else descriptions(entry, collected);
  }
  return collected;
};

/** The property names of a JSON schema object. */
const propertiesOf = (value: unknown): string[] => {
  const properties = (value as { readonly properties?: Record<string, unknown> }).properties;
  return properties === undefined ? [] : EffectRecord.keys(properties);
};

/** The vocabulary words the tool's own text must name. */
const GLOSSARY = ["item", "list", "dependency", "reference", "product", "group", "next", "strict"];

/** Two items, one dependency, and a stored next choice: a full list to render. */
const sampleState = (): TrackerState =>
  TrackerState.make({
    lists: [
      TodoList.make({
        id: 1,
        name: "Work",
        nextItemId: 3,
        markerId: 2,
        items: [
          TodoItem.make({ id: 1, title: "write plan", done: true }),
          TodoItem.make({
            id: 2,
            title: "implement tracker",
            description: "the longer detail",
            done: false,
          }),
        ],
      }),
    ],
    activeListId: 1,
    nextListId: 2,
  });

interface Harness {
  readonly call: (params: Record<string, unknown>) => Promise<string>;
}

/** The tracker tool over a temp agent dir, returning each result's text. */
const makeHarness = async (): Promise<Harness> => {
  const agentDir = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.makeTempDirectory({ prefix: "tracker-vocabulary-" });
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

  let registered: ToolDefinition<any, unknown, any> | undefined;
  const api = trackerApiDouble({
    registerTool: (tool: ToolDefinition<any, unknown, any>) => {
      registered = tool;
    },
    registerCommand: () => {},
    on: () => {},
    appendEntry: () => {},
  });
  tracker(api);
  if (registered === undefined) throw new Error("tracker did not register a tool");

  const ctx: ExtensionToolContext = trackerCtxDouble({
    ui: { setWidget: () => {}, notify: () => {} },
    modelRegistry: { getAvailableOfType: async () => [] },
    signal: undefined,
    compact: () => {},
  });

  const call = async (params: Record<string, unknown>): Promise<string> => {
    const result = (await registered!.execute(
      "test-call",
      params as never,
      undefined,
      undefined,
      ctx,
    )) as AgentToolResult<unknown>;
    const block = result.content[0];
    return block?.type === "text" ? block.text : "";
  };
  return { call };
};

/** Split a message into sentences, keeping `e.g.` inside its sentence. */
const sentences = (text: string): readonly string[] =>
  EffectArray.filter(
    EffectString.split(
      EffectString.replace(EffectString.replace(text, /\be\.g\./g, "eg"), /\bi\.e\./g, "ie"),
      /(?<=[.!?])\s+/,
    ),
    (sentence) => EffectString.trim(sentence) !== "",
  );

/** What a rendered string does: instructs the agent, or reports an outcome. */
type RenderedKind = "instruction" | "result";

/** One rendered string, tagged where it is collected. */
interface Rendered {
  readonly kind: RenderedKind;
  readonly text: string;
}

/**
 * Drive every refusal the tool can produce, and return their messages tagged:
 * a refusal instructs, while the arrangement calls' own results report.
 */
const refusals = async (harness: Harness): Promise<Rendered[]> => {
  const errors: Rendered[] = [];
  const refuse = async (params: Record<string, unknown>): Promise<void> => {
    errors.push({ kind: "instruction", text: await harness.call(params) });
  };
  const arrange = async (params: Record<string, unknown>): Promise<void> => {
    errors.push({ kind: "result", text: await harness.call(params) });
  };
  await refuse({ action: "delete_list", list_id: 99 });
  await refuse({ action: "create_list", name: "" });
  await arrange({ action: "create_list", name: "Work" });
  await refuse({ action: "create_list", name: "Work" });
  await refuse({ action: "add_items", list_id: 99, items: [{ title: "a" }] });
  await refuse({ action: "add_items", list_id: 1, items: [{ title: "a", deps: ["Work:9"] }] });
  await arrange({ action: "create_list", name: "Home", activate: false });
  await refuse({ action: "add_items", list_id: 1, items: [{ title: "a", deps: ["Home:1"] }] });
  await arrange({
    action: "add_items",
    list_id: 1,
    items: [{ title: "a" }, { title: "b", deps: ["Work:1"] }],
  });
  await refuse({ action: "update_items", list_id: 1, items: [{ item_id: "Work:2", done: true }] });
  await refuse({
    action: "update_items",
    list_id: 1,
    items: [{ item_id: "Work:1", deps: ["Work:2"] }],
  });
  await refuse({ action: "remove_item", item_id: "Work:1" });
  await refuse({ action: "update_items", item_id: "Work:99", done: true });
  // The missing list_id refusal and the scalar title refusal: both carry the verb,
  // and neither is reached by the samples above.
  await refuse({ action: "update_items", items: [{ item_id: "Work:1", done: true }] });
  await refuse({ action: "update_items", item_id: "Work:1", title: 42 });
  await refuse({ action: "update_items", list_id: 1, next: "Work:9" });
  await refuse({ action: "update_items", list_id: 1, next: "Home:1" });
  // The strict refusal: a completion outside the active group.
  await arrange({ action: "update_items", list_id: 1, next: "Work:1", strict: true });
  await arrange({ action: "add_items", list_id: 1, items: [{ title: "c" }] });
  await refuse({ action: "update_items", list_id: 1, items: [{ item_id: "Work:3", done: true }] });
  const mixed = validateTrackerCall({ action: "update_items", item_id: "Work:1", items: [] });
  errors.push({
    kind: "instruction",
    text: Result.isSuccess(mixed)
      ? "mixed form was accepted"
      : Result.getFailure(mixed).pipe(Option.getOrThrow),
  });
  return errors;
};

/** What every rendered surface says, collected for the word scan. */
const renderedStrings = async (harness: Harness): Promise<readonly Rendered[]> => {
  const state = sampleState();
  const theme = themeDouble();
  const instruction = (text: string): Rendered => ({ kind: "instruction", text });
  const result = (text: string): Rendered => ({ kind: "result", text });
  return EffectArray.filter(
    [
      instruction(TRACKER_TOOL_METADATA.description),
      instruction(TRACKER_TOOL_METADATA.promptSnippet),
      ...EffectArray.map(TRACKER_TOOL_METADATA.promptGuidelines, instruction),
      ...EffectArray.map(descriptions(TRACKER_TOOL_METADATA.parameters), instruction),
      instruction(doneMarkReminder([{ done: true }, { done: true }], 0) ?? ""),
      instruction(
        blockedDoneNote(
          [{ id: "Work:1", done: false }],
          TrackerState.make({
            lists: [
              TodoList.make({
                id: 1,
                name: "Work",
                nextItemId: 3,
                items: [
                  TodoItem.make({ id: 1, title: "a", done: false }),
                  TodoItem.make({ id: 2, title: "b", done: true, deps: ["Work:1"] }),
                ],
              }),
            ],
            activeListId: 1,
            nextListId: 2,
          }),
        ) ?? "",
      ),
      // The warning and the continuation note; the user's own notice is a result.
      instruction(
        nudgeMessage({
          markerRef: "Work:2",
          band: "at-or-above-nudge",
          groupOrdinal: 1,
          openRefs: ["Work:2", "Work:3"],
          percent: 78,
        }),
      ),
      result(
        nudgeNotice({
          markerRef: "Work:2",
          band: "at-or-above-nudge",
          groupOrdinal: 1,
          openRefs: ["Work:2", "Work:3"],
          percent: 78,
        }),
      ),
      instruction(truncationNotice({ closed: 12, cap: 8, groupOrdinal: 1 })),
      instruction(
        resumePointer({
          chunk: { name: "Work", members: ["Work:2", "Work:3"], remaining: 2, ordinal: 1 },
          marker: "Work:2",
          candidates: [],
        }),
      ),
      // The list output and the mutation results, through the tool itself.
      result(
        await harness.call({
          action: "create_list",
          name: "Work",
          initial_items: [{ title: "a" }, { title: "b" }],
        }),
      ),
      result(await harness.call({ action: "update_items", list_id: 1, next: "Work:2" })),
      result(await harness.call({ action: "list" })),
      result(await harness.call({ action: "update_items", item_id: "Work:2", done: true })),
      // The widget rows and the overlay's header, prompt and help line.
      ...EffectArray.map(renderTrackerWidget(state, theme, 80), instruction),
      ...EffectArray.map(
        makeTrackerOverlay({
          getState: () => state,
          theme,
          requestRender: () => {},
          onAction: async () => null,
          onClose: () => {},
        }).render(80),
        instruction,
      ),
      // A refusal sweep over its own fresh state, so every `refuse` call is refused.
      ...(await refusals(await makeHarness())),
    ],
    (entry) => entry.text !== "",
  );
};

describe("the user-facing vocabulary", () => {
  it("no rendered string uses an internal word", async () => {
    const harness = await makeHarness();
    const strings = await renderedStrings(harness);

    const offenders: Array<{ readonly word: string; readonly text: string }> = [];
    for (const text of EffectArray.map(strings, (entry) => entry.text)) {
      const lower = EffectString.toLowerCase(text);
      for (const word of INTERNAL_WORDS) {
        if (EffectString.includes(lower, word)) offenders.push({ word, text });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("instructional copy writes update only inside update_items", async () => {
    const harness = await makeHarness();
    const strings = await renderedStrings(harness);
    const offenders = EffectArray.filter(
      EffectArray.filter(strings, (entry) => entry.kind === "instruction"),
      (entry) =>
        EffectString.includes(
          EffectString.replaceAll(EffectString.toLowerCase(entry.text), "update_items", ""),
          "update",
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("the tool description keeps every action and parameter and names the glossary words", () => {
    const description = TRACKER_TOOL_METADATA.description;
    for (const word of GLOSSARY) expect(EffectString.toLowerCase(description)).toContain(word);
    for (const action of [
      "list",
      "create_list",
      "delete_list",
      "set_active",
      "add_items",
      "update_items",
      "remove_item",
    ]) {
      expect(description).toContain(action);
    }
    for (const parameter of propertiesOf(TRACKER_TOOL_METADATA.parameters)) {
      expect(description).toContain(parameter);
    }
  });

  it("every error is one fact sentence and at most one action sentence", async () => {
    const harness = await makeHarness();
    for (const error of EffectArray.map(
      EffectArray.filter(await refusals(harness), (entry) => entry.kind === "instruction"),
      (entry) => entry.text,
    )) {
      expect(error, error).not.toBe("");
      expect(sentences(error).length, error).toBeLessThanOrEqual(2);
    }
  });

  it("the README opens with the vocabulary table", () => {
    const here = new URL(".", import.meta.url).pathname;
    const readme = readFileSync(join(here, "..", "..", "README.md"), "utf8");
    const head = EffectString.toLowerCase(EffectString.slice(readme, 0, 2500));
    expect(head).toContain("| word");
    for (const word of GLOSSARY) expect(head).toContain(`| ${word}`);
  });
});
