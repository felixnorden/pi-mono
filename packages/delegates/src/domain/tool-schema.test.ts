import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Record as EffectRecord, Result, Schema } from "effect";
import { throws } from "../../test-support/assertions.ts";
import { decode, declared } from "./tool-schema.ts";

/** A struct whose encoded side differs from its type: the seam must decode, not pass through. */
const Counted = Schema.Struct({
  count: Schema.FiniteFromString,
  label: Schema.String.check(Schema.isMaxLength(12)),
});

const countedArbitrary = Arbitrary.schema(
  Schema.Struct({
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    label: Schema.String.check(Schema.isMaxLength(12)),
  }),
);

it.prop(
  "decode reads back the type that encode wrote as its encoded side",
  { value: countedArbitrary },
  ({ value }) => {
    const encoded = Result.getOrThrow(Schema.encodeResult(Counted)(value));
    assert.strictEqual(typeof encoded.count, "string");
    assert.deepStrictEqual(decode(Counted, encoded), value);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("the declared document is the object schema the model sees", () => {
  const document = declared(Counted).json as {
    readonly type?: string;
    readonly properties?: Record<string, unknown>;
  };

  assert.strictEqual(document.type, "object");
  assert.deepStrictEqual(EffectRecord.keys(document.properties ?? {}).sort(), ["count", "label"]);
});

it("decode refuses arguments the schema does not accept", () => {
  throws(
    () => decode(Counted, { count: "not-a-number", label: "x" }),
    (error: unknown) => error instanceof Error,
  );
});
