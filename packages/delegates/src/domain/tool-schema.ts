import { Result, Schema } from "effect";

/** One Effect Schema with the JSON Schema durable validates and the model sees. */
export interface DeclaredSchema<T> {
  readonly schema: Schema.ConstraintDecoder<T>;
  readonly json: object;
}

/**
 * The tool declaration seam: Effect Schema is the one source. `json` goes to a
 * durable `ToolRegistration`; `decode` reads the validated arguments back.
 */
export const declared = <T>(schema: Schema.ConstraintDecoder<T>): DeclaredSchema<T> => ({
  schema,
  json: Schema.toJsonSchemaDocument(schema).schema,
});

/** The arguments durable validated, decoded to their TypeScript shape. */
export const decode = <T>(schema: Schema.ConstraintDecoder<T>, args: unknown): T =>
  Result.getOrThrow(Schema.decodeUnknownResult(schema)(args));
