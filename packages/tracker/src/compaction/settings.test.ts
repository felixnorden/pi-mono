// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { Effect, Option, PlatformError, Result, Schema, Record as Rec } from "effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { fileURLToPath } from "node:url";
import {
  CLASSIFIER_KEY,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_MIN_CONTEXT_FRACTION,
  DEFAULT_MIN_CONTEXT_TOKENS,
  DEFAULT_NUDGE_CONTEXT_TOKENS,
  ENABLED_KEY,
  MIN_ANSWER_CONFIDENCE_KEY,
  MIN_CONTEXT_FRACTION_KEY,
  MIN_CONTEXT_TOKENS_KEY,
  NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY,
  LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY,
  LEGACY_KEEP_CONTEXT_THRESHOLD_KEY,
  MAX_CANDIDATES_KEY,
  NUDGE_CONTEXT_FRACTION_KEY,
  NUDGE_CONTEXT_TOKENS_KEY,
  SMART_COMPACTION_KEY,
  SmartCompactionSettingsService,
  SmartCompactionSettingsServiceTestLayer,
  parseClassifierIdentity,
  type SmartCompactionSettings,
} from "./settings.ts";
import {
  DEFAULT_MIN_ANSWER_CONFIDENCE,
  DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
} from "./classifier.ts";

const TEST_PATH = "/tmp/tracker-settings-test/tui.json";
const FIXTURE_PATH = fileURLToPath(
  new URL("../../test-fixtures/tui-config.contract.json", import.meta.url),
);

/**
 * A fixture file's text: arbitrary JSON, because some fixtures are deliberately
 * invalid and no settings schema can encode them.
 */
const JsonText = Schema.fromJsonString(Schema.Unknown);
const jsonText = (value: unknown): string =>
  Result.getOrThrow(Schema.encodeResult(JsonText)(value));

/** Read the shared contract fixture through the FileSystem service. */
const readFixture: Effect.Effect<string, PlatformError.PlatformError> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(FIXTURE_PATH);
}).pipe(Effect.provide(NodeFileSystem.layer));

interface MemFs {
  readonly fs: Partial<FileSystem.FileSystem>;
  readonly files: Map<string, string>;
  readonly writes: string[];
}

function makeMemFs(init: Record<string, string> = {}): MemFs {
  const files = new Map<string, string>(Rec.toEntries(init));
  const writes: string[] = [];

  const fs: Partial<FileSystem.FileSystem> = {
    readFileString: (path) =>
      files.has(path)
        ? Effect.succeed(files.get(path)!)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: path,
              description: "No such file",
            }),
          ),
    writeFileString: (path, data) =>
      Effect.sync(() => {
        writes.push(path);
        files.set(path, data);
      }),
  };

  return { fs, files, writes };
}

const load = (): Effect.Effect<SmartCompactionSettings, never, SmartCompactionSettingsService> =>
  Effect.gen(function* () {
    const service = yield* SmartCompactionSettingsService;
    return yield* service.load;
  });

const runWithMem = <A, E>(
  mem: MemFs,
  program: Effect.Effect<A, E, SmartCompactionSettingsService>,
): Effect.Effect<A, E> =>
  program.pipe(Effect.provide(SmartCompactionSettingsServiceTestLayer(TEST_PATH, mem.fs)));

it.effect("load returns the fail-open defaults when the file is missing", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.enabled, true);
    assert.strictEqual(Option.isNone(settings.chosen), true);
    assert.strictEqual(
      settings.needsContextProbabilityThreshold,
      DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
    );
  }),
);

it.effect("load returns the fail-open defaults when the file is not JSON", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: "not json" });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.enabled, true);
    assert.strictEqual(Option.isNone(settings.chosen), true);
    assert.strictEqual(
      settings.needsContextProbabilityThreshold,
      DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
    );
  }),
);

it.effect("load returns the fail-open defaults when the section has the wrong shape", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ smartCompaction: "on" }) });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.enabled, true);
    assert.strictEqual(Option.isNone(settings.chosen), true);
    assert.strictEqual(
      settings.needsContextProbabilityThreshold,
      DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
    );
  }),
);

it.effect("load ignores an unrecognized enabled value and keeps a valid chosen classifier", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({
        smartCompaction: { enabled: "yes", classifier: "typesafe/jev-latest" },
      }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.enabled, true);
    assert.deepStrictEqual(Option.getOrThrow(settings.chosen), {
      provider: "typesafe",
      modelId: "jev-latest",
    });
    assert.strictEqual(
      settings.needsContextProbabilityThreshold,
      DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
    );
  }),
);

it.effect("load reads a valid needs-context probability threshold from the section", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({ smartCompaction: { needsContextProbabilityThreshold: 0.72 } }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.needsContextProbabilityThreshold, 0.72);
  }),
);

it.effect(
  "load falls back alone when the probability threshold is outside the open unit interval",
  () =>
    Effect.gen(function* () {
      for (const invalid of [0, 1, -0.1, 1.5, "0.5"]) {
        const mem = makeMemFs({
          [TEST_PATH]: jsonText({
            smartCompaction: { enabled: false, needsContextProbabilityThreshold: invalid },
          }),
        });
        const settings = yield* runWithMem(mem, load());
        assert.strictEqual(
          settings.needsContextProbabilityThreshold,
          DEFAULT_NEEDS_CONTEXT_PROBABILITY_THRESHOLD,
        );
        // The bad value must not discard the rest of the section.
        assert.strictEqual(settings.enabled, false);
      }
    }),
);

it.effect("load reads a valid min answer confidence from the section", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({ smartCompaction: { minAnswerConfidence: 0.72 } }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.minAnswerConfidence, 0.72);
  }),
);

it.effect(
  "load falls back alone when the min answer confidence is outside the open unit interval",
  () =>
    Effect.gen(function* () {
      for (const invalid of [0, 1, -0.1, 1.5, "0.5"]) {
        const mem = makeMemFs({
          [TEST_PATH]: jsonText({
            smartCompaction: { enabled: false, minAnswerConfidence: invalid },
          }),
        });
        const settings = yield* runWithMem(mem, load());
        assert.strictEqual(settings.minAnswerConfidence, DEFAULT_MIN_ANSWER_CONFIDENCE);
        // The bad value must not discard the rest of the section.
        assert.strictEqual(settings.enabled, false);
      }
    }),
);

it.effect("load reads the legacy probability keys when the current keys are absent", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({
        smartCompaction: {
          [LEGACY_KEEP_CONTEXT_THRESHOLD_KEY]: 0.72,
          [LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY]: 0.31,
        },
      }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.needsContextProbabilityThreshold, 0.72);
    assert.strictEqual(settings.minAnswerConfidence, 0.31);
  }),
);

it.effect("load prefers the current probability keys over their legacy aliases", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({
        smartCompaction: {
          [NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY]: 0.72,
          [LEGACY_KEEP_CONTEXT_THRESHOLD_KEY]: 0.31,
          [MIN_ANSWER_CONFIDENCE_KEY]: 0.41,
          [LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY]: 0.21,
        },
      }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.needsContextProbabilityThreshold, 0.72);
    assert.strictEqual(settings.minAnswerConfidence, 0.41);
  }),
);

it.effect("load reads a valid max-candidates cap from the section", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({ smartCompaction: { maxCandidates: 3 } }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.maxCandidates, 3);
  }),
);

it.effect("load falls back alone when the cap is not an integer in range", () =>
  Effect.gen(function* () {
    for (const invalid of [0, 21, 5.5, "8", null]) {
      const mem = makeMemFs({
        [TEST_PATH]: jsonText({
          smartCompaction: { enabled: false, maxCandidates: invalid },
        }),
      });
      const settings = yield* runWithMem(mem, load());
      assert.strictEqual(settings.maxCandidates, DEFAULT_MAX_CANDIDATES);
      assert.strictEqual(settings.enabled, false);
    }
  }),
);

it.effect("load resolves every value from the shared contract fixture", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: yield* readFixture });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.enabled, true);
    assert.deepStrictEqual(Option.getOrThrow(settings.chosen), {
      provider: "typesafe",
      modelId: "jev-latest",
    });
    assert.strictEqual(settings.needsContextProbabilityThreshold, 0.5);
    assert.strictEqual(settings.minAnswerConfidence, 0.5);
    assert.strictEqual(settings.maxCandidates, 8);
    assert.strictEqual(settings.minContextTokens, 100_000);
    assert.strictEqual(settings.minContextFraction, 0.2);
    assert.strictEqual(settings.nudgeContextTokens, 450_000);
    assert.strictEqual(settings.nudgeContextFraction, 0.7);
  }),
);

it.effect("load reads the enabled, classifier, and probability keys the contract names", () =>
  Effect.gen(function* () {
    const fixtureText = yield* readFixture;
    const parsed = (yield* Schema.decodeEffect(JsonText)(fixtureText)) as {
      smartCompaction: Record<string, unknown>;
    };
    assert.strictEqual(SMART_COMPACTION_KEY in parsed, true);
    assert.strictEqual(ENABLED_KEY in parsed.smartCompaction, true);
    assert.strictEqual(CLASSIFIER_KEY in parsed.smartCompaction, true);
    assert.strictEqual(NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY in parsed.smartCompaction, true);
    assert.strictEqual(MIN_ANSWER_CONFIDENCE_KEY in parsed.smartCompaction, true);
    assert.strictEqual(LEGACY_KEEP_CONTEXT_THRESHOLD_KEY in parsed.smartCompaction, false);
    assert.strictEqual(LEGACY_KEEP_CONTEXT_MIN_CONFIDENCE_KEY in parsed.smartCompaction, false);
    assert.strictEqual(MAX_CANDIDATES_KEY in parsed.smartCompaction, true);
    assert.strictEqual(MIN_CONTEXT_TOKENS_KEY in parsed.smartCompaction, true);
    assert.strictEqual(MIN_CONTEXT_FRACTION_KEY in parsed.smartCompaction, true);
    assert.strictEqual(NUDGE_CONTEXT_TOKENS_KEY in parsed.smartCompaction, true);
    assert.strictEqual(NUDGE_CONTEXT_FRACTION_KEY in parsed.smartCompaction, true);
    assert.strictEqual(parsed.smartCompaction[ENABLED_KEY], true);
    assert.strictEqual(parsed.smartCompaction[CLASSIFIER_KEY], "typesafe/jev-latest");
    assert.strictEqual(parsed.smartCompaction[NEEDS_CONTEXT_PROBABILITY_THRESHOLD_KEY], 0.5);
    assert.strictEqual(parsed.smartCompaction[MIN_ANSWER_CONFIDENCE_KEY], 0.5);
    assert.strictEqual(parsed.smartCompaction[MAX_CANDIDATES_KEY], 8);
    assert.strictEqual(parsed.smartCompaction[MIN_CONTEXT_TOKENS_KEY], 100_000);
    assert.strictEqual(parsed.smartCompaction[MIN_CONTEXT_FRACTION_KEY], 0.2);
    assert.strictEqual(parsed.smartCompaction[NUDGE_CONTEXT_TOKENS_KEY], 450_000);
    assert.strictEqual(parsed.smartCompaction[NUDGE_CONTEXT_FRACTION_KEY], 0.7);
  }),
);

it.effect("the four threshold keys decode independently and a bad value falls back alone", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({
        smartCompaction: {
          enabled: false,
          minContextTokens: 120_000,
          minContextFraction: 1.5,
          nudgeContextTokens: "lots",
          nudgeContextFraction: 0.6,
        },
      }),
    });
    const settings = yield* runWithMem(mem, load());
    assert.strictEqual(settings.minContextTokens, 120_000);
    assert.strictEqual(settings.nudgeContextFraction, 0.6);
    assert.strictEqual(settings.minContextFraction, DEFAULT_MIN_CONTEXT_FRACTION);
    assert.strictEqual(settings.nudgeContextTokens, DEFAULT_NUDGE_CONTEXT_TOKENS);
    // A bad value must not discard the rest of the section.
    assert.strictEqual(settings.enabled, false);
  }),
);

it.effect("a non-positive or non-integer token threshold falls back to the default", () =>
  Effect.gen(function* () {
    for (const invalid of [0, -1, 1.5, "100000"]) {
      const mem = makeMemFs({
        [TEST_PATH]: jsonText({ smartCompaction: { minContextTokens: invalid } }),
      });
      const settings = yield* runWithMem(mem, load());
      assert.strictEqual(settings.minContextTokens, DEFAULT_MIN_CONTEXT_TOKENS);
    }
  }),
);

it("parseClassifierIdentity splits provider and model id at the first slash", () => {
  const identity = parseClassifierIdentity("cloudflare-workers-ai/@cf/cloudflare/clef-flash");
  assert.deepStrictEqual(Option.getOrThrow(identity), {
    provider: "cloudflare-workers-ai",
    modelId: "@cf/cloudflare/clef-flash",
  });
});

it("parseClassifierIdentity rejects a value with no provider or no model id", () => {
  assert.strictEqual(Option.isNone(parseClassifierIdentity("jev-latest")), true);
  assert.strictEqual(Option.isNone(parseClassifierIdentity("typesafe/")), true);
});

it.effect("load never writes to the config file", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: yield* readFixture });
    const before = mem.files.get(TEST_PATH);
    yield* runWithMem(mem, load());
    assert.deepStrictEqual(mem.writes, []);
    assert.strictEqual(mem.files.get(TEST_PATH), before);
  }),
);
