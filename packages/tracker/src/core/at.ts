/**
 * The value at an index the caller has already validated.
 *
 * `noUncheckedIndexedAccess` cannot see that an index comes from a walk over
 * the same array, so an index outside it is an invariant violation here, not a
 * runtime case. Use this instead of an assertion, and never add a guard for a
 * branch the types already exclude: pass the narrowed value in.
 */
export const at = <T>(values: readonly T[], index: number): T => {
  const value = values[index];
  if (value === undefined) throw new Error(`index ${index} is outside a run of ${values.length}`);
  return value;
};
