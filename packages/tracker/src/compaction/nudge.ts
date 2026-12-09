import { Array as EffectArray, Context, Effect, Layer, Option, Ref } from "effect";
import { displayRef } from "../core/deps.ts";

/** Custom-entry type of the agent-directed nudge message. */
export const NUDGE_CUSTOM_TYPE = "tracker/context-warning";

/** The two texts one nudge carries: one for the agent, one for the user. */
export interface Nudge {
  readonly message: string;
  readonly notice: string;
}

/** The band the nudge fires in. Only this band warns; nothing else does. */
export type NudgeBand = "at-or-above-nudge";

export interface NudgeInput {
  /** The effective next marker's stored ref; it always exists while work is ready. */
  readonly markerRef: string;
  readonly band: NudgeBand;
  /** The active group's ordinal, as the widget and `list` output show it. */
  readonly groupOrdinal: number;
  /** Every open ref in the active group, marker first. */
  readonly openRefs: readonly string[];
  /** The context percentage, rounded for display only. */
  readonly percent: number;
}

/** The agent-directed message: what the context is, what is left, what happened. */
export const nudgeMessage = (input: NudgeInput): string => {
  const refs = EffectArray.join(EffectArray.map(input.openRefs, displayRef), ", ");
  return `The context is at ${input.percent}% and group ‹${input.groupOrdinal}› still has ${input.openRefs.length} open items: ${refs}; nothing was compacted. Finish them, or clear the group edges with groups: [], before the window fills.`;
};

/** The one-line notice for the user. */
export const nudgeNotice = (input: NudgeInput): string =>
  `Context at ${input.percent}% — group ‹${input.groupOrdinal}› has ${input.openRefs.length} items left.`;

/**
 * The mid-group warning. It composes the two texts and suppresses repeats in
 * process memory, keyed on the marker ref and the band: the same marker at the
 * same band warns once, and a new marker or a new band re-arms it. The state is
 * never persisted and never holds a sentinel, because the effective marker is
 * total while any item is ready.
 */
export class Nudger extends Context.Service<
  Nudger,
  {
    /** One nudge for a fresh key, `None` when this key already warned. */
    readonly plan: (input: NudgeInput) => Effect.Effect<Option.Option<Nudge>>;
  }
>()("@ftrdotdev/pi-tracker/compaction/nudge/Nudger") {
  static readonly layer: Layer.Layer<Nudger> = Layer.effect(
    Nudger,
    Effect.gen(function* () {
      const delivered = yield* Ref.make<Option.Option<string>>(Option.none());
      const plan = Effect.fn("Nudger.plan")(function* (
        input: NudgeInput,
      ): Effect.fn.Return<Option.Option<Nudge>> {
        const key = `${input.markerRef}|${input.band}`;
        const fresh = yield* Ref.modify(delivered, (current) =>
          Option.contains(current, key) ? [false, current] : [true, Option.some(key)],
        );
        if (!fresh) return Option.none();
        return Option.some({
          message: nudgeMessage(input),
          notice: nudgeNotice(input),
        } satisfies Nudge);
      });
      return Nudger.of({ plan });
    }),
  );
}
