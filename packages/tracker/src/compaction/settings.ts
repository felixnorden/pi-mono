import { Context, Effect, Layer, Option, Predicate, Schema, String as EffectString } from "effect";
import * as FileSystem from "effect/FileSystem";
import {
  DEFAULT_MIN_ANSWER_CONFIDENCE,
  DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
  type ClassifierIdentity,
} from "./classifier.ts";

/**
 * The tracker's reader of the shared TUI settings file. It owns the
 * interpretation of the nine keys that smart compaction uses, and it fails open
 * on every read, parse, or shape problem: the feature is active by default, the
 * classifier preference order applies when no identity is chosen, and the
 * default threshold applies when the value is missing or invalid.
 *
 * The two probability knobs also accept their pre-rename key as an alias; the
 * current key wins when both are present.
 *
 * Co-owned with `packages/tui/src/config.ts`; the key names and value shapes
 * are pinned by `test-fixtures/tui-config.contract.json`, read by both suites.
 */
export const SMART_COMPACTION_CONFIG_FILE = "tui.json";
export const SMART_COMPACTION_KEY = "smartCompaction";
export const ENABLED_KEY = "enabled";
export const CLASSIFIER_KEY = "classifier";
export const NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY = "needsContextProbabilityThreshold";
export const MIN_ANSWER_CONFIDENCE_KEY = "minAnswerConfidence";
export const MAX_CANDIDATES_KEY = "maxCandidates";
export const MIN_CONTEXT_TOKENS_KEY = "minContextTokens";
export const MIN_CONTEXT_FRACTION_KEY = "minContextFraction";
export const NUDGE_CONTEXT_TOKENS_KEY = "nudgeContextTokens";
export const NUDGE_CONTEXT_FRACTION_KEY = "nudgeContextFraction";
/** Pre-rename name of `NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY`. */
export const LEGACY_KEEP_CONTEXT_THRESHOLD_KEY = "keepContextThreshold";
/** Pre-rename name of `MIN_ANSWER_CONFIDENCE_KEY`. */
export const LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY = "keepContextMinConfidence";

/** Default number of ready items one classification judges. */
export const DEFAULT_MAX_CANDIDATES = 8;
/** Upper bound for the configured cap; a larger value falls back to the default. */
export const MAX_CANDIDATES_LIMIT = 20;

/** Default token cap for the floor: below it nothing compacts. */
export const DEFAULT_MIN_CONTEXT_TOKENS = 100_000;
/** Default window fraction for the floor. */
export const DEFAULT_MIN_CONTEXT_FRACTION = 0.2;
/** Default token cap for the warning band. */
export const DEFAULT_NUDGE_CONTEXT_TOKENS = 450_000;
/** Default window fraction for the warning band. */
export const DEFAULT_NUDGE_CONTEXT_FRACTION = 0.7;

const FileSchema = Schema.fromJsonString(Schema.Unknown);
const EnabledSchema = Schema.Boolean;
const ClassifierSchema = Schema.NullOr(Schema.String);
const UnitIntervalSchema = Schema.Finite;
const MaxCandidatesSchema = Schema.Int;
const ContextTokensSchema = Schema.Int;

export interface SmartCompactionSettings {
  readonly enabled: boolean;
  readonly chosen: Option.Option<ClassifierIdentity>;
  readonly needsContextProbabilityThreshold: number;
  readonly minAnswerConfidence: number;
  readonly maxCandidates: number;
  readonly minContextTokens: number;
  readonly minContextFraction: number;
  readonly nudgeContextTokens: number;
  readonly nudgeContextFraction: number;
}

export const defaultSmartCompactionSettings = (): SmartCompactionSettings => ({
  enabled: true,
  chosen: Option.none(),
  needsContextProbabilityThreshold: DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
  minAnswerConfidence: DEFAULT_MIN_ANSWER_CONFIDENCE,
  maxCandidates: DEFAULT_MAX_CANDIDATES,
  minContextTokens: DEFAULT_MIN_CONTEXT_TOKENS,
  minContextFraction: DEFAULT_MIN_CONTEXT_FRACTION,
  nudgeContextTokens: DEFAULT_NUDGE_CONTEXT_TOKENS,
  nudgeContextFraction: DEFAULT_NUDGE_CONTEXT_FRACTION,
});

/**
 * Split a `"provider/modelId"` value at the first slash, so a model id that
 * itself contains slashes — the Cloudflare id `@cf/cloudflare/clef-flash` —
 * stays whole. A value without both parts is not an identity.
 */
export const parseClassifierIdentity = (value: string): Option.Option<ClassifierIdentity> => {
  const slash = Option.getOrElse(EffectString.indexOf(value, "/"), () => -1);
  if (slash <= 0 || slash === value.length - 1) return Option.none();
  return Option.some({
    provider: EffectString.slice(value, 0, slash),
    modelId: EffectString.slice(value, slash + 1),
  });
};

/** The `smartCompaction` object, when the parsed file has one of that shape. */
const smartSection = (parsed: unknown): Record<string, unknown> | undefined => {
  if (!Predicate.isObject(parsed)) return undefined;
  if (!Predicate.hasProperty(SMART_COMPACTION_KEY)(parsed)) return undefined;
  const section = parsed[SMART_COMPACTION_KEY];
  return Predicate.isObject(section) ? section : undefined;
};

/**
 * Read one of the two probability knobs. The current key wins; a config that
 * still carries only the legacy alias resolves the same way. The value must
 * stay strictly inside (0, 1), and anything else falls back to the default
 * alone, so a bad value cannot disable the whole feature.
 */
const readUnitInterval = (
  section: Record<string, unknown> | undefined,
  key: string,
  fallback: number,
  legacyKey?: string,
): number => {
  const legacy = legacyKey === undefined || section === undefined ? undefined : section[legacyKey];
  const raw = section === undefined ? undefined : (section[key] ?? legacy);
  return Option.getOrElse(
    Option.filter(
      Schema.decodeUnknownOption(UnitIntervalSchema)(raw),
      (value) => value > 0 && value < 1,
    ),
    () => fallback,
  );
};

/**
 * Read one token threshold. The value must be a positive integer; anything else
 * falls back to the default alone.
 */
const readContextTokens = (
  section: Record<string, unknown> | undefined,
  key: string,
  fallback: number,
): number =>
  Option.getOrElse(
    Option.filter(
      Schema.decodeUnknownOption(ContextTokensSchema)(
        section === undefined ? undefined : section[key],
      ),
      (value) => value >= 1,
    ),
    () => fallback,
  );

export class SmartCompactionSettingsService extends Context.Service<
  SmartCompactionSettingsService,
  {
    readonly path: string;
    /** Never fails: every read, parse, or shape problem yields the defaults. */
    readonly load: Effect.Effect<SmartCompactionSettings>;
  }
>()("@ftrdotdev/pi-tracker/compaction/settings/SmartCompactionSettingsService") {
  static layer(
    path: string,
  ): Layer.Layer<SmartCompactionSettingsService, never, FileSystem.FileSystem> {
    return Layer.effect(
      SmartCompactionSettingsService,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const load = Effect.gen(function* () {
          const raw = yield* fs.readFileString(path);
          // `Schema.Unknown` accepts any JSON value; the guards below narrow it.
          const parsed = yield* Schema.decodeEffect(FileSchema)(raw);
          const section = smartSection(parsed);
          // Each key decodes independently, so an unrecognized value falls back
          // alone instead of discarding the rest of the section.
          const enabled = Option.getOrElse(
            Schema.decodeUnknownOption(EnabledSchema)(
              section === undefined ? undefined : section[ENABLED_KEY],
            ),
            () => true,
          );
          const chosen = Option.flatMap(
            Schema.decodeUnknownOption(ClassifierSchema)(
              section === undefined ? undefined : section[CLASSIFIER_KEY],
            ),
            (value) => (value === null ? Option.none() : parseClassifierIdentity(value)),
          );
          // Each probability knob resolves independently: the current key, then
          // the legacy alias, then the default.
          const needsContextProbabilityThreshold = readUnitInterval(
            section,
            NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY,
            DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
            LEGACY_KEEP_CONTEXT_THRESHOLD_KEY,
          );
          const minAnswerConfidence = readUnitInterval(
            section,
            MIN_ANSWER_CONFIDENCE_KEY,
            DEFAULT_MIN_ANSWER_CONFIDENCE,
            LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY,
          );
          // The cap must be an integer in [1, MAX_CANDIDATES_LIMIT]; anything
          // else falls back alone.
          const maxCandidates = Option.getOrElse(
            Option.filter(
              Schema.decodeUnknownOption(MaxCandidatesSchema)(
                section === undefined ? undefined : section[MAX_CANDIDATES_KEY],
              ),
              (value) => value >= 1 && value <= MAX_CANDIDATES_LIMIT,
            ),
            () => DEFAULT_MAX_CANDIDATES,
          );
          // The four threshold keys fall back one at a time: a token cap must
          // be a positive integer, a fraction must sit strictly inside (0, 1).
          const minContextTokens = readContextTokens(
            section,
            MIN_CONTEXT_TOKENS_KEY,
            DEFAULT_MIN_CONTEXT_TOKENS,
          );
          const minContextFraction = readUnitInterval(
            section,
            MIN_CONTEXT_FRACTION_KEY,
            DEFAULT_MIN_CONTEXT_FRACTION,
          );
          const nudgeContextTokens = readContextTokens(
            section,
            NUDGE_CONTEXT_TOKENS_KEY,
            DEFAULT_NUDGE_CONTEXT_TOKENS,
          );
          const nudgeContextFraction = readUnitInterval(
            section,
            NUDGE_CONTEXT_FRACTION_KEY,
            DEFAULT_NUDGE_CONTEXT_FRACTION,
          );
          return {
            enabled,
            chosen,
            needsContextProbabilityThreshold,
            minAnswerConfidence,
            maxCandidates,
            minContextTokens,
            minContextFraction,
            nudgeContextTokens,
            nudgeContextFraction,
          } satisfies SmartCompactionSettings;
        }).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("tracker: smart-compaction settings unreadable, using defaults").pipe(
              Effect.as(defaultSmartCompactionSettings()),
            ),
          ),
        );
        return SmartCompactionSettingsService.of({ path, load });
      }),
    );
  }

  static readonly layerTest = (
    path: string,
    fileSystem: Partial<FileSystem.FileSystem>,
  ): Layer.Layer<SmartCompactionSettingsService> =>
    SmartCompactionSettingsService.layer(path).pipe(
      Layer.provide(FileSystem.layerNoop(fileSystem)),
    );
}
