/* oxlint-disable-next-line effecttsgo/node-builtin-import -- `getConfigPath` is a pure resolver with no Effect runtime */
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Context, Effect, Layer, Result, Schema } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import { FACTS } from "./chrome/facts.ts";
export type { IconMode } from "./icons.ts";

export type SettingsLanguage = "en";

const CONFIG_FILE_NAME = "tui.json";

const IconModeSchema = Schema.Literals(["auto", "nerd", "ascii"] as const);
const SettingsLanguageSchema = Schema.Literals(["en"] as const);

export const TuiConfig = Schema.Struct({
  enabled: Schema.Boolean,
  settingsLanguage: SettingsLanguageSchema,
  vim: Schema.Boolean,
  icons: Schema.Struct({ mode: IconModeSchema }),
  footerSegments: Schema.Struct({
    cwd: Schema.Boolean,
    gitBranch: Schema.Boolean,
    gitStatus: Schema.Boolean,
    gitCommit: Schema.Boolean,
    runtime: Schema.Boolean,
    context: Schema.Boolean,
    tokens: Schema.Boolean,
    cost: Schema.Boolean,
    extensionStatuses: Schema.Boolean,
  }),
  telemetry: Schema.Struct({
    enabled: Schema.Boolean,
    tps: Schema.Boolean,
    ttft: Schema.Boolean,
    duration: Schema.Boolean,
    tokens: Schema.Boolean,
    stalls: Schema.Boolean,
    cost: Schema.Boolean,
  }),
  smartCompaction: Schema.Struct({
    enabled: Schema.Boolean,
    classifier: Schema.NullOr(Schema.String),
    needsContextProbabilityThreshold: Schema.Finite,
    minAnswerConfidence: Schema.Finite,
    maxCandidates: Schema.Int,
    minContextTokens: Schema.Int,
    minContextFraction: Schema.Finite,
    nudgeContextTokens: Schema.Int,
    nudgeContextFraction: Schema.Finite,
  }),
});

export type TuiConfig = typeof TuiConfig.Type;

export type TelemetryConfig = TuiConfig["telemetry"];

export const DEFAULT_CONFIG: TuiConfig = {
  enabled: true,
  settingsLanguage: "en",
  vim: false,
  icons: { mode: "auto" },
  footerSegments: {
    cwd: FACTS.cwd.defaultEnabled,
    gitBranch: FACTS.gitBranch.defaultEnabled,
    gitStatus: FACTS.gitStatus.defaultEnabled,
    gitCommit: FACTS.gitCommit.defaultEnabled,
    runtime: FACTS.runtime.defaultEnabled,
    context: FACTS.contextOccupancy.defaultEnabled,
    tokens: FACTS.tokenCounts.defaultEnabled,
    cost: FACTS.cost.defaultEnabled,
    extensionStatuses: FACTS.extensionStatuses.defaultEnabled,
  } satisfies TuiConfig["footerSegments"],
  telemetry: {
    enabled: true, // the surface switch, not a fact
    tps: FACTS.turnTps.defaultEnabled,
    ttft: FACTS.turnTtft.defaultEnabled,
    duration: FACTS.turnDuration.defaultEnabled,
    tokens: FACTS.turnTokens.defaultEnabled,
    stalls: FACTS.turnStalls.defaultEnabled,
    cost: FACTS.turnCostRate.defaultEnabled,
  } satisfies TuiConfig["telemetry"],
  smartCompaction: {
    enabled: true,
    classifier: null,
    needsContextProbabilityThreshold: 0.5,
    minAnswerConfidence: 0.5,
    maxCandidates: 8,
    minContextTokens: 100_000,
    minContextFraction: 0.2,
    nudgeContextTokens: 450_000,
    nudgeContextFraction: 0.7,
  },
};

/**
 * Step and bounds for the settings dialog's two probability editors. The value
 * must stay strictly inside (0, 1); the dialog clamps to this open interval so
 * a user cannot write a value the tracker would reject.
 */
export const SMART_COMPACTION_PROBABILITY_STEP = 0.05;
export const SMART_COMPACTION_PROBABILITY_MIN = 0.05;
export const SMART_COMPACTION_PROBABILITY_MAX = 0.95;

/** True when `value` is a usable probability knob: strictly inside (0, 1). */
export const isSmartCompactionProbability = (value: number): boolean => value > 0 && value < 1;

/** Nudge a probability knob by `delta`, rounded to two decimals and kept inside the bounds. */
export const adjustSmartCompactionProbability = (value: number, delta: number): number => {
  const next = Math.round((value + delta) * 100) / 100;
  return Math.min(
    SMART_COMPACTION_PROBABILITY_MAX,
    Math.max(SMART_COMPACTION_PROBABILITY_MIN, next),
  );
};

/**
 * Step and bounds for the settings dialog's max-candidates editor. The tracker
 * accepts an integer in [1, 20]; the dialog clamps to this interval.
 */
export const MAX_CANDIDATES_STEP = 1;
export const MAX_CANDIDATES_MIN = 1;
export const MAX_CANDIDATES_MAX = 20;
export const DEFAULT_MAX_CANDIDATES = 8;

/** True when `value` is a usable cap: an integer in [1, 20]. */
export const isMaxCandidates = (value: number): boolean =>
  Number.isInteger(value) && value >= MAX_CANDIDATES_MIN && value <= MAX_CANDIDATES_MAX;

/** Nudge a cap by `delta`, clamped to the bounds. */
export const adjustMaxCandidates = (value: number, delta: number): number =>
  Math.min(MAX_CANDIDATES_MAX, Math.max(MAX_CANDIDATES_MIN, Math.round(value + delta)));

/**
 * Step and bounds for the settings dialog's token editors. A token threshold is
 * a positive whole number; the dialog clamps to this interval so a user cannot
 * write a value the tracker would reject.
 */
export const CONTEXT_TOKENS_STEP = 10_000;
export const MIN_CONTEXT_TOKENS_MIN = 10_000;
export const MIN_CONTEXT_TOKENS_MAX = 1_000_000;
export const NUDGE_CONTEXT_TOKENS_MIN = 10_000;
export const NUDGE_CONTEXT_TOKENS_MAX = 2_000_000;

/** True when `value` is a usable token threshold: a positive whole number. */
export const isContextTokens = (value: number): boolean => Number.isInteger(value) && value > 0;

/** Nudge a token threshold by `delta`, clamped to `[min, max]`. */
export const adjustContextTokens = (
  value: number,
  delta: number,
  min: number,
  max: number,
): number => Math.min(max, Math.max(min, Math.round(value + delta)));

export function getConfigPath(): string {
  return join(getAgentDir(), CONFIG_FILE_NAME);
}

// On-disk format is a partial config: every field may be absent, but any
// present field must have the correct type. Extra keys are ignored so the
// file stays forward-compatible.
const OptionalBoolean = Schema.optional(Schema.Boolean);
const OptionalIconMode = Schema.optional(IconModeSchema);
const OptionalSettingsLanguage = Schema.optional(SettingsLanguageSchema);

const FileSchema = Schema.fromJsonString(
  Schema.Struct({
    enabled: OptionalBoolean,
    settingsLanguage: OptionalSettingsLanguage,
    vim: OptionalBoolean,
    icons: Schema.optional(Schema.Struct({ mode: OptionalIconMode })),
    footerSegments: Schema.optional(
      Schema.Struct({
        cwd: OptionalBoolean,
        gitBranch: OptionalBoolean,
        gitStatus: OptionalBoolean,
        gitCommit: OptionalBoolean,
        runtime: OptionalBoolean,
        context: OptionalBoolean,
        tokens: OptionalBoolean,
        cost: OptionalBoolean,
        extensionStatuses: OptionalBoolean,
      }),
    ),
    telemetry: Schema.optional(
      Schema.Struct({
        enabled: OptionalBoolean,
        tps: OptionalBoolean,
        ttft: OptionalBoolean,
        duration: OptionalBoolean,
        tokens: OptionalBoolean,
        stalls: OptionalBoolean,
        cost: OptionalBoolean,
      }),
    ),
    smartCompaction: Schema.optional(
      Schema.Struct({
        enabled: OptionalBoolean,
        classifier: Schema.NullOr(Schema.String).pipe(Schema.optional),
        needsContextProbabilityThreshold: Schema.optional(Schema.Finite),
        minAnswerConfidence: Schema.optional(Schema.Finite),
        // Pre-rename names. They stay declared and read as aliases, so an
        // existing tui.json keeps working.
        keepContextThreshold: Schema.optional(Schema.Finite),
        keepContextMinConfidence: Schema.optional(Schema.Finite),
        maxCandidates: Schema.optional(Schema.Int),
        minContextTokens: Schema.optional(Schema.Int),
        minContextFraction: Schema.optional(Schema.Finite),
        nudgeContextTokens: Schema.optional(Schema.Int),
        nudgeContextFraction: Schema.optional(Schema.Finite),
      }),
    ),
  }),
  { space: 2 },
);

type TuiConfigFile = typeof FileSchema.Type;

export const encodeConfig = (config: TuiConfigFile): string =>
  Result.getOrThrow(Schema.encodeResult(FileSchema)(config));
export const decodeConfig = (text: string): TuiConfigFile =>
  Result.getOrThrow(Schema.decodeResult(FileSchema)(text));

export const decodeConfigEffect = Schema.decodeEffect(FileSchema);

/**
 * Resolve one probability knob: the current key, then its legacy alias, then the
 * default. The current key wins when present; a value outside (0, 1) is ignored.
 */
const probabilityValue = (
  current: number | undefined,
  legacy: number | undefined,
  fallback: number,
): number => {
  const raw = current ?? legacy;
  return raw !== undefined && isSmartCompactionProbability(raw) ? raw : fallback;
};

/**
 * Resolve a token threshold: the value when it is a positive whole number, else
 * the default. The dialog clamps its own edits; a hand-edited file may exceed
 * the dialog's bounds and is still honoured.
 */
const tokenValue = (value: number | undefined, fallback: number): number =>
  value !== undefined && isContextTokens(value) ? value : fallback;

export function applyDefaults(partial: TuiConfigFile): TuiConfig {
  return {
    enabled: partial.enabled ?? DEFAULT_CONFIG.enabled,
    settingsLanguage: partial.settingsLanguage ?? DEFAULT_CONFIG.settingsLanguage,
    vim: partial.vim ?? DEFAULT_CONFIG.vim,
    icons: {
      mode: partial.icons?.mode ?? DEFAULT_CONFIG.icons.mode,
    },
    footerSegments: {
      cwd: partial.footerSegments?.cwd ?? DEFAULT_CONFIG.footerSegments.cwd,
      gitBranch: partial.footerSegments?.gitBranch ?? DEFAULT_CONFIG.footerSegments.gitBranch,
      gitStatus: partial.footerSegments?.gitStatus ?? DEFAULT_CONFIG.footerSegments.gitStatus,
      gitCommit: partial.footerSegments?.gitCommit ?? DEFAULT_CONFIG.footerSegments.gitCommit,
      runtime: partial.footerSegments?.runtime ?? DEFAULT_CONFIG.footerSegments.runtime,
      context: partial.footerSegments?.context ?? DEFAULT_CONFIG.footerSegments.context,
      tokens: partial.footerSegments?.tokens ?? DEFAULT_CONFIG.footerSegments.tokens,
      cost: partial.footerSegments?.cost ?? DEFAULT_CONFIG.footerSegments.cost,
      extensionStatuses:
        partial.footerSegments?.extensionStatuses ??
        DEFAULT_CONFIG.footerSegments.extensionStatuses,
    },
    telemetry: {
      enabled: partial.telemetry?.enabled ?? DEFAULT_CONFIG.telemetry.enabled,
      tps: partial.telemetry?.tps ?? DEFAULT_CONFIG.telemetry.tps,
      ttft: partial.telemetry?.ttft ?? DEFAULT_CONFIG.telemetry.ttft,
      duration: partial.telemetry?.duration ?? DEFAULT_CONFIG.telemetry.duration,
      tokens: partial.telemetry?.tokens ?? DEFAULT_CONFIG.telemetry.tokens,
      stalls: partial.telemetry?.stalls ?? DEFAULT_CONFIG.telemetry.stalls,
      cost: partial.telemetry?.cost ?? DEFAULT_CONFIG.telemetry.cost,
    },
    smartCompaction: {
      enabled: partial.smartCompaction?.enabled ?? DEFAULT_CONFIG.smartCompaction.enabled,
      classifier: partial.smartCompaction?.classifier ?? DEFAULT_CONFIG.smartCompaction.classifier,
      needsContextProbabilityThreshold: probabilityValue(
        partial.smartCompaction?.needsContextProbabilityThreshold,
        partial.smartCompaction?.keepContextThreshold,
        DEFAULT_CONFIG.smartCompaction.needsContextProbabilityThreshold,
      ),
      minAnswerConfidence: probabilityValue(
        partial.smartCompaction?.minAnswerConfidence,
        partial.smartCompaction?.keepContextMinConfidence,
        DEFAULT_CONFIG.smartCompaction.minAnswerConfidence,
      ),
      maxCandidates:
        partial.smartCompaction?.maxCandidates !== undefined &&
        isMaxCandidates(partial.smartCompaction.maxCandidates)
          ? partial.smartCompaction.maxCandidates
          : DEFAULT_CONFIG.smartCompaction.maxCandidates,
      minContextTokens: tokenValue(
        partial.smartCompaction?.minContextTokens,
        DEFAULT_CONFIG.smartCompaction.minContextTokens,
      ),
      minContextFraction: probabilityValue(
        partial.smartCompaction?.minContextFraction,
        undefined,
        DEFAULT_CONFIG.smartCompaction.minContextFraction,
      ),
      nudgeContextTokens: tokenValue(
        partial.smartCompaction?.nudgeContextTokens,
        DEFAULT_CONFIG.smartCompaction.nudgeContextTokens,
      ),
      nudgeContextFraction: probabilityValue(
        partial.smartCompaction?.nudgeContextFraction,
        undefined,
        DEFAULT_CONFIG.smartCompaction.nudgeContextFraction,
      ),
    },
  };
}

export class ConfigReadError extends Schema.TaggedError<
  ConfigReadError,
  { readonly brand: unique symbol }
>()("ConfigReadError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class ConfigParseError extends Schema.TaggedError<
  ConfigParseError,
  { readonly brand: unique symbol }
>()("ConfigParseError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class ConfigWriteError extends Schema.TaggedError<
  ConfigWriteError,
  { readonly brand: unique symbol }
>()("ConfigWriteError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export type ConfigError = ConfigReadError | ConfigParseError | ConfigWriteError;

export class TuiConfigService extends Context.Service<
  TuiConfigService,
  {
    readonly path: string;
    readonly load: Effect.Effect<TuiConfig, ConfigError, never>;
    readonly loadOrDefault: Effect.Effect<TuiConfig, never, never>;
    readonly save: (config: TuiConfig) => Effect.Effect<void, ConfigWriteError>;
  }
>()("@ftrdotdev/pi-tui/config/TuiConfigService") {
  static layer(
    path: string = getConfigPath(),
  ): Layer.Layer<TuiConfigService, never, FileSystem.FileSystem> {
    return Layer.effect(
      TuiConfigService,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const load = Effect.gen(function* () {
          const exists = yield* fs
            .exists(path)
            .pipe(
              Effect.catch((err: PlatformError.PlatformError) =>
                ConfigReadError.make({ path, message: err.message }),
              ),
            );

          if (!exists) {
            yield* fs.makeDirectory(dirname(path), { recursive: true }).pipe(
              Effect.andThen(() => fs.writeFileString(path, encodeConfig(DEFAULT_CONFIG) + "\n")),
              Effect.catch((err: PlatformError.PlatformError) =>
                ConfigWriteError.make({ path, message: err.message }),
              ),
            );
            return applyDefaults({});
          }

          const config = yield* fs.readFileString(path).pipe(
            Effect.flatMap(decodeConfigEffect),
            Effect.catchTags({
              SchemaError: (err) => ConfigParseError.make({ path, message: err.message }),
              PlatformError: (err) => ConfigReadError.make({ path, message: err.message }),
            }),
          );

          return applyDefaults(config);
        });

        const loadOrDefault = load.pipe(
          Effect.catch((err: ConfigError) =>
            Effect.gen(function* () {
              yield* Effect.logWarning(`TUI config load failed: ${err.message}`);
              return applyDefaults({});
            }),
          ),
        );

        const save = Effect.fn("save")(function* (config: TuiConfig) {
          yield* fs
            .makeDirectory(dirname(path), { recursive: true })
            .pipe(
              Effect.catch((err: PlatformError.PlatformError) =>
                ConfigWriteError.make({ path, message: err.message }),
              ),
            );
          yield* fs
            .writeFileString(path, encodeConfig(config) + "\n")
            .pipe(
              Effect.catch((err: PlatformError.PlatformError) =>
                ConfigWriteError.make({ path, message: err.message }),
              ),
            );
        });

        return TuiConfigService.of({ path, load, loadOrDefault, save });
      }),
    );
  }

  static readonly layerTest = (
    path: string,
    fileSystem: Partial<FileSystem.FileSystem>,
  ): Layer.Layer<TuiConfigService> =>
    TuiConfigService.layer(path).pipe(Layer.provide(FileSystem.layerNoop(fileSystem)));
}
