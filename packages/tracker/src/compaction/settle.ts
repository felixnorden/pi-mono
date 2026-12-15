import { Array as EffectArray, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { formatItemRef } from "../core/deps.ts";
import { buildView, type TrackerView } from "../core/view.ts";
import { firstBoundaryOutcome, type BoundaryOutcome } from "./boundary.ts";
import { ClassifierGateway, type ClassifierRegistry } from "./classifier.ts";
import { selectSubject, type CompactionCandidate, type Subject } from "./candidate.ts";
import { CompletionObserver } from "./completion.ts";
import { buildDigests, compactQuestions } from "./digest.ts";
import {
  buildDecisionRecord,
  decisionRecordSchema,
  type DecisionRecord,
} from "./decision-record.ts";
import { FootprintRecorder } from "./footprint.ts";
import { Nudger } from "./nudge.ts";
import { productionFacts, type FileProbe } from "./observations.ts";
import { resumePointer } from "./pointer.ts";
import { acceptedRoute, buildRuleInput, resolveCandidates, route } from "./rules.ts";
import { SmartCompactionSettingsService } from "./settings.ts";
import { bandOf, type ContextUsageReading } from "./thresholds.ts";

/** How the run or turn that just reached the decision boundary ended. */
export type SettleOutcome = "completed" | "aborted" | "error";

/** Keep the context; a truncated chunk carries the notice the bridge shows. */
const KeepDecision = Schema.Struct({
  kind: Schema.Literal("keep"),
  record: Schema.optional(decisionRecordSchema),
  /** Set on a truncated chunk: the bridge notifies it. */
  notice: Schema.optional(Schema.String),
});

/** Compact the context, then resume with the pointer. */
const CompactDecision = Schema.Struct({
  kind: Schema.Literal("compact"),
  pointer: Schema.String,
  record: Schema.optional(decisionRecordSchema),
});

/** Warn the agent and the user; nothing is compacted. */
const NudgeDecision = Schema.Struct({
  kind: Schema.Literal("nudge"),
  message: Schema.String,
  notice: Schema.String,
  record: Schema.optional(decisionRecordSchema),
});

/** What the bridge should do with the run's context. */
export const settleDecisionSchema = Schema.Union([KeepDecision, CompactDecision, NudgeDecision]);

export type SettleDecision = typeof settleDecisionSchema.Type;

const SETTLE_DECISION = {
  keep: KeepDecision.make({ kind: "keep" }),
  compact: (pointer: string): SettleDecision => CompactDecision.make({ kind: "compact", pointer }),
  nudge: (message: string, notice: string): SettleDecision =>
    NudgeDecision.make({ kind: "nudge", message, notice }),
};

/** The approved truncation text: what closed, how large, and what to do. */
export const truncationNotice = (outcome: {
  readonly closed: number;
  readonly cap: number;
  readonly groupOrdinal: number;
}): string =>
  `Group ‹${outcome.groupOrdinal}› finished, but it has ${outcome.closed} items and the limit is ${outcome.cap}, so the context was kept. Clear the group edges with groups: [], or raise Max items judged.`;

/** The percentage the warning reports, from tokens and the window only. */
const percentOf = (usage: ContextUsageReading | undefined): Option.Option<number> => {
  if (usage === undefined || usage.tokens === null) return Option.none();
  if (!Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return Option.none();
  return Option.some(Math.round((usage.tokens / usage.contextWindow) * 100));
};

/** The active component's open refs, marker first, for the warning text. */
const openRefsOf = (view: TrackerView, listName: string): readonly string[] => {
  const active = view.activeComponent;
  const marker = view.marker;
  if (active === null) return [];
  // An item without a stored id cannot be named, so it is left out rather than
  // rendered as a placeholder the user could mistake for a real item.
  const refs = EffectArray.flatMap(active.remaining, (item) =>
    item.id === undefined ? [] : [formatItemRef(listName, item.id)],
  );
  if (marker === null) return refs;
  const markerRef = marker.ref;
  return refs.includes(markerRef)
    ? [markerRef, ...EffectArray.filter(refs, (ref) => ref !== markerRef)]
    : refs;
};

/**
 * The boundary decision. It consumes the completion record first, so every
 * terminal path clears it and one completion set yields at most one decision,
 * then requires a completed outcome before it classifies anything. It judges
 * the whole ready frontier and never fails: every failure path keeps the
 * context.
 *
 * Usage is read once per decision and passed in as a plain snapshot. Below the
 * floor, with no readable window, or with an inverted threshold pair, the
 * decision is "keep" whatever the rules or the classifier would say.
 *
 * The reliance rule table runs before the classifier. A row in `ACCEPTED_RULES`
 * decides on its own. Every other row reports its name and hands the frontier
 * to the classifier, so an unmeasured row can never compact alone.
 */
export class SettleDecider extends Context.Service<
  SettleDecider,
  {
    readonly decide: (input: {
      readonly registry: ClassifierRegistry;
      readonly outcome: SettleOutcome;
      readonly usage?: ContextUsageReading | undefined;
      readonly signal?: AbortSignal | undefined;
    }) => Effect.Effect<SettleDecision>;
  }
>()("@ftrdotdev/pi-tracker/compaction/settle/SettleDecider") {
  static readonly layer = (
    probe: FileProbe,
  ): Layer.Layer<
    SettleDecider,
    never,
    | CompletionObserver
    | SmartCompactionSettingsService
    | ClassifierGateway
    | FootprintRecorder
    | Nudger
  > =>
    Layer.effect(
      SettleDecider,
      Effect.gen(function* () {
        const pending = yield* CompletionObserver;
        const settings = yield* SmartCompactionSettingsService;
        const gateway = yield* ClassifierGateway;
        const recorder = yield* FootprintRecorder;
        const nudger = yield* Nudger;

        const decide = Effect.fn("SettleDecider.decide")(
          function* (input: {
            readonly registry: ClassifierRegistry;
            readonly outcome: SettleOutcome;
            readonly usage?: ContextUsageReading | undefined;
            readonly signal?: AbortSignal | undefined;
          }) {
            // Consume first: nothing below may run twice for one completion, and
            // every path from here clears both records. The footprint is
            // in-memory, so it goes with the completion that consumed it. It is
            // consumed exactly once and passed on as a plain value; a later read
            // would see nothing and silently fail open.
            const recorded = yield* pending.consume;
            const footprint = yield* recorder.consume;
            if (Option.isNone(recorded)) return SETTLE_DECISION.keep;
            // An aborted or errored run compacts nothing and produces no pointer.
            if (input.outcome !== "completed") return SETTLE_DECISION.keep;
            const values = yield* settings.load;
            // A disabled feature compacts nothing, whatever the rules say.
            if (!values.enabled) return SETTLE_DECISION.keep;
            // The floor veto. An absent reading, a null token count, an unknown
            // window and an inverted threshold pair all read as unknown, so
            // they keep the context instead of compacting on a guessed number.
            const band = input.usage === undefined ? "unknown" : bandOf(input.usage, values);
            const completion = recorded.value;

            // The boundary gate runs on every settle, after the floor veto and
            // on the single captured footprint value. A completion record is
            // list-scoped, so exactly one list is judged and the first-outcome
            // ordering has nothing to choose between.
            const view = buildView(completion.list);
            const outcome: BoundaryOutcome = firstBoundaryOutcome([
              {
                view,
                listName: completion.list.name,
                completedIds: completion.completedItemIds,
                footprint,
                band,
                probe,
                cap: values.maxCandidates,
              },
            ]);

            // The judged subject is the next chunk: the gate's ordered refs,
            // marker first, capped. The head is the marker, so the rule table
            // and the pointer read the same item they always did.
            const subjectOf = (refs: readonly string[], ordinal: number) =>
              selectSubject({
                completion,
                refs,
                markerRef: view.marker?.ref ?? "",
                ordinal,
                cap: values.maxCandidates,
              });
            const judgedSubject: Option.Option<Subject> =
              outcome.kind === "proven" || outcome.kind === "unproven"
                ? subjectOf(outcome.judged, outcome.groupOrdinal)
                : Option.none();
            // A record still needs the marker's own declarations on the keep
            // paths, where no next chunk was judged.
            const recordSubject = Option.isSome(judgedSubject)
              ? judgedSubject
              : view.marker === null
                ? Option.none<Subject>()
                : subjectOf([view.marker.ref], view.activeComponent?.ordinal ?? 1);
            const candidates = Option.match(recordSubject, {
              onNone: (): readonly CompactionCandidate[] => [],
              onSome: (subject) => subject.candidates,
            });
            const head = candidates[0];
            const facts =
              candidates.length === 0 ? [] : resolveCandidates(candidates, footprint, probe);
            const headFacts = facts[0];
            const batchTexts =
              head === undefined
                ? []
                : EffectArray.flatMap(head.completed, (item) =>
                    item.description === undefined ? [item.text] : [item.text, item.description],
                  );
            // The record names the raw row when the rule table ran, and the
            // gate's own outcome. A floor veto or a mid-component keep with no
            // declarations writes nothing. The candidate reference is a
            // classifier field, so only the unproven path carries it.
            const recordOf = (raw?: {
              rule: string;
              verdict: "keep" | "compact" | "abstain";
            }): Option.Option<DecisionRecord> =>
              buildDecisionRecord({
                ...(raw === undefined ? {} : { rule: raw.rule, verdict: raw.verdict }),
                ...(raw === undefined || head === undefined
                  ? {}
                  : { candidateRef: formatItemRef(head.listName, head.id) }),
                references: headFacts?.references ?? [],
                products: headFacts?.products ?? [],
                boundary: outcome.kind,
              });
            const withRecord =
              (record: Option.Option<DecisionRecord>) =>
              (decision: SettleDecision): SettleDecision =>
                Option.match(record, {
                  onNone: () => decision,
                  onSome: (value) => ({ ...decision, record: value }),
                });

            // The chunk is still open. At or above the warning threshold the
            // agent gets one message and the user one notice; nothing compacts,
            // and a repeat at the same marker and band is suppressed inside the
            // nudger.
            const midComponent = Effect.fnUntraced(function* (): Effect.fn.Return<SettleDecision> {
              if (band !== "at-or-above-nudge" || view.marker === null) {
                return withRecord(recordOf())(SETTLE_DECISION.keep);
              }
              const percent = percentOf(input.usage);
              if (Option.isNone(percent)) return withRecord(recordOf())(SETTLE_DECISION.keep);
              const nudge = yield* nudger.plan({
                markerRef: view.marker.ref,
                band: "at-or-above-nudge",
                groupOrdinal: view.activeComponent?.ordinal ?? 1,
                openRefs: openRefsOf(view, completion.list.name),
                percent: percent.value,
              });
              return withRecord(recordOf())(
                Option.match(nudge, {
                  onNone: () => SETTLE_DECISION.keep,
                  onSome: (warning) => SETTLE_DECISION.nudge(warning.message, warning.notice),
                }),
              );
            });

            // A proven seam compacts the closed chunk without asking the
            // classifier. The pointer names the next chunk's head.
            const provenBoundary = (): SettleDecision =>
              Option.match(judgedSubject, {
                onNone: () => withRecord(recordOf())(SETTLE_DECISION.keep),
                onSome: (subject) =>
                  withRecord(recordOf())(SETTLE_DECISION.compact(resumePointer(subject))),
              });

            const unprovenBoundary = Effect.fnUntraced(
              function* (): Effect.fn.Return<SettleDecision> {
                if (Option.isNone(judgedSubject) || head === undefined || headFacts === undefined) {
                  return withRecord(recordOf())(SETTLE_DECISION.keep);
                }
                const subject = judgedSubject.value;
                // The rule table reads the pointer candidate's declarations and
                // the batch's production facts. An accepted row decides the
                // whole frontier; every other row reports and asks the
                // classifier.
                const ruleInput = buildRuleInput(
                  headFacts,
                  productionFacts(batchTexts, footprint, head.text),
                );
                const raw = route(ruleInput);
                const routed = acceptedRoute(ruleInput);
                const record = recordOf(raw);
                if (routed.verdict === "keep") return withRecord(record)(SETTLE_DECISION.keep);
                if (routed.verdict === "compact") {
                  return withRecord(record)(SETTLE_DECISION.compact(resumePointer(subject)));
                }
                // An observe-only row is reported through the decision record,
                // not the console: Effect's default logger writes to stdout,
                // which pi's TUI redirects to stderr, and the differential
                // renderer never repaints those rows, so a log line would stick
                // in the editor area.
                const verdict = yield* gateway.verdict({
                  registry: input.registry,
                  enabled: values.enabled,
                  chosen: values.chosen,
                  needsContextProbabilityThreshold: values.needsContextProbabilityThreshold,
                  minAnswerConfidence: values.minAnswerConfidence,
                  digest: buildDigests(candidates, facts, subject),
                  questions: compactQuestions(candidates, subject),
                  signal: input.signal,
                });
                return verdict.kind === "compact"
                  ? withRecord(record)(SETTLE_DECISION.compact(resumePointer(subject)))
                  : withRecord(record)(SETTLE_DECISION.keep);
              },
            );

            // Every outcome kind has one branch; `Match.exhaustive` refuses a
            // missing one, so a new gate outcome cannot fall through silently.
            return yield* Match.value(outcome).pipe(
              Match.discriminators("kind")({
                "floor-veto": () => Effect.succeed(withRecord(recordOf())(SETTLE_DECISION.keep)),
                "mid-component": () => midComponent(),
                truncated: (truncated) =>
                  Effect.succeed(
                    withRecord(recordOf())({
                      kind: "keep",
                      notice: truncationNotice(truncated),
                    }),
                  ),
                proven: () => Effect.succeed(provenBoundary()),
                unproven: () => unprovenBoundary(),
              }),
              Match.exhaustive,
            );
          },
          Effect.catchCause(() =>
            Effect.logWarning("tracker: smart-compaction decision failed, keeping context").pipe(
              Effect.as(SETTLE_DECISION.keep),
            ),
          ),
        );

        return SettleDecider.of({ decide });
      }),
    );
}
