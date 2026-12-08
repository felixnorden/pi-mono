import { Array as EffectArray, Arbitrary, Function, Schema } from "effect";

/**
 * The package-local text helper, admitted to the kit once a second package
 * needed it.
 *
 * `alphabet` is a list of graphemes, not code points: a package that treats a
 * ZWJ sequence or an emoji-plus-selector as one unit lists that unit as one
 * entry. Generation draws indices, so it never rejects and never exhausts.
 */
export const textFrom: {
  (options: {
    readonly minLength: number;
    readonly maxLength: number;
  }): (alphabet: readonly string[]) => Arbitrary.Arbitrary<string>;
  (
    alphabet: readonly string[],
    options: { readonly minLength: number; readonly maxLength: number },
  ): Arbitrary.Arbitrary<string>;
} = Function.dual(
  2,
  (
    alphabet: readonly string[],
    options: { readonly minLength: number; readonly maxLength: number },
  ): Arbitrary.Arbitrary<string> =>
    Arbitrary.map(
      Arbitrary.array(
        Arbitrary.schema(
          Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: alphabet.length - 1 })),
        ),
        { minLength: options.minLength, maxLength: options.maxLength },
      ),
      (indexes) =>
        EffectArray.join(
          EffectArray.map(indexes, (index) => alphabet[index] ?? ""),
          "",
        ),
    ),
);
