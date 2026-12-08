/* oxlint-disable effecttsgo/node-builtin-import -- imports no Effect module, so the Effect-native form is unavailable */
import { join } from "node:path";

/**
 * The one corpus version token.
 *
 * Every stored record, every `data/<version>` directory default and every pass
 * name derives from this value, so a re-baseline moves one constant. The
 * promotion guard checks the corpus *format*, not the version, so it can never
 * refuse the corpus this build ships with.
 */
export const CORPUS_VERSION = "v3";

/** The two label passes this corpus reserves. Unlabeled until the sitting runs. */
export const CORPUS_PASSES = [`${CORPUS_VERSION}-a`, `${CORPUS_VERSION}-b`] as const;

export type CorpusPass = (typeof CORPUS_PASSES)[number];

/** The corpus directory under `evals/`, for a caller that knows its own root. */
export const corpusDirOf = (here: string): string => join(here, "data", CORPUS_VERSION);
