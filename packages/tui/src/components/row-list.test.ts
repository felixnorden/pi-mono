import { assert, it } from "@effect/vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Array as EffectArray, Effect, String as EffectString } from "effect";
import { VimRouter } from "../vim/vim-router.ts";
import { makeRowList, SELECTION_MARKER, type SelectableRow } from "./row-list.ts";

const plainTheme = {
  fg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
  style: (text: string): string => text,
} as unknown as Theme;

interface StyleCall {
  readonly text: string;
  readonly options?: { readonly fg?: string; readonly bg?: string; readonly bold?: boolean };
}

/** Records every style call so a test can prove styling runs per render. */
const recordingTheme = (): { readonly theme: Theme; readonly calls: StyleCall[] } => {
  const calls: StyleCall[] = [];
  return {
    calls,
    theme: {
      fg: (_color: string, text: string): string => text,
      bold: (text: string): string => text,
      style: (text: string, options?: StyleCall["options"]): string => {
        calls.push({ text, ...(options === undefined ? {} : { options }) });
        return text;
      },
    } as unknown as Theme,
  };
};

const vimRouter = (enabled: boolean): VimRouter["Service"] =>
  Effect.service(VimRouter).pipe(Effect.provide(VimRouter.layer(() => enabled)), Effect.runSync);

const rows = (labels: readonly string[]): SelectableRow[] =>
  EffectArray.map(labels, (label) => ({ id: label, lines: [label] }));

it("renders one line per row in order with the house cursor on the selected row", () => {
  const { theme, calls } = recordingTheme();
  const list = makeRowList({ rows: () => rows(["r1", "r2", "r3"]), theme });
  const lines = list.render(40);
  assert.deepStrictEqual(lines, ["→ r1", "  r2", "  r3"]);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.startsWith(SELECTION_MARKER));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(!(lines[1]?.startsWith(SELECTION_MARKER) ?? false));
  assert.ok(EffectArray.some(calls, (call) => call.options?.bg === "selectedBg"));
});

it("a multi-line row keeps the cursor on its first line and rules its detail span", () => {
  const list = makeRowList({
    rows: () => [{ id: "r1", lines: ["r1", "detail one", "detail two"] }],
    theme: plainTheme,
  });
  assert.deepStrictEqual(list.render(40), ["→ r1", "  ├ detail one", "  └ detail two"]);
});

it("arrow keys always move and stop at the ends", () => {
  const list = makeRowList({ rows: () => rows(["r1", "r2", "r3"]), theme: plainTheme });
  assert.strictEqual(list.selectedId(), "r1");
  list.handleInput("\x1b[B");
  assert.strictEqual(list.selectedId(), "r2");
  list.handleInput("\x1b[B");
  assert.strictEqual(list.selectedId(), "r3");
  list.handleInput("\x1b[B");
  assert.strictEqual(list.selectedId(), "r3");
  list.handleInput("\x1b[A");
  list.handleInput("\x1b[A");
  assert.strictEqual(list.selectedId(), "r1");
  list.handleInput("\x1b[A");
  assert.strictEqual(list.selectedId(), "r1");
});

it("vim keys move only when the router is enabled", () => {
  const enabled = makeRowList({
    rows: () => rows(["r1", "r2", "r3"]),
    theme: plainTheme,
    router: vimRouter(true),
  });
  const disabled = makeRowList({
    rows: () => rows(["r1", "r2", "r3"]),
    theme: plainTheme,
    router: vimRouter(false),
  });
  enabled.handleInput("j");
  disabled.handleInput("j");
  assert.strictEqual(enabled.selectedId(), "r2");
  assert.strictEqual(disabled.selectedId(), "r1");
  enabled.handleInput("\x1b[B");
  disabled.handleInput("\x1b[B");
  assert.strictEqual(enabled.selectedId(), "r3");
  assert.strictEqual(disabled.selectedId(), "r2");
});

it("enter reports activation of the selected row by identity", () => {
  const activated: string[] = [];
  const list = makeRowList({
    rows: () => rows(["r1", "r2", "r3"]),
    theme: plainTheme,
    onActivate: (id) => activated.push(id),
  });
  list.render(40);
  list.handleInput("\x1b[B");
  list.handleInput("\r");
  assert.deepStrictEqual(activated, ["r2"]);
});

it("selection survives a replaced row set and falls back to the nearest survivor", () => {
  let current = rows(["r1", "r2", "r3"]);
  const changes: (string | undefined)[] = [];
  const list = makeRowList({
    rows: () => current,
    theme: plainTheme,
    onSelectionChange: (id) => changes.push(id),
  });
  list.render(40);
  list.select("r2");
  current = rows(["r1", "r3"]);
  const lines = list.render(40);
  assert.strictEqual(list.selectedId(), "r3");
  assert.strictEqual(EffectArray.filter(changes, (id) => id === "r3").length, 1);
  assert.ok(
    EffectArray.some(
      lines,
      (line) =>
        EffectString.startsWith(line, SELECTION_MARKER) && EffectString.includes(line, "r3"),
    ),
  );
});

it("an empty row list renders nothing and ignores input", () => {
  let activated = 0;
  const list = makeRowList({
    rows: () => [],
    theme: plainTheme,
    onActivate: () => {
      activated += 1;
    },
  });
  assert.deepStrictEqual(list.render(40), []);
  list.handleInput("\r");
  list.handleInput("\x1b[B");
  assert.strictEqual(activated, 0);
  assert.strictEqual(list.selectedId(), undefined);
});

it("a section header renders above the first row of its group only", () => {
  const list = makeRowList({
    rows: () => [
      { id: "r1", header: "Runs", lines: ["r1"] },
      { id: "r2", header: "Runs", lines: ["r2"] },
      { id: "r3", header: "Gates", lines: ["r3"] },
    ],
    theme: plainTheme,
  });
  const lines = list.render(40);
  assert.deepStrictEqual(lines, ["Runs", "→ r1", "  r2", "Gates", "  r3"]);
  list.handleInput("\x1b[B");
  list.handleInput("\x1b[B");
  assert.strictEqual(list.selectedId(), "r3");
});

it("the footer line renders below the rows", () => {
  const list = makeRowList({
    rows: () => rows(["r1"]),
    theme: plainTheme,
    footer: () => "esc close",
  });
  const lines = list.render(40);
  assert.strictEqual(lines.at(-1), "esc close");
});

it("an indented row keeps its text under its parent and the cursor at the left edge", () => {
  const list = makeRowList({
    rows: () => [
      { id: "parent", lines: ["parent"] },
      { id: "child", indent: 1, lines: ["child"] },
      { id: "grandchild", indent: 2, lines: ["grandchild"] },
    ],
    theme: plainTheme,
  });
  assert.deepStrictEqual(list.render(40), ["→ parent", "    child", "      grandchild"]);
  list.select("child");
  assert.deepStrictEqual(list.render(40), ["  parent", "→   child", "      grandchild"]);
  list.select("grandchild");
  assert.deepStrictEqual(list.render(40), ["  parent", "    child", "→     grandchild"]);
});

it("a content change under stable identities renders fresh without invalidate", () => {
  let content = "first";
  const list = makeRowList({
    rows: () => [{ id: "r1", lines: [content] }],
    theme: plainTheme,
  });
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(list.render(40)[0]?.includes("first"));
  content = "second";
  const lines = list.render(40);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.includes("second"), lines[0]);
});

it("a group span keeps its children inside the window when the parent sits at the bottom", () => {
  const rows: SelectableRow[] = Array.from({ length: 10 }, (_, index) => ({
    id: `filler ${index}`,
    lines: [`filler ${index}`],
  }));
  rows.push(
    { id: "parent", lines: ["parent"] },
    { id: "child 0", follows: "parent", indent: 1, lines: ["child 0"] },
    { id: "child 1", follows: "parent", indent: 1, lines: ["child 1"] },
  );
  const list = makeRowList({ rows: () => rows, theme: plainTheme, maxLines: 4 });
  list.select("parent");
  const lines = list.render(40);
  assert.strictEqual(lines.length, 4);
  assert.ok(
    EffectArray.some(lines, (line) => EffectString.includes(line, "→ parent")),
    EffectArray.join(lines, "\n"),
  );
  assert.ok(
    EffectArray.some(lines, (line) => EffectString.includes(line, "child 0")),
    EffectArray.join(lines, "\n"),
  );
  assert.ok(
    EffectArray.some(lines, (line) => EffectString.includes(line, "child 1")),
    EffectArray.join(lines, "\n"),
  );
});

it("the cursor stays inside maxLines and the list scrolls", () => {
  const list = makeRowList({
    rows: () => rows(Array.from({ length: 12 }, (_, index) => `row ${index}`)),
    theme: plainTheme,
    maxLines: 5,
  });
  list.select("row 11");
  const lines = list.render(40);
  assert.strictEqual(lines.length, 5);
  assert.ok(
    EffectArray.some(
      lines,
      (line) =>
        EffectString.startsWith(line, SELECTION_MARKER) && EffectString.includes(line, "row 11"),
    ),
  );
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(!(lines[0]?.includes("row 0") ?? false), EffectArray.join(lines, "\n"));
});

it("the window keeps an expanded row's detail span visible", () => {
  const all = Array.from({ length: 8 }, (_, index) =>
    index === 7
      ? { id: `r${index}`, lines: [`r${index}`, "detail one", "detail two", "detail three"] }
      : { id: `r${index}`, lines: [`r${index}`] },
  );
  const list = makeRowList({ rows: () => all, theme: plainTheme, maxLines: 4 });
  list.select("r7");
  const lines = list.render(40);
  assert.strictEqual(lines.length, 4);
  assert.ok(EffectArray.some(lines, (line) => EffectString.includes(line, "→ r7")));
  assert.ok(EffectArray.some(lines, (line) => EffectString.includes(line, "detail three")));
});

it("a distant parent does not push the selected child out of the window", () => {
  const rows: SelectableRow[] = [{ id: "parent", lines: ["parent"] }];
  for (let index = 0; index < 20; index += 1) {
    rows.push({
      id: `child ${index}`,
      follows: "parent",
      indent: 1,
      lines: [`child ${index}`],
    });
  }
  const list = makeRowList({ rows: () => rows, theme: plainTheme, maxLines: 5 });
  list.select("child 19");
  const lines = list.render(40);
  assert.strictEqual(lines.length, 5);
  assert.ok(
    EffectArray.some(lines, (line) => EffectString.includes(line, "→   child 19")),
    EffectArray.join(lines, "\n"),
  );
});

it("cached lines carry no theme colors; styling happens on every render", () => {
  const { theme, calls } = recordingTheme();
  const list = makeRowList({ rows: () => rows(["r1", "r2"]), theme });
  const first = list.render(40);
  const firstCalls = calls.length;
  const second = list.render(40);
  const secondCalls = calls.length - firstCalls;
  assert.deepStrictEqual(second, first);
  assert.ok(firstCalls > 0);
  assert.strictEqual(secondCalls, firstCalls);
});

it("an unchanged width and row set serves the cached render", () => {
  let lineReads = 0;
  const row: SelectableRow = {
    id: "r1",
    get lines() {
      lineReads += 1;
      return ["r1"];
    },
  };
  const list = makeRowList({ rows: () => [row], theme: plainTheme });
  const first = list.render(40);
  const afterFirst = lineReads;
  const second = list.render(40);
  assert.deepStrictEqual(second, first);
  // The signature reads the lines once; a cache miss would read them again.
  assert.strictEqual(afterFirst, 2);
  assert.strictEqual(lineReads, 3);
});

it("nothing renders wider than the width", () => {
  const list = makeRowList({
    rows: () => [{ id: "r1", lines: ["a label far wider than the width"] }],
    theme: plainTheme,
  });
  for (const line of list.render(20)) {
    assert.ok(visibleWidth(line) <= 20, `${visibleWidth(line)} > 20: ${line}`);
  }
});
