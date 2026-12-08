import { Result, Schema } from "effect";

/**
 * JSON text as the tests write and read it: fixtures, assertion messages and the
 * files a service is pinned against. The codecs are schema calls, so no test file
 * needs the platform `JSON` object, and a malformed value fails with the schema's
 * own error instead of a bare `SyntaxError`.
 */
const JsonText = Schema.fromJsonString(Schema.Unknown);
const JsonTextPretty = Schema.fromJsonString(Schema.Unknown, { space: 2 });

/** The text `JSON.stringify(value)` writes. */
export const jsonText = (value: unknown): string =>
  Result.getOrThrow(Schema.encodeResult(JsonText)(value));

/** The text `JSON.stringify(value, null, 2)` writes. */
export const jsonTextPretty = (value: unknown): string =>
  Result.getOrThrow(Schema.encodeResult(JsonTextPretty)(value));

/** The value `JSON.parse(text)` reads. */
export const jsonValue = (text: string): unknown =>
  Result.getOrThrow(Schema.decodeResult(JsonText)(text));
