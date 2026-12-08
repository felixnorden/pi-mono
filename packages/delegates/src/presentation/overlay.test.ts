import { assert, it } from "@effect/vitest";
import { Array as EffectArray, DateTime, String as EffectString, Option } from "effect";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { VimRouter } from "@ftrdotdev/pi-tui";
import type { GateRow, InspectorRow, InspectorSnapshot, RequestRow } from "./snapshot.ts";
import { makeDelegatesOverlay, rowsOf } from "./overlay.ts";
import {
  GATES_HEADER,
  OVERLAY_FOOTER,
  REQUESTS_HEADER,
  REQUEST_DETAIL_WIDTH,
  laneLine,
} from "./wording.ts";

const plainTheme = {
  fg: (_color: string, text: string): string => text,
  bg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
  style: (text: string): string => text,
} as unknown as Theme;

const vimRouter = (enabled: boolean): VimRouter["Service"] => VimRouter.make(() => enabled);

const row = (input: Partial<InspectorRow> & { readonly id: string }): InspectorRow => ({
  runId: input.id,
  parentId: null,
  childCount: 0,
  label: input.id,
  lane: "default",
  status: "running",
  conversationId: null,
  taskId: null,
  gates: [],
  requests: [],
  tool: null,
  slot: null,
  idleMs: null,
  durationMs: null,
  diagnostic: null,
  ...input,
});

const gate = (input: Partial<GateRow> & { readonly gate: string }): GateRow => ({
  id: `gate:run:one:${input.gate}`,
  runId: "run:one",
  lane: "default",
  tool: "bash",
  childRunIds: [],
  idleMs: 40_000,
  ...input,
});

const snapshot = (
  input: Partial<InspectorSnapshot> & { readonly rows: readonly InspectorRow[] },
): InspectorSnapshot => ({
  revision: 1,
  gates: [],
  requests: [],
  lanes: [],
  counts: { running: 0, queued: 0, waiting: 0, gates: 0, requests: 0 },
  omitted: 0,
  ...input,
});

const make = (
  getSnapshot: () => InspectorSnapshot,
  options: {
    readonly router?: VimRouter["Service"];
    readonly onAction?: (rowId: string, verb: string) => void;
    readonly onClose?: () => void;
    readonly statusLine?: () => string | null;
  } = {},
) =>
  makeDelegatesOverlay({
    getSnapshot,
    theme: plainTheme,
    requestRender: () => {},
    onClose: options.onClose ?? (() => {}),
    ...(options.router === undefined ? {} : { router: options.router }),
    ...(options.onAction === undefined ? {} : { onAction: options.onAction as never }),
    ...(options.statusLine === undefined ? {} : { statusLine: options.statusLine }),
  });

it("the overlay lists runs newest first under the pinned headers", () => {
  const current = snapshot({
    rows: [
      row({ id: "child:r1", label: "deployer", tool: "bash" }),
      row({ id: "child:r2", label: "scout", idleMs: 72_000 }),
    ],
    gates: [gate({ gate: "deploy" })],
  });
  const overlay = make(() => current);
  const lines = overlay.render(80);
  const runs = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "Runs")),
    () => -1,
  );
  const first = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "deployer")),
    () => -1,
  );
  const second = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "scout")),
    () => -1,
  );
  const gates = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "Gates")),
    () => -1,
  );
  assert.ok(runs >= 0 && runs < first, EffectArray.join(lines, "\n"));
  assert.ok(first < second && second < gates, EffectArray.join(lines, "\n"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[first]?.includes("deployer · running · bash"));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[second]?.includes("scout · running · 1m 12s ago"));
});

it("arrows move the cursor across run and gate rows", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" }), row({ id: "child:r2" })],
    gates: [gate({ gate: "deploy" })],
  });
  const overlay = make(() => current);
  assert.strictEqual(overlay.selectedId(), "child:r1");
  overlay.handleInput("\x1b[B");
  assert.strictEqual(overlay.selectedId(), "child:r2");
  overlay.handleInput("\x1b[B");
  assert.strictEqual(overlay.selectedId(), "gate:run:one:deploy");
  overlay.handleInput("\x1b[A");
  assert.strictEqual(overlay.selectedId(), "child:r2");
});

it("a group row hides its children until enter opens it", () => {
  const parent = row({
    id: "run:parent",
    runId: "parent-run",
    label: "fanout",
    status: "waiting",
    childCount: 1,
    gates: ["deploy"],
  });
  const child = row({
    id: "child:c1",
    parentId: "run:parent",
    runId: "child-run",
    label: "scout",
    status: "waiting",
    gates: ["deploy"],
  });
  const overlay = make(() => snapshot({ rows: [parent, child] }));

  const collapsed = overlay.render(80);
  assert.ok(
    EffectArray.some(collapsed, (line) => EffectString.includes(line, "fanout")),
    EffectArray.join(collapsed, "\n"),
  );
  assert.ok(
    !EffectArray.some(collapsed, (line) => EffectString.includes(line, "scout")),
    EffectArray.join(collapsed, "\n"),
  );

  overlay.handleInput("\r");
  const open = overlay.render(80);
  assert.ok(
    EffectArray.some(open, (line) => EffectString.includes(line, "scout")),
    EffectArray.join(open, "\n"),
  );
  assert.strictEqual(overlay.selectedId(), "run:parent");

  overlay.handleInput("\x1b[B");
  assert.strictEqual(overlay.selectedId(), "child:c1");
  overlay.handleInput("\r");
  assert.ok(
    EffectArray.some(overlay.render(80), (line) => EffectString.includes(line, "definition scout")),
    EffectArray.join(overlay.render(80), "\n"),
  );

  overlay.handleInput("\x1b[A");
  overlay.handleInput("\r");
  const closed = overlay.render(80);
  assert.ok(
    !EffectArray.some(closed, (line) => EffectString.includes(line, "scout")),
    EffectArray.join(closed, "\n"),
  );
});

it("a group row at the bottom opens its children inside the overlay window", () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    row({ id: `child:${index}`, label: `row ${index}` }),
  );
  rows.push(
    row({ id: "run:parent", runId: "parent", label: "fanout", childCount: 2 }),
    row({ id: "child:c0", parentId: "run:parent", runId: "c0", label: "scout" }),
    row({ id: "child:c1", parentId: "run:parent", runId: "c1", label: "reviewer" }),
  );
  const overlay = make(() => snapshot({ rows }));
  for (let index = 0; index < 12; index += 1) overlay.handleInput("\x1b[B");
  assert.strictEqual(overlay.selectedId(), "run:parent");

  overlay.handleInput("\r");
  const open = overlay.render(80);
  assert.ok(
    EffectArray.some(open, (line) => EffectString.includes(line, "fanout")),
    EffectArray.join(open, "\n"),
  );
  assert.ok(
    EffectArray.some(open, (line) => EffectString.includes(line, "scout")),
    EffectArray.join(open, "\n"),
  );
  assert.ok(
    EffectArray.some(open, (line) => EffectString.includes(line, "reviewer")),
    EffectArray.join(open, "\n"),
  );
});

it("vim keys move only when the shared toggle is on", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" }), row({ id: "child:r2" }), row({ id: "child:r3" })],
  });
  const enabled = make(() => current, { router: vimRouter(true) });
  const disabled = make(() => current, { router: vimRouter(false) });
  enabled.handleInput("j");
  disabled.handleInput("j");
  assert.strictEqual(enabled.selectedId(), "child:r2");
  assert.strictEqual(disabled.selectedId(), "child:r1");
  enabled.handleInput("\x1b[B");
  disabled.handleInput("\x1b[B");
  assert.strictEqual(enabled.selectedId(), "child:r3");
  assert.strictEqual(disabled.selectedId(), "child:r2");
});

it("a gate row names the children that wait on it", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" })],
    gates: [gate({ gate: "deploy", childRunIds: ["run:child:0", "run:child:1"] })],
  });
  const overlay = make(() => current);
  assert.ok(
    EffectArray.some(overlay.render(80), (line) => EffectString.includes(line, "2 children")),
    EffectArray.join(overlay.render(80), "\n"),
  );
});

it("escape closes once and returns to the chat", () => {
  const current = snapshot({ rows: [row({ id: "child:r1" })] });
  let closes = 0;
  const overlay = make(() => current, { onClose: () => (closes += 1) });
  overlay.handleInput("\x1b");
  overlay.handleInput("\x1b");
  assert.strictEqual(closes, 1);
});

it("selection survives a snapshot replacement", () => {
  let current = snapshot({
    rows: [row({ id: "child:r1" }), row({ id: "child:r2" }), row({ id: "child:r3" })],
  });
  const actions: string[] = [];
  const overlay = make(() => current, { onAction: (id) => actions.push(id) });
  overlay.handleInput("\x1b[B");
  overlay.handleInput("\x1b[B");
  assert.strictEqual(overlay.selectedId(), "child:r3");
  overlay.handleInput("\x1b[A");
  assert.strictEqual(overlay.selectedId(), "child:r2");
  current = snapshot({ rows: [row({ id: "child:r1" }), row({ id: "child:r3" })] });
  overlay.render(60);
  assert.strictEqual(overlay.selectedId(), "child:r3");
  assert.deepStrictEqual(actions, []);
});

it("a snapshot with no rows still renders the lane summary, the footer and no cursor", () => {
  const current = snapshot({
    rows: [],
    lanes: [{ name: "coding", running: 0, queued: 0, answered: 0 }],
  });
  const overlay = make(() => current);
  const lines = overlay.render(80);
  assert.ok(
    EffectArray.some(lines, (line) =>
      EffectString.includes(line, "coding: running 0, queued 0, answered 0"),
    ),
  );
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.strictEqual(lines.at(-2)?.includes(OVERLAY_FOOTER), true);
  assert.strictEqual(overlay.selectedId(), undefined);
  overlay.handleInput("\r");
  assert.strictEqual(overlay.selectedId(), undefined);
});

it("the lane summary reuses the house formatter", () => {
  const lanes = [
    { name: "coding", running: 1, queued: 0, answered: 0 },
    { name: "review", running: 0, queued: 0, answered: 2 },
  ];
  const overlay = make(() => snapshot({ rows: [row({ id: "child:r1" })], lanes }));
  const lines = overlay.render(70);
  for (const lane of lanes) {
    assert.ok(
      EffectArray.some(lines, (line) => EffectString.includes(line, laneLine(lane))),
      laneLine(lane),
    );
  }
});

it("the omitted line reuses the house sentence", () => {
  const withOmitted = make(() => snapshot({ rows: [row({ id: "child:r1" })], omitted: 5 }));
  assert.ok(
    EffectArray.some(withOmitted.render(60), (line) =>
      EffectString.includes(line, "5 older runs not shown."),
    ),
  );

  const without = make(() => snapshot({ rows: [row({ id: "child:r1" })], omitted: 0 }));
  assert.ok(
    !EffectArray.some(without.render(60), (line) =>
      EffectString.includes(line, "older runs not shown."),
    ),
  );
});

it("pending gates are listed oldest first", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" })],
    gates: [
      gate({ gate: "later", idleMs: 1_000 }),
      gate({ gate: "oldest", idleMs: 3_000 }),
      gate({ gate: "middle", idleMs: 2_000 }),
    ],
  });
  const overlay = make(() => current);
  const lines = overlay.render(80);
  const order = EffectArray.map(["oldest", "middle", "later"], (name) =>
    Option.getOrElse(
      EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, `gate ${name}`)),
      () => -1,
    ),
  );
  assert.ok(
    order[0]! >= 0 && order[0]! < order[1]! && order[1]! < order[2]!,
    EffectArray.join(lines, "\n"),
  );
});

it("the overlay bounds itself and scrolls to the cursor", () => {
  const rows = Array.from({ length: 40 }, (_, index) =>
    row({ id: `row ${index}`, label: `row ${index}` }),
  );
  const overlay = make(() => snapshot({ rows }));
  overlay.handleInput("\x1b[A");
  for (let index = 0; index < 39; index += 1) overlay.handleInput("\x1b[B");
  const lines = overlay.render(80);
  assert.ok(EffectArray.some(lines, (line) => EffectString.includes(line, "row 39")));
  assert.ok(
    !EffectArray.some(lines, (line) => EffectString.includes(line, "row 0")),
    EffectArray.join(lines, "\n"),
  );
  assert.strictEqual(
    EffectArray.filter(lines as readonly string[], (line) => EffectString.includes(line, "row "))
      .length,
    12,
  );
});

it("the footer is the pinned key line", () => {
  const overlay = make(() => snapshot({ rows: [row({ id: "child:r1" })] }));
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.strictEqual(overlay.render(80).at(-2)?.includes(OVERLAY_FOOTER), true);
});

it("the overlay renders inside the house box with its label", () => {
  const overlay = make(() => snapshot({ rows: [row({ id: "child:r1" })] }));
  const lines = overlay.render(80);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(lines[0]?.includes("Delegates"));
  for (const line of lines) assert.ok(visibleWidth(line) <= 80, `${visibleWidth(line)}: ${line}`);
});

it("the status line renders above the footer when present", () => {
  const overlay = make(() => snapshot({ rows: [row({ id: "child:r1" })] }), {
    statusLine: () => "stopped run run:one",
  });
  const lines = overlay.render(80);
  const status = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "stopped run run:one")),
    () => -1,
  );
  const footer = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, OVERLAY_FOOTER)),
    () => -1,
  );
  assert.ok(status >= 0 && status < footer, EffectArray.join(lines, "\n"));
});

it("i expands the selected row into its detail block", () => {
  const current = snapshot({
    rows: [
      row({
        id: "child:r1",
        label: "deployer",
        lane: "coding",
        status: "waiting",
        conversationId: 7,
        gates: ["deploy"],
        diagnostic: null,
        idleMs: 4_000,
      }),
    ],
  });
  const overlay = make(() => current);
  overlay.handleInput("i");
  const rendered = overlay.render(80);
  const lines = EffectArray.join(rendered, "\n");
  assert.match(lines, /definition deployer · lane coding · status waiting/);
  assert.match(lines, /conversation 7 · gates deploy/);
  assert.match(lines, /diagnostic none · age 4s/);
  assert.ok(
    EffectArray.some(rendered, (line) => EffectString.includes(line, "  ├ definition deployer")),
  );
  assert.ok(
    EffectArray.some(rendered, (line) => EffectString.includes(line, "  └ diagnostic none")),
  );
  assert.ok(!EffectArray.some(rendered, (line) => EffectString.includes(line, "→ definition")));
});

it("a finished detail block names took instead of an age", () => {
  const current = snapshot({
    rows: [
      row({
        id: "child:r1",
        label: "deployer",
        status: "stopped",
        durationMs: 12_000,
        idleMs: 60_000,
      }),
    ],
  });
  const overlay = make(() => current);
  overlay.handleInput("i");
  const lines = EffectArray.join(overlay.render(80), "\n");
  assert.match(lines, /took 12s/);
  assert.ok(!EffectString.includes(lines, "age 1m"), lines);
});

it("i again collapses it", () => {
  const current = snapshot({ rows: [row({ id: "child:r1" })] });
  const overlay = make(() => current);
  overlay.handleInput("i");
  assert.match(EffectArray.join(overlay.render(80), "\n"), /definition/);
  overlay.handleInput("i");
  assert.ok(!EffectString.includes(EffectArray.join(overlay.render(80), "\n"), "definition "));
  assert.strictEqual(overlay.selectedId(), "child:r1");
});

it("i expands a gate row with the gate's own fields", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" })],
    gates: [gate({ gate: "deploy", lane: "coding", tool: "bash", idleMs: 40_000 })],
  });
  const overlay = make(() => current);
  overlay.handleInput("\x1b[B");
  overlay.handleInput("i");
  assert.match(
    EffectArray.join(overlay.render(80), "\n"),
    /gate deploy · run run:one · lane coding · bash · 40s/,
  );
});

it("enter expands the selected run row and dispatches no action", () => {
  const current = snapshot({ rows: [row({ id: "child:r1", label: "deployer" })] });
  const actions: string[] = [];
  const overlay = make(() => current, { onAction: (id, verb) => actions.push(`${id}:${verb}`) });
  overlay.handleInput("\r");
  assert.match(EffectArray.join(overlay.render(80), "\n"), /definition deployer/);
  assert.deepStrictEqual(actions, []);
});

it("enter expands a gate row and dispatches no action", () => {
  const current = snapshot({
    rows: [],
    gates: [gate({ gate: "deploy", lane: "coding", tool: "bash", idleMs: 40_000 })],
  });
  const actions: string[] = [];
  const overlay = make(() => current, { onAction: (id, verb) => actions.push(`${id}:${verb}`) });
  overlay.handleInput("\r");
  assert.match(
    EffectArray.join(overlay.render(80), "\n"),
    /gate deploy · run run:one · lane coding · bash · 40s/,
  );
  assert.deepStrictEqual(actions, []);
});

it("a finished row names took with a fixed duration, not an age", () => {
  const current = snapshot({
    rows: [
      row({ id: "child:r1", label: "deployer", status: "stopped", durationMs: 12_000 }),
      row({ id: "child:r2", label: "scout", status: "answered", durationMs: 72_000 }),
    ],
  });
  const overlay = make(() => current);
  const lines = overlay.render(80);
  assert.ok(
    EffectArray.some(lines, (line) => EffectString.includes(line, "deployer · stopped · took 12s")),
    EffectArray.join(lines, "\n"),
  );
  assert.ok(
    EffectArray.some(lines, (line) =>
      EffectString.includes(line, "scout · answered · took 1m 12s"),
    ),
    EffectArray.join(lines, "\n"),
  );
  assert.ok(
    !EffectArray.some(lines, (line) => EffectString.includes(line, "ago")),
    EffectArray.join(lines, "\n"),
  );
});

it("s stops, a approves and d denies", () => {
  const current = snapshot({
    rows: [row({ id: "child:r1" })],
    gates: [gate({ gate: "deploy" })],
  });
  const actions: string[] = [];
  const overlay = make(() => current, { onAction: (id, verb) => actions.push(`${id}:${verb}`) });
  overlay.handleInput("s");
  overlay.handleInput("\x1b[B");
  overlay.handleInput("a");
  overlay.handleInput("d");
  assert.deepStrictEqual(actions, [
    "child:r1:stop",
    "gate:run:one:deploy:approve",
    "gate:run:one:deploy:deny",
  ]);
});

it("the status line survives the push that settles the row", () => {
  let current = snapshot({ rows: [row({ id: "child:r1", label: "r1", status: "running" })] });
  const overlay = make(() => current, { statusLine: () => "stopped run r1" });
  current = snapshot({ rows: [row({ id: "child:r1", label: "r1", status: "stopped" })] });
  const lines = EffectArray.join(overlay.render(80), "\n");
  assert.match(lines, /stopped run r1/);
  assert.match(lines, /r1 · stopped/);
});

it("one row expands at a time", () => {
  let current = snapshot({
    rows: [row({ id: "child:r1", label: "r1" }), row({ id: "child:r2", label: "r2" })],
  });
  const overlay = make(() => current);
  overlay.handleInput("i");
  overlay.handleInput("\x1b[B");
  overlay.handleInput("i");
  const lines = overlay.render(80);
  assert.strictEqual(
    EffectArray.filter(lines, (line) => EffectString.includes(line, "definition ")).length,
    1,
  );
  const expanded = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "definition ")),
    () => -1,
  );
  const second = Option.getOrElse(
    EffectArray.findFirstIndex(lines, (line) => EffectString.includes(line, "r2 · running")),
    () => -1,
  );
  assert.ok(expanded > second, EffectArray.join(lines, "\n"));
});

it("the expansion survives a snapshot replacement", () => {
  let current = snapshot({ rows: [row({ id: "child:r1", label: "r1", tool: "bash" })] });
  const overlay = make(() => current);
  overlay.handleInput("i");
  current = snapshot({
    rows: [row({ id: "child:r1", label: "r1", tool: "read", idleMs: 9_000 })],
  });
  assert.match(EffectArray.join(overlay.render(80), "\n"), /r1 · running · read/);
  assert.match(EffectArray.join(overlay.render(80), "\n"), /age 9s/);
});

it("the expansion closes when its row leaves the snapshot", () => {
  let current = snapshot({
    rows: [row({ id: "child:r1", label: "r1" }), row({ id: "child:r2", label: "r2" })],
  });
  const overlay = make(() => current);
  overlay.handleInput("i");
  current = snapshot({ rows: [row({ id: "child:r2", label: "r2" })] });
  const lines = overlay.render(80);
  assert.ok(
    !EffectArray.some(lines, (line) => EffectString.includes(line, "definition ")),
    EffectArray.join(lines, "\n"),
  );
  assert.strictEqual(overlay.selectedId(), "child:r2");
});

const request = (input: Partial<RequestRow> & { readonly requestId: string }): RequestRow => ({
  id: `request:run:one:${input.requestId}`,
  runId: "run:one",
  prompt: "Which environment?",
  options: ["staging", "production"],
  deadline: 9_000,
  ...input,
});

it("the overlay names a request on its run row and in its own section", () => {
  const current = snapshot({
    rows: [row({ id: "run:run:one", requests: ["12:c1"] })],
    requests: [request({ requestId: "12:c1" })],
  });
  const rows = rowsOf(current);
  const run = Option.getOrUndefined(
    EffectArray.findFirst(rows, (entry) => entry.id === "run:run:one"),
  );
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(run?.lines[0]?.endsWith("request 12:c1"), run?.lines[0] ?? "");
  assert.strictEqual(EffectArray.filter(rows, (entry) => entry.header === GATES_HEADER).length, 0);
  assert.strictEqual(
    EffectArray.filter(rows, (entry) => entry.header === REQUESTS_HEADER).length,
    1,
  );

  const expanded = rowsOf(current, "request:run:one:12:c1");
  const detail =
    Option.getOrUndefined(
      EffectArray.findFirst(expanded, (entry) => entry.id === "request:run:one:12:c1"),
    )?.lines ?? [];
  assert.ok(
    EffectArray.some(detail, (line) => EffectString.includes(line, "Which environment?")),
    EffectArray.join(detail, "\n"),
  );
  assert.ok(
    EffectArray.some(detail, (line) =>
      EffectString.includes(line, DateTime.formatIso(DateTime.makeUnsafe(9_000))),
    ),
    EffectArray.join(detail, "\n"),
  );
  assert.ok(
    EffectArray.some(detail, (line) => EffectString.includes(line, "staging, production")),
    EffectArray.join(detail, "\n"),
  );
  for (const line of detail.slice(1)) assert.ok(line.length <= REQUEST_DETAIL_WIDTH, line);
});
