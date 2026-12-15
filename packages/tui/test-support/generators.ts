import { textFrom } from "@ftrdotdev/pi-test-kit";
import { Array as Arr, Arbitrary, Number as Num, Schema } from "effect";
import { TuiConfig } from "../src/config.ts";

/**
 * Generators for the tui package's property tests.
 *
 * They live outside `src/` because the package ships `src` wholesale, so a
 * co-located generator would publish test-only code.
 */

/** Printable ASCII only: the frame laws measure the composed line in cells, one per unit. */
const asciiAlphabet = ["a", "b", "Z", "0", " ", ".", "-", "/", "_", "|", ":", "#"];

/**
 * Frame geometry: padding and width are coupled by construction, so the width
 * always leaves room for both pads plus one content column and never exceeds
 * 200. No filter, so no sample is discarded.
 */
const frameShapeArbitrary = Arbitrary.all({
  paddingX: Arbitrary.schema(Schema.Literals([0, 1])),
  extraWidth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 197 }))),
  label: textFrom(asciiAlphabet, { minLength: 0, maxLength: 40 }),
  labelSuffix: textFrom(asciiAlphabet, { minLength: 0, maxLength: 10 }),
});

export const frameOptionsArbitrary = Arbitrary.map(
  frameShapeArbitrary,
  ({ paddingX, extraWidth, label, labelSuffix }) => ({
    paddingX,
    width: 3 + 2 * paddingX + extraWidth,
    label,
    labelSuffix,
  }),
);

/** One context-bar render: percentage, bar width, and the glyph set. */
const barShapeArbitrary = Arbitrary.all({
  pct: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 150 }))),
  barWidth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
  mode: Arbitrary.schema(Schema.Literals(["ascii", "nerd"])),
});

export const barArbitrary = barShapeArbitrary;

/** A declaration plan: 0-8 rows with unique priorities, for the fit property. */
export const segmentPlanArbitrary = Arbitrary.map(
  Arbitrary.array(
    Arbitrary.all({
      priority: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
      minWidth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))),
      degradation: Arbitrary.schema(Schema.Literals(["drop", "truncate", "drop-then-truncate"])),
      align: Arbitrary.schema(Schema.Literals(["left", "right"])),
      separator: Arbitrary.schema(Schema.Literals([" ", " · ", " | "])),
      line: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
      text: textFrom(asciiAlphabet, { minLength: 0, maxLength: 40 }),
    }),
    { minLength: 0, maxLength: 8 },
  ),
  // Unique priorities are a total order, whichever way the row array is ordered.
  (rows) => Arr.map(rows, (row, i) => ({ ...row, priority: i + 1 })),
);

/** Two percentages already ordered, for the monotonicity clause. */
export const barPairArbitrary = Arbitrary.map(
  Arbitrary.all({
    first: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 150 }))),
    second: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 150 }))),
    barWidth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
    mode: Arbitrary.schema(Schema.Literals(["ascii", "nerd"])),
  }),
  ({ first, second, barWidth, mode }) => ({
    left: Math.min(first, second),
    right: Math.max(first, second),
    barWidth,
    mode,
  }),
);

/** A path built from slash-joined ASCII segments, plus the target length. */
export const pathArbitrary = Arbitrary.map(
  Arbitrary.all({
    pathSegments: Arbitrary.array(textFrom(asciiAlphabet, { minLength: 1, maxLength: 6 }), {
      minLength: 1,
      maxLength: 4,
    }),
    maxLen: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 }))),
  }),
  ({ pathSegments, maxLen }) => ({ path: Arr.join(pathSegments, "/"), maxLen }),
);

/** Two ASCII blocks and the width they share. */
export const alignArbitrary = Arbitrary.all({
  left: textFrom(asciiAlphabet, { minLength: 0, maxLength: 20 }),
  right: textFrom(asciiAlphabet, { minLength: 0, maxLength: 20 }),
  width: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 80 }))),
});

/**
 * Non-empty prioritized segments plus the width they must fit.
 *
 * Each segment text starts with a marker unique to its position, so no text is
 * a prefix of another: the property can map a kept text back to the segment it
 * came from without guessing, even after truncation keeps only a prefix.
 */
export const segmentMarker = ["A", "B", "C", "D"];

export const segmentsArbitrary = Arbitrary.all({
  segments: Arbitrary.array(
    Arbitrary.all({
      body: textFrom(asciiAlphabet, { minLength: 0, maxLength: 19 }),
      priority: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
    }),
    { minLength: 0, maxLength: 4 },
  ),
  maxWidth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 80 }))),
});

/** The porcelain v1 status code alphabet: two columns, plus space and `!`. */
const porcelainCodes = [" ", "M", "A", "D", "R", "C", "U", "?"];

const statusPathArbitrary = textFrom(["a", "b", "c", ".", "t", "x"], {
  minLength: 1,
  maxLength: 5,
});

/** One porcelain status line: a two-column code, a space, and a path. */
export const porcelainLineArbitrary = Arbitrary.map(
  Arbitrary.all({
    x: Arbitrary.schema(Schema.Literals(porcelainCodes)),
    y: Arbitrary.schema(Schema.Literals(porcelainCodes)),
    path: statusPathArbitrary,
  }),
  ({ x, y, path }) => `${x}${y} ${path}`,
);

/** Branch headers, including the detached form and an empty line. */
const headerLineArbitrary = Arbitrary.schema(
  Schema.Literals(["## main", "## HEAD (no branch)", "## main...origin/main [ahead 1]", ""]),
);

/** Headers and status lines together, so a header-invariance law has both. */
export const porcelainLinesArbitrary = Arbitrary.all({
  headers: Arbitrary.array(headerLineArbitrary, { minLength: 0, maxLength: 2 }),
  lines: Arbitrary.array(porcelainLineArbitrary, { minLength: 0, maxLength: 5 }),
});

/** A cursor anywhere in a small range, for the structural range law. */
const cursorPointArbitrary = Arbitrary.all({
  line: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
  col: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 }))),
});

export const rangeEndpointsArbitrary = Arbitrary.all({
  anchor: cursorPointArbitrary,
  active: cursorPointArbitrary,
});

/** Lines over an alphabet with irregular whitespace runs. */
const wordLineAlphabet = ["a", "b", "c", " ", ".", "-"];

const wordLinesArbitrary = Arbitrary.array(
  textFrom(wordLineAlphabet, { minLength: 0, maxLength: 10 }),
  { minLength: 1, maxLength: 5 },
);

/** Lines plus a cursor that always lands inside them. */
export const wordCursorArbitrary = Arbitrary.map(
  Arbitrary.all({
    lines: wordLinesArbitrary,
    lineSeed: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
    colSeed: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  }),
  ({ lines, lineSeed, colSeed }) => {
    const line = Math.min(lineSeed, lines.length - 1);
    const length = lines[line]?.length ?? 0;
    return { lines, cursor: { line, col: colSeed % (length + 1) } };
  },
);

/** A probability the file schema accepts: finite and strictly inside (0, 1). */
const probability = (value: number): number =>
  Number.isFinite(value) ? Num.clamp(value, { minimum: 0.05, maximum: 0.95 }) : 0.5;

/** A candidate cap the file schema accepts: a finite integer in [1, 20]. */
const candidateCap = (value: number): number =>
  Number.isFinite(value) ? Num.clamp(Math.round(value), { minimum: 1, maximum: 20 }) : 1;

/** A token threshold the file schema accepts: a positive integer in [1, 2_000_000]. */
const contextTokens = (value: number): number =>
  Number.isFinite(value) ? Num.clamp(Math.round(value), { minimum: 1, maximum: 2_000_000 }) : 1;

/**
 * A complete config, with the smart-compaction knobs mapped into the ranges the
 * file schema accepts: `TuiConfig` types them as plain numbers while the file
 * schema decodes with `Schema.Finite` and `Schema.Int`, so an unmapped
 * probability or candidate cap would falsify for JSON reasons, not code ones.
 */
export const configArbitrary: Arbitrary.Arbitrary<TuiConfig> = TuiConfig.pipe(
  Arbitrary.schema,
  Arbitrary.map((config) => ({
    ...config,
    smartCompaction: {
      ...config.smartCompaction,
      needsContextProbabilityThreshold: probability(
        config.smartCompaction.needsContextProbabilityThreshold,
      ),
      minAnswerConfidence: probability(config.smartCompaction.minAnswerConfidence),
      maxCandidates: candidateCap(config.smartCompaction.maxCandidates),
      minContextTokens: contextTokens(config.smartCompaction.minContextTokens),
      minContextFraction: probability(config.smartCompaction.minContextFraction),
      nudgeContextTokens: contextTokens(config.smartCompaction.nudgeContextTokens),
      nudgeContextFraction: probability(config.smartCompaction.nudgeContextFraction),
    },
  })),
);
