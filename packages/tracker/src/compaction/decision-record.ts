import { Array as EffectArray, Effect, Option, Result, Schema } from "effect";
import { REFERENCE_CAP, PRODUCT_CAP } from "./digest.ts";
import type { BoundaryKind } from "./boundary.ts";
import type { ResolvedProduct, ResolvedReference } from "./observations.ts";
import type { RuleVerdict } from "./rules.ts";

/**
 * The live decision record.
 *
 * One compact custom session entry per settle decision. It is appended when the
 * head declared a reference or a product, or when the boundary gate reached a
 * proven, unproven or truncated outcome. It carries the raw rule row and
 * verdict only on the classifier path, the gate's `boundary` outcome and
 * `step`, the candidate reference, and the resolved states, all bounded by the
 * digest's caps. Nothing else from the decision enters: no transcript text, no
 * batch prose, no item body beyond the reference.
 *
 * The eval harvest reads this entry back into its case, so a declared row's
 * real coverage can be measured without a second classifier call.
 */

/** The custom-entry type the bridge appends for one settle decision. */
export const DECISION_CUSTOM_TYPE = "tracker/reliance-decision";

/** Every declared reference state the record may carry. */
const referenceState = Schema.Literals(["readable", "lost", "drifted", "unresolved"]);

/** Every declared product state the record may carry. */
const productState = Schema.Literals(["exists", "missing"]);

/** One resolved reference, flattened to the fields its kind owns. */
const recordReference = Schema.Struct({
  kind: Schema.Literals(["path", "decision"]),
  path: Schema.optional(Schema.String),
  symbol: Schema.optional(Schema.String),
  span: Schema.optional(Schema.String),
  topic: Schema.optional(Schema.String),
  state: referenceState,
});

/** One resolved product. */
const recordProduct = Schema.Struct({
  path: Schema.String,
  state: productState,
});

/** The stored shape of one decision record. */
export const decisionRecordSchema = Schema.Struct({
  // A boundary-only record carries no candidate row: the rule fields are
  // present only when the rule table ran on a declared head.
  rule: Schema.optional(Schema.String),
  verdict: Schema.optional(Schema.Literals(["keep", "compact", "abstain"])),
  candidateRef: Schema.optional(Schema.String),
  references: Schema.Array(recordReference).pipe(
    Schema.withDecodingDefaultType(Effect.succeed([])),
  ),
  products: Schema.Array(recordProduct).pipe(Schema.withDecodingDefaultType(Effect.succeed([]))),
  // The boundary gate's outcome. Absent on a pre-gate record, so an old entry
  // still decodes.
  boundary: Schema.optional(
    Schema.Literals(["floor-veto", "mid-component", "proven", "unproven", "truncated"]),
  ),
  step: Schema.optional(Schema.Literal("component-boundary")),
});

export type DecisionRecord = typeof decisionRecordSchema.Type;

const referenceOf = (entry: ResolvedReference): DecisionRecord["references"][number] =>
  entry.reference.kind === "decision"
    ? { kind: "decision", topic: entry.reference.topic, state: entry.state }
    : {
        kind: "path",
        path: entry.reference.path,
        ...(entry.reference.symbol === undefined ? {} : { symbol: entry.reference.symbol }),
        ...(entry.reference.span === undefined ? {} : { span: entry.reference.span }),
        state: entry.state,
      };

/**
 * Build the record for one decision, or `None` when there is nothing to report.
 * A record is written when the head declared a reference or a product, or when
 * the boundary gate reached a proven, unproven or truncated outcome. A floor
 * veto or a mid-component keep with no declarations writes nothing. The caps
 * match the digest, so the entry stays compact.
 */
export const buildDecisionRecord = (input: {
  readonly rule?: string | undefined;
  readonly verdict?: RuleVerdict | undefined;
  readonly candidateRef?: string | undefined;
  readonly references?: readonly ResolvedReference[] | undefined;
  readonly products?: readonly ResolvedProduct[] | undefined;
  readonly boundary?: BoundaryKind | undefined;
}): Option.Option<DecisionRecord> => {
  const references = input.references ?? [];
  const products = input.products ?? [];
  const reported =
    input.boundary === "proven" || input.boundary === "unproven" || input.boundary === "truncated";
  if (references.length === 0 && products.length === 0 && !reported) return Option.none();
  return Option.some({
    ...(input.rule === undefined ? {} : { rule: input.rule }),
    ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
    ...(input.candidateRef === undefined ? {} : { candidateRef: input.candidateRef }),
    references: EffectArray.map(references.slice(0, REFERENCE_CAP), referenceOf),
    products: EffectArray.map(products.slice(0, PRODUCT_CAP), (entry) => ({
      path: entry.product.path,
      state: entry.state,
    })),
    ...(input.boundary === undefined
      ? {}
      : { boundary: input.boundary, step: "component-boundary" as const }),
  });
};

/** Encode a record into its plain JSON shape, throwing on a malformed value. */
export const encodeDecisionRecord = (record: DecisionRecord): unknown =>
  Result.getOrThrow(Schema.encodeResult(decisionRecordSchema)(record));

/**
 * Decode an untrusted session entry into a record. Unknown extra keys are
 * ignored, so a newer writer does not break an older reader.
 */
export const decodeDecisionRecord = (
  snapshot: unknown,
): Effect.Effect<DecisionRecord, Schema.SchemaError> =>
  Schema.decodeUnknownEffect(decisionRecordSchema, { onExcessProperty: "ignore" })(snapshot);
