import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  Array as EffectArray,
  Arbitrary,
  Schema,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { segmentPlanArbitrary } from "../../test-support/generators.ts";
import { composeLine, fitSurface, type Decision } from "./budget.ts";
import type { SegmentDeclaration, Degradation } from "./declarations.ts";

// The engine knows nothing of pi, themes or `visibleWidth`: the test measures
// by code points, which is the same unit the ASCII fixtures use.
const measure = (text: string): number => Array.from(text).length;
const width = (text: string): number => measure(text);

/** The test's code-point truncator; production injects pi's `truncateToWidth`. */
const truncate = (text: string, maxWidth: number, ellipsis: string): string => {
  if (maxWidth <= 0) return "";
  if (measure(text) <= maxWidth) return text;
  const ellipsisWidth = measure(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    let clipped = "";
    for (const char of ellipsis) {
      if (measure(clipped + char) > maxWidth) break;
      clipped += char;
    }
    return clipped;
  }
  let prefix = "";
  for (const char of text) {
    if (measure(prefix + char) + ellipsisWidth > maxWidth) break;
    prefix += char;
  }
  return prefix + ellipsis;
};
const fitOptions = { measure, truncate } as const;

const declaration = (
  id: string,
  overrides: Partial<SegmentDeclaration> = {},
): SegmentDeclaration => ({
  id,
  fact: "cwd",
  line: 1,
  priority: 1,
  minWidth: 1,
  degradation: "truncate" as Degradation,
  align: "left",
  separator: " ",
  ...overrides,
});

const resolve = (entries: Record<string, string>) =>
  EffectArray.map(EffectRecord.toEntries(entries), ([id, text]) => ({ id, text }));

it("keeps everything when the width is sufficient", () => {
  // Arrange: two left segments that together need exactly 9 columns.
  const declarations = [
    declaration("first", { priority: 2, minWidth: 4 }),
    declaration("second", { priority: 1, minWidth: 4 }),
  ];
  const resolved = resolve({ first: "abcd", second: "wxyz" });

  // Act: fit at the exact width (4 + space + 4).
  const decisions = fitSurface(declarations, resolved, 9, { ...fitOptions });

  // Assert: both kept, in declaration order, composed at exactly 9.
  assert.deepStrictEqual(
    EffectArray.map(decisions, (entry) => [entry.id, entry.action]),
    [
      ["first", "keep"],
      ["second", "keep"],
    ],
  );
  assert.strictEqual(width(composeLine(decisions, 9)), 9);
});

it("drops the lowest priority first", () => {
  // Arrange: the same two segments.
  const declarations = [
    declaration("first", { priority: 2, minWidth: 4 }),
    declaration("second", { priority: 1, minWidth: 4 }),
  ];
  const resolved = resolve({ first: "abcd", second: "wxyz" });

  // Act: fit at one segment's width.
  const decisions = fitSurface(declarations, resolved, 4, { ...fitOptions });

  // Assert: the high priority survives; the low one drops for width.
  assert.strictEqual(decisions[0]!.action, "keep");
  assert.strictEqual(decisions[1]!.action, "drop");
  assert.strictEqual(decisions[1]!.text, "");
  assert.strictEqual(decisions[1]!.reason, "width");
});

it("truncates a truncate segment to its grant and never below minWidth", () => {
  // Arrange: one long branch name with a floor of 6.
  const declarations = [declaration("branch", { minWidth: 6 })];
  const resolved = resolve({ branch: "a-long-branch-name" });

  // Act: fit at 8.
  const decisions = fitSurface(declarations, resolved, 8, { ...fitOptions });

  // Assert: one truncation to exactly the grant, ending with the ellipsis.
  assert.strictEqual(decisions.length, 1);
  assert.strictEqual(decisions[0]!.action, "truncate");
  assert.strictEqual(width(decisions[0]!.text), 8);
  assert.ok(EffectString.endsWith(decisions[0]!.text, "..."));
});

it("a drop segment is never truncated; a truncate segment drops only below its floor", () => {
  // Arrange: a truncatable high priority and a drop-only low priority.
  const declarations = [
    declaration("branch", { priority: 2, minWidth: 6, degradation: "truncate" }),
    declaration("runtime", { priority: 1, minWidth: 4, degradation: "drop" }),
  ];
  const resolved = resolve({ branch: "0123456789", runtime: "abcdefghij" });

  // Act/Assert: the drop-only segment drops; the truncatable one keeps ≥ 6.
  const at8 = fitSurface(declarations, resolved, 8, { ...fitOptions });
  assert.strictEqual(at8[1]!.action, "drop");
  assert.notStrictEqual(at8[0]!.action, "drop");
  assert.ok(at8[0]!.width >= 6);

  // Act/Assert: at 5 the truncatable floor cannot be met, so it drops too.
  const at5 = fitSurface(declarations, resolved, 5, { ...fitOptions });
  assert.strictEqual(at5[0]!.action, "drop");
  assert.strictEqual(at5[0]!.reason, "width");

  // Act/Assert: a grant that clears the drop-only floor still cannot shrink it.
  // Ten columns of drop-only text plus a four-column keep at 12 leaves a
  // seven-column grant, which the old engine would truncate.
  const dropThenKeep = [
    declaration("runtime", { priority: 1, minWidth: 4, degradation: "drop" }),
    declaration("branch", { priority: 2, minWidth: 4, degradation: "truncate" }),
  ];
  const at12 = fitSurface(
    dropThenKeep,
    resolve({ runtime: "abcdefghij", branch: "wxyz" }),
    12,
    fitOptions,
  );
  assert.strictEqual(at12[0]!.action, "drop");
  assert.strictEqual(at12[0]!.reason, "width");
  assert.strictEqual(at12[1]!.action, "keep");
});

it("kept text never measures below its floor, whatever the degradation", () => {
  // Arrange: two floors of 6 and three available columns.
  for (const degradation of ["drop-then-truncate", "truncate"] as const) {
    const declarations = [declaration("only", { minWidth: 6, degradation })];

    // Act: fit far below the floor.
    const decisions = fitSurface(
      declarations,
      resolve({ only: "01234567890123456789" }),
      3,
      fitOptions,
    );

    // Assert: a drop, never a 3-column truncation and never an overflow.
    assert.strictEqual(decisions[0]!.action, "drop");
    assert.strictEqual(decisions[0]!.reason, "width");
  }
});

it("a declaration with no resolved text yields a drop with its reason", () => {
  // Arrange: only the second declaration resolves.
  const declarations = [declaration("missing"), declaration("present", { priority: 2 })];

  // Act: fit wide.
  const decisions = fitSurface(declarations, resolve({ present: "ok" }), 80, { ...fitOptions });

  // Assert: one decision per declaration, the first unavailable.
  assert.strictEqual(decisions.length, 2);
  assert.strictEqual(decisions[0]!.action, "drop");
  assert.strictEqual(decisions[0]!.text, "");
  assert.strictEqual(decisions[0]!.reason, "unavailable");
  assert.strictEqual(decisions[1]!.action, "keep");
});

it("keeps the right-aligned group on the right and counts its separator once", () => {
  // Arrange: one left segment and two right segments with a right-group separator.
  const declarations = [
    declaration("left", { priority: 9, minWidth: 4 }),
    declaration("rightA", { priority: 5, minWidth: 2, align: "right" }),
    declaration("rightB", { priority: 4, minWidth: 2, align: "right" }),
  ];
  const resolved = resolve({ left: "abcd", rightA: "xx", rightB: "yy" });

  // Act: fit at exactly 4 + 1 + (2 + 1 + 2).
  const decisions = fitSurface(declarations, resolved, 10, { ...fitOptions });

  // Assert: every decision carries its declaration separator; exact fit.
  assert.deepStrictEqual(
    EffectArray.map(decisions, (entry) => entry.separator),
    [" ", " ", " "],
  );
  assert.deepStrictEqual(
    EffectArray.map(decisions, (entry) => entry.action),
    ["keep", "keep", "keep"],
  );
  const composed = composeLine(decisions, 10);
  assert.strictEqual(width(composed), 10);
  assert.ok(EffectString.startsWith(composed, "abcd"));
  assert.ok(EffectString.endsWith(composed, "xx yy"));

  // Act/Assert: one column less drops the lowest-priority right segment and
  // the composed line still fits (padded between the groups).
  const narrower = fitSurface(declarations, resolved, 9, { ...fitOptions });
  assert.strictEqual(narrower[2]!.action, "drop");
  assert.ok(width(composeLine(narrower, 9)) <= 9);
});

it("measures a wide separator in columns when composing", () => {
  // Arrange: two right-aligned fields joined by a two-column separator.
  const wideMeasure = (text: string): number =>
    EffectArray.reduce(Array.from(text), 0, (total, char) => total + (char === "界" ? 2 : 1));
  const declarations = [
    declaration("a", { priority: 2, minWidth: 2, align: "right", separator: "界" }),
    declaration("b", { priority: 1, minWidth: 2, align: "right", separator: "界" }),
  ];

  // Act: fit at exactly 2 + 2 + 2 columns.
  const decisions = fitSurface(declarations, resolve({ a: "aa", b: "bb" }), 6, {
    measure: wideMeasure,
    truncate,
  });

  // Assert: composition pads by the measured separator width, not code points.
  assert.strictEqual(wideMeasure(composeLine(decisions, 6)), 6);
});

/** A width in the property's sweep, including zero and negative. */
const widthArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: -20, maximum: 200 })),
);

/** An optional per-line cap: 0 encodes "no cap". */
const maxPerLineArbitrary = Arbitrary.map(
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  (value) => (value === 0 ? undefined : value),
);

/** The generated plan plus the width it must fit. */
const fitCaseArbitrary = Arbitrary.all({
  plan: segmentPlanArbitrary,
  available: widthArbitrary,
  maxPerLine: maxPerLineArbitrary,
});

it.prop(
  "is total and deterministic at every width",
  { fit: fitCaseArbitrary },
  ({ fit }) => {
    // Arrange: generated declarations with unique ids and a resolved text each.
    const declarations = EffectArray.map(fit.plan, (row, index) =>
      declaration(`s${index}`, {
        priority: row.priority,
        minWidth: row.minWidth,
        degradation: row.degradation,
        align: row.align,
        line: row.line,
        separator: row.separator,
      }),
    );
    const resolved = EffectArray.map(fit.plan, (row, index) => ({
      id: `s${index}`,
      text: row.text,
    }));
    const options = {
      ...fitOptions,
      ...(fit.maxPerLine === undefined ? {} : { maxPerLine: fit.maxPerLine }),
    };

    // Act: fit twice.
    const first = fitSurface(declarations, resolved, fit.available, options);
    const second = fitSurface(declarations, resolved, fit.available, options);

    // Assert: determinism and totality.
    assert.deepStrictEqual(first, second);
    assert.strictEqual(first.length, declarations.length);
    assert.deepStrictEqual(
      EffectArray.map(first, (entry) => entry.id),
      EffectArray.map(declarations, (entry) => entry.id),
    );

    // Assert: floors hold, and nothing exceeds the available width.
    const priorityById = new Map(
      EffectArray.map(declarations, (entry) => [entry.id, entry.priority]),
    );
    const minWidthById = new Map(
      EffectArray.map(declarations, (entry) => [entry.id, entry.minWidth]),
    );
    for (const entry of first) {
      if (entry.action === "drop") continue;
      assert.ok(
        entry.width >= minWidthById.get(entry.id)!,
        `${entry.id}: kept ${entry.width} below its floor`,
      );
    }
    // Assert: each declared line composes within the available width.
    const byLine = new Map<number, Decision[]>();
    for (const entry of first) {
      byLine.set(entry.line, [...(byLine.get(entry.line) ?? []), entry]);
    }
    for (const lineDecisions of byLine.values()) {
      assert.ok(
        width(composeLine(lineDecisions, Math.max(0, fit.available))) <= Math.max(0, fit.available),
      );
    }

    // Assert: the narrow cap holds per line, when set.
    if (fit.maxPerLine !== undefined) {
      const keptPerLine = new Map<number, number>();
      for (const entry of first) {
        if (entry.action === "drop") continue;
        keptPerLine.set(entry.line, (keptPerLine.get(entry.line) ?? 0) + 1);
      }
      for (const kept of keptPerLine.values()) assert.ok(kept <= fit.maxPerLine);
    }

    // Assert: priority monotonicity within a line — nothing keeps below a
    // width drop. Fitting is per line, so the total order is per line too.
    for (const lineDecisions of byLine.values()) {
      const keptOnLine = EffectArray.map(
        EffectArray.filter(lineDecisions, (entry) => entry.action === "keep"),
        (entry) => priorityById.get(entry.id)!,
      );
      for (const entry of lineDecisions) {
        if (entry.action !== "drop" || entry.reason !== "width") continue;
        const dropped = priorityById.get(entry.id)!;
        for (const kept of keptOnLine) {
          assert.ok(kept >= dropped, `${entry.id}: a lower priority survived on its line`);
        }
      }
    }

    // Assert: a non-positive width drops every resolvable decision.
    if (fit.available <= 0) {
      for (const entry of first) {
        if (entry.reason === "unavailable") continue;
        assert.strictEqual(entry.action, "drop");
      }
    }

    // Assert: decisions mirror their declarations' alignment and separator.
    const declarationById = new Map(EffectArray.map(declarations, (entry) => [entry.id, entry]));
    for (const entry of first as readonly Decision[]) {
      const source = declarationById.get(entry.id)!;
      assert.strictEqual(entry.align, source.align);
      assert.strictEqual(entry.separator, source.separator);
    }
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
