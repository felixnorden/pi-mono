import { textFrom } from "@ftrdotdev/pi-test-kit";
import { Array as EffectArray, Arbitrary, Schema, String as EffectString } from "effect";
import type { QuestionListParams } from "../src/core/domain.ts";

/**
 * Generators for the inquiry package's property tests.
 *
 * They live outside `src/` because the package ships `src` wholesale, so a
 * co-located generator would publish test-only code.
 */

/**
 * The permitted text alphabet: printable ASCII, CJK, astral emoji (including a
 * ZWJ sequence), combining marks, and newline. One unit is one grapheme.
 */
const permittedAlphabet = [
  "a",
  "Z",
  "0",
  " ",
  ".",
  "-",
  "|",
  "\n",
  "界",
  "😀",
  "👍",
  "❤️",
  "🏳️‍🌈",
  "➡️",
  "❓",
  "é",
  "\u0301",
];

const bodyTextArbitrary = textFrom(permittedAlphabet, { minLength: 0, maxLength: 40 });

/**
 * Canaries that make the boundary cases reachable: a leading run of two emoji
 * (the strip law must handle more than one) and a token longer than the largest
 * width the laws draw (the wrap law must break it).
 */
const leadingEmojiCanary = "➡️ ➡️ twice";
const longTokenCanary = EffectString.repeat("x", 220);

/** Permitted text, with the boundary canaries drawn as literals. */
export const permittedTextArbitrary: Arbitrary.Arbitrary<string> = Arbitrary.map(
  Arbitrary.all({
    body: bodyTextArbitrary,
    pick: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  }),
  ({ body, pick }) =>
    pick === 1
      ? `${leadingEmojiCanary}\n${body}`
      : pick === 2
        ? `${body} ${longTokenCanary}`
        : body,
);

/** A terminal width the rendering laws draw: 20..200 columns. */
export const widthArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 20, maximum: 200 })),
);

/**
 * Valid question-list params with at least one question, so no law is vacuous
 * on an empty list.
 *
 * The text alphabet is plain (ASCII, CJK, combining marks, newline) and carries
 * no emoji, so a preservation law is well-defined: normalization strips leading
 * marker emoji, which would otherwise rewrite the very text the law compares.
 * The construction also satisfies the wire schema's recommendation rule by
 * construction: a single-choice question recommends at most one option.
 */
const plainAlphabet = ["a", "Z", "0", " ", ".", "-", "|", "\n", "界", "é", "\u0301"];
const plainTextArbitrary = textFrom(plainAlphabet, { minLength: 0, maxLength: 20 });
const plainDescriptionArbitrary = textFrom(plainAlphabet, { minLength: 1, maxLength: 20 });

const questionParamsFrom = (text: Arbitrary.Arbitrary<string>) =>
  Arbitrary.map(
    Arbitrary.all({
      prompt: text,
      id: text,
      hasId: Arbitrary.schema(Schema.Boolean),
      label: text,
      hasLabel: Arbitrary.schema(Schema.Boolean),
      allowOther: Arbitrary.schema(Schema.Boolean),
      multiple: Arbitrary.schema(Schema.Boolean),
      options: Arbitrary.array(
        Arbitrary.all({
          label: text,
          description: plainDescriptionArbitrary,
          hasDescription: Arbitrary.schema(Schema.Boolean),
          recommended: Arbitrary.schema(Schema.Boolean),
        }),
        { minLength: 0, maxLength: 3 },
      ),
      singleRecommendation: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
      ),
    }),
    ({ prompt, id, hasId, label, hasLabel, allowOther, multiple, options, ...rest }) => ({
      prompt,
      options: EffectArray.map(options, (option, index) => ({
        label: option.label,
        ...(option.hasDescription ? { description: option.description } : {}),
        ...(multiple
          ? { recommended: option.recommended }
          : option.recommended && index === rest.singleRecommendation
            ? { recommended: true }
            : {}),
      })),
      ...(hasId ? { id } : {}),
      ...(hasLabel ? { label } : {}),
      allowOther,
      multiple,
    }),
  );

export const questionParamsArbitrary: Arbitrary.Arbitrary<QuestionListParams> = Arbitrary.map(
  Arbitrary.array(questionParamsFrom(plainTextArbitrary), { minLength: 1, maxLength: 3 }),
  (questions) => ({ questions }),
);

/** One code point from a small mixed alphabet, including an astral character. */
const codePointAlphabet = ["a", "Z", " ", "😀", "界", "é", "\u0301", "\n"];

export const singleCodePointArbitrary: Arbitrary.Arbitrary<string> = Arbitrary.map(
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: codePointAlphabet.length - 1 })),
  ),
  (index) => codePointAlphabet[index] ?? "a",
);

/** An insert payload: permitted text of a few graphemes. */
export const editorInputArbitrary = textFrom(permittedAlphabet, { minLength: 0, maxLength: 6 });

/** How many movement steps a law tries, so clamping is reached in both directions. */
export const stepsArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 })),
);

/**
 * Permitted text plus the paste hazards the sanitizer must remove: a carriage
 * return and a control code point, drawn as literals.
 */
export const pasteTextArbitrary: Arbitrary.Arbitrary<string> = Arbitrary.map(
  Arbitrary.all({
    body: bodyTextArbitrary,
    pick: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
  }),
  ({ body, pick }) =>
    pick === 1 ? `${body}\r\n${body}` : pick === 2 ? `${body}\u0001${body}` : body,
);

/** A raw cursor seed; the editor laws map it into the text's code point range. */
export const cursorSeedArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
);

/**
 * Control bytes no key table claims. Every byte a key could claim is excluded
 * by construction: 0x09 tab, 0x0a and 0x0d enter/shift-enter, 0x1b escape, and
 * 0x08/0x7f backspace and delete.
 */
const refusedControlBytes = [
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13,
  0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a,
];

export const refusedControlByteArbitrary = Arbitrary.schema(Schema.Literals(refusedControlBytes));
