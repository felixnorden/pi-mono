import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Record as EffectRecord } from "effect";
import { TodoItem, TodoList } from "../core/domain.ts";
import { buildView } from "../core/view.ts";
import { firstBoundaryOutcome, boundaryOutcome, writesSurvive } from "./boundary.ts";
import {
  containsSymbol,
  emptyFootprint,
  fingerprintOf,
  type BatchFootprint,
  type FileProbe,
} from "./observations.ts";

/** A probe over a path-to-text map. `findSymbol` scans the same map. */
const probeOf = (files: Readonly<Record<string, string>>): FileProbe => ({
  read: (path) => files[path],
  findSymbol: (symbol) =>
    EffectArray.map(
      EffectArray.filter(EffectRecord.toEntries(files), ([, text]) => containsSymbol(text, symbol)),
      ([path]) => path,
    ),
});

interface ItemSpec {
  readonly id: number;
  readonly done?: boolean;
  readonly deps?: readonly number[];
  readonly groups?: readonly number[];
  readonly refs?: TodoItem["refs"];
}

/** One list with `name`, its items built from `specs`. */
const listOf = (name: string, specs: readonly ItemSpec[]): TodoList =>
  TodoList.make({
    id: 1,
    name,
    nextItemId: specs.length + 1,
    items: EffectArray.map(specs, (spec) =>
      TodoItem.make({
        id: spec.id,
        title: `item ${spec.id}`,
        done: spec.done ?? false,
        deps: EffectArray.map(spec.deps ?? [], (id) => `${name}:${id}`),
        groups: EffectArray.map(spec.groups ?? [], (id) => `${name}:${id}`),
        refs: [...(spec.refs ?? [])],
      }),
    ),
  });

const wrote = (path: string, spans: readonly string[] = []): BatchFootprint => ({
  ...emptyFootprint(),
  wrote: [{ path, spans }],
});

const CAP = 8;

// ---------------------------------------------------------------------------
// The two proof halves
// ---------------------------------------------------------------------------

it("a surviving recorded write passes the first half", () => {
  assert.strictEqual(writesSurvive(wrote("src/a.ts"), probeOf({ "src/a.ts": "export {};" })), true);
});

it("an empty footprint fails the first half", () => {
  assert.strictEqual(writesSurvive(emptyFootprint(), probeOf({})), false);
});

it("a recorded write that no longer resolves fails the first half", () => {
  assert.strictEqual(writesSurvive(wrote("src/a.ts"), probeOf({})), false);
});

it("a recorded write whose fingerprint changed fails the first half", () => {
  const before = "line one\nline two";
  const footprint: BatchFootprint = {
    ...emptyFootprint(),
    wrote: [{ path: "src/a.ts", spans: ["1"], fingerprint: fingerprintOf("line one") }],
  };
  assert.strictEqual(writesSurvive(footprint, probeOf({ "src/a.ts": before })), true);
  assert.strictEqual(writesSurvive(footprint, probeOf({ "src/a.ts": "rewritten" })), false);
});

// ---------------------------------------------------------------------------
// The outcome
// ---------------------------------------------------------------------------

it("a dep seam that splits a chain is a proven boundary when both halves hold", () => {
  const list = listOf("Work", [
    { id: 1, done: true },
    { id: 2, deps: [1] },
    { id: 3, deps: [2] },
  ]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: CAP,
  });

  assert.strictEqual(outcome.kind, "proven");
  if (outcome.kind !== "proven") return;
  assert.deepStrictEqual(outcome.subject, ["Work:1"]);
  assert.deepStrictEqual(outcome.judged, ["Work:2", "Work:3"]);
  assert.strictEqual(outcome.groupOrdinal, 1);
});

it("a boundary with no declarations is proven on the batch-write half alone", () => {
  const list = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: CAP,
  });
  assert.strictEqual(outcome.kind, "proven");
});

it("a next-chunk member declaring an unreadable reference makes the seam unproven", () => {
  const list = listOf("Work", [
    { id: 1, done: true },
    { id: 2, refs: [{ kind: "path", path: "src/gone.ts" }] },
    { id: 3, deps: [2] },
  ]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: CAP,
  });

  assert.strictEqual(outcome.kind, "unproven");
  if (outcome.kind !== "unproven") return;
  assert.deepStrictEqual(outcome.judged, ["Work:2", "Work:3"]);
});

it("a next-chunk member whose recorded span drifted makes the seam unproven", () => {
  const list = listOf("Work", [
    { id: 1, done: true },
    { id: 2, refs: [{ kind: "path", path: "src/b.ts", span: "1" }] },
  ]);
  const footprint: BatchFootprint = {
    ...emptyFootprint(),
    wrote: [{ path: "src/b.ts", spans: ["1"], fingerprint: fingerprintOf("old line") }],
  };
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint,
    band: "between",
    probe: probeOf({ "src/b.ts": "new line" }),
    cap: CAP,
  });

  assert.strictEqual(outcome.kind, "unproven");
  if (outcome.kind !== "unproven") return;
  assert.deepStrictEqual(outcome.judged, ["Work:2"]);
});

it("a recorded write that no longer resolves leaves the seam unproven", () => {
  const list = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({}),
    cap: CAP,
  });
  assert.strictEqual(outcome.kind, "unproven");
});

it("a recorded write whose fingerprint changed leaves the seam unproven", () => {
  const list = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const footprint: BatchFootprint = {
    ...emptyFootprint(),
    wrote: [{ path: "src/a.ts", spans: [], fingerprint: fingerprintOf("old") }],
  };
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint,
    band: "between",
    probe: probeOf({ "src/a.ts": "new" }),
    cap: CAP,
  });
  assert.strictEqual(outcome.kind, "unproven");
});

it("an empty footprint proves nothing", () => {
  const list = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: emptyFootprint(),
    band: "between",
    probe: probeOf({}),
    cap: CAP,
  });
  assert.strictEqual(outcome.kind, "unproven");
});

it("a closed chunk larger than the member cap is truncated and never compacted", () => {
  const list = listOf("Work", [
    { id: 1, done: true, groups: [2, 3] },
    { id: 2, done: true, groups: [1] },
    { id: 3, done: true, groups: [1] },
    { id: 4 },
  ]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: 2,
  });

  assert.strictEqual(outcome.kind, "truncated");
  if (outcome.kind !== "truncated") return;
  assert.strictEqual(outcome.closed, 3);
  assert.strictEqual(outcome.cap, 2);
  assert.strictEqual(outcome.groupOrdinal, 1);
});

it("an open chunk is mid-component and never compacts", () => {
  const list = listOf("Work", [
    { id: 1, done: true, groups: [2] },
    { id: 2, groups: [1] },
    { id: 3 },
  ]);
  const outcome = boundaryOutcome({
    view: buildView(list),
    listName: list.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between",
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: CAP,
  });
  assert.strictEqual(outcome.kind, "mid-component");
});

it("a floor veto comes first, whatever the chunk would prove", () => {
  const list = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  for (const band of ["below-floor", "unknown"] as const) {
    const outcome = boundaryOutcome({
      view: buildView(list),
      listName: list.name,
      completedIds: [1],
      footprint: wrote("src/a.ts"),
      band,
      probe: probeOf({ "src/a.ts": "export {};" }),
      cap: CAP,
    });
    assert.strictEqual(outcome.kind, "floor-veto");
  }
});

it("two completed lists are evaluated in batch order and never merged", () => {
  const work = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const home = listOf("Home", [{ id: 1, done: true }, { id: 2 }]);
  const workInput = {
    view: buildView(work),
    listName: work.name,
    completedIds: [1],
    footprint: wrote("src/a.ts"),
    band: "between" as const,
    probe: probeOf({ "src/a.ts": "export {};" }),
    cap: CAP,
  };
  const homeInput = {
    view: buildView(home),
    listName: home.name,
    completedIds: [1],
    footprint: wrote("src/b.ts"),
    band: "between" as const,
    probe: probeOf({ "src/b.ts": "export {};" }),
    cap: CAP,
  };

  const first = firstBoundaryOutcome([workInput, homeInput]);
  assert.strictEqual(first?.kind, "proven");
  if (first?.kind !== "proven") return;
  assert.deepStrictEqual(first.subject, ["Work:1"]);
  assert.deepStrictEqual(first.judged, ["Work:2"]);

  // The first proven boundary wins even when the second list proves too, and
  // the reverse order names the other list only.
  const reversed = firstBoundaryOutcome([homeInput, workInput]);
  assert.strictEqual(reversed?.kind, "proven");
  if (reversed?.kind !== "proven") return;
  assert.deepStrictEqual(reversed.subject, ["Home:1"]);
  assert.deepStrictEqual(reversed.judged, ["Home:2"]);
});

it("the first proven boundary wins over an earlier unproven one", () => {
  const work = listOf("Work", [{ id: 1, done: true }, { id: 2 }]);
  const home = listOf("Home", [{ id: 1, done: true }, { id: 2 }]);
  const unproven = {
    view: buildView(work),
    listName: work.name,
    completedIds: [1],
    footprint: emptyFootprint(),
    band: "between" as const,
    probe: probeOf({}),
    cap: CAP,
  };
  const proven = {
    view: buildView(home),
    listName: home.name,
    completedIds: [1],
    footprint: wrote("src/b.ts"),
    band: "between" as const,
    probe: probeOf({ "src/b.ts": "export {};" }),
    cap: CAP,
  };

  assert.strictEqual(firstBoundaryOutcome([unproven, proven])?.kind, "proven");
  // With no proven boundary, the first unproven one is the decision's subject.
  assert.strictEqual(firstBoundaryOutcome([unproven, unproven])?.kind, "unproven");
});
