/* oxlint-disable effecttsgo/prefer-effect-number -- imports no Effect module, so the Effect-native form is unavailable */
/** The smallest usable budget: one round. */
export const MIN_MAX_TURNS = 1;

/**
 * One rule resolves the four levels once per child: child, then request, then
 * definition, then the config default; the first present value wins. The result
 * is clamped silently to `caps.maxTurns`, and floors at one round: a wire value
 * of zero or less would end a child before its first tool round.
 */
export const resolveMaxTurns = (input: {
  readonly child?: number | undefined;
  readonly request?: number | undefined;
  readonly definition?: number | undefined;
  readonly configDefault: number;
  readonly ceiling: number;
}): number =>
  Math.min(
    Math.max(
      input.child ?? input.request ?? input.definition ?? input.configDefault,
      MIN_MAX_TURNS,
    ),
    input.ceiling,
  );
