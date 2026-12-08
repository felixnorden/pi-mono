import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { Effect, Option } from "effect";
import {
  DECISION_CUSTOM_TYPE,
  buildDecisionRecord,
  decodeDecisionRecord,
  encodeDecisionRecord,
  type DecisionRecord,
} from "./decision-record.ts";
import type { ResolvedProduct, ResolvedReference } from "./observations.ts";

const reference = (
  value: ResolvedReference["reference"],
  state: ResolvedReference["state"],
): ResolvedReference => ({ reference: value, state });

const product = (path: string, state: ResolvedProduct["state"]): ResolvedProduct => ({
  product: { path },
  state,
});

const input = (overrides: {
  readonly references?: readonly ResolvedReference[];
  readonly products?: readonly ResolvedProduct[];
}): Parameters<typeof buildDecisionRecord>[0] => ({
  rule: "reference-is-readable",
  verdict: "compact",
  candidateRef: "Work:2",
  references: overrides.references ?? [],
  products: overrides.products ?? [],
});

it("the custom-entry type is the reliance-decision carrier", () => {
  assert.strictEqual(DECISION_CUSTOM_TYPE, "tracker/reliance-decision");
});

it("a decision records the fired row and the resolved states", () => {
  const record = Option.getOrThrow(
    buildDecisionRecord(
      input({
        references: [reference({ kind: "path", path: "src/a.ts", symbol: "route" }, "readable")],
        products: [product("docs/plan.md", "missing")],
      }),
    ),
  );
  assert.deepStrictEqual(record, {
    rule: "reference-is-readable",
    verdict: "compact",
    candidateRef: "Work:2",
    references: [{ kind: "path", path: "src/a.ts", symbol: "route", state: "readable" }],
    products: [{ path: "docs/plan.md", state: "missing" }],
  });
  assert.notInclude(jsonText(record), "transcript");
});

it("a decision with no declarations records no decision entry", () => {
  assert.isTrue(Option.isNone(buildDecisionRecord(input({}))));
});

it("a decision reference rides as a topic, not as an archived claim", () => {
  const record = Option.getOrThrow(
    buildDecisionRecord(
      input({
        references: [reference({ kind: "decision", topic: "storage shape" }, "unresolved")],
      }),
    ),
  );
  assert.deepStrictEqual(record.references, [
    { kind: "decision", topic: "storage shape", state: "unresolved" },
  ]);
  assert.notInclude(jsonText(record), "archived");
});

it("a record round-trips through the codec", () => {
  const record = Option.getOrThrow(
    buildDecisionRecord(
      input({ references: [reference({ kind: "path", path: "src/a.ts" }, "drifted")] }),
    ),
  );
  const decoded = Effect.runSync(decodeDecisionRecord(encodeDecisionRecord(record)));
  assert.deepStrictEqual(decoded as DecisionRecord, record);
});

it("a record caps references at eight and products at four", () => {
  const references = Array.from({ length: 10 }, (_value, index) =>
    reference({ kind: "path", path: `src/f${index}.ts` }, "readable"),
  );
  const products = Array.from({ length: 6 }, (_value, index) =>
    product(`src/p${index}.ts`, "exists"),
  );
  const record = Option.getOrThrow(buildDecisionRecord(input({ references, products })));
  assert.strictEqual(record.references.length, 8);
  assert.strictEqual(record.products.length, 4);
});

it("a malformed record fails to decode", () => {
  const exit = Effect.exit(decodeDecisionRecord({ rule: 42 })).pipe(Effect.runSync);
  assert.strictEqual(exit._tag, "Failure");
});

it("the decision record carries the boundary outcome with optional rule fields", () => {
  // A proven boundary whose head declared nothing: no rule fields, no
  // declarations, but the gate's own outcome and step.
  const boundaryOnly = Option.getOrThrow(buildDecisionRecord({ boundary: "proven" }));
  assert.deepStrictEqual(boundaryOnly, {
    references: [],
    products: [],
    boundary: "proven",
    step: "component-boundary",
  });

  // A classifier-path outcome carries both the row and the boundary.
  const withRule = Option.getOrThrow(
    buildDecisionRecord({
      rule: "no-visible-link",
      verdict: "abstain",
      candidateRef: "Work:2",
      references: [reference({ kind: "path", path: "src/a.ts" }, "readable")],
      products: [],
      boundary: "unproven",
    }),
  );
  assert.strictEqual(withRule.rule, "no-visible-link");
  assert.strictEqual(withRule.boundary, "unproven");
  assert.strictEqual(withRule.step, "component-boundary");

  // A floor veto with no declarations writes nothing.
  assert.isTrue(Option.isNone(buildDecisionRecord({ boundary: "floor-veto" })));
});

it("an old record without a boundary still decodes", () => {
  const decoded = Effect.runSync(
    decodeDecisionRecord({
      rule: "no-visible-link",
      verdict: "compact",
      candidateRef: "Work:2",
      references: [],
      products: [],
    }),
  );
  assert.strictEqual(decoded.boundary, undefined);
  assert.strictEqual(decoded.step, undefined);
});

it("a boundary record round-trips through the codec", () => {
  const record = Option.getOrThrow(buildDecisionRecord({ boundary: "truncated" }));
  const decoded = Effect.runSync(decodeDecisionRecord(encodeDecisionRecord(record)));
  assert.deepStrictEqual(decoded, record);
});
