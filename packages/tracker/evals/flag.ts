import { Schema } from "effect";

/**
 * A flag read from parsed JSON or a session record.
 *
 * Only the boolean `true` counts as on. A missing key, the string `"true"`, and
 * the number `1` all read as off, which is what the corpus and session writers
 * assume. `Schema.is` checks the type side, so no decode and no error channel.
 */
export const readFlag = Schema.is(Schema.Literal(true));
