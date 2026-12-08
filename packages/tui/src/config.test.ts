// Each test is its own entry point: it builds a fresh layer for one scenario and
// runs its effects inside it, so providing there is the pattern the rule allows.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { assert, it } from "@effect/vitest";
import { jsonText, jsonValue, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  Array as EffectArray,
  Effect,
  Option,
  PlatformError,
  Result,
  Schema,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test joins a path outside the runtime graph */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { configArbitrary } from "../test-support/generators.ts";
import { FACTS, type FactRecord } from "./chrome/facts.ts";
import {
  adjustSmartCompactionProbability,
  adjustMaxCandidates,
  applyDefaults,
  ConfigParseError,
  ConfigWriteError,
  DEFAULT_CONFIG,
  decodeConfig,
  encodeConfig,
  getConfigPath,
  TuiConfig,
  TuiConfigService,
  type TuiConfig as TuiConfigType,
} from "./config.ts";

const TEST_PATH = "/tmp/tui-test/tui.json";

it("the defaults are the registry's defaults", () => {
  // Arrange: the registry-derived expected values. Each mapping is explicit
  // because the flag name and the fact key are not always the same.
  const fromRegistry = {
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
    },
    telemetry: {
      enabled: true,
      tps: FACTS.turnTps.defaultEnabled,
      ttft: FACTS.turnTtft.defaultEnabled,
      duration: FACTS.turnDuration.defaultEnabled,
      tokens: FACTS.turnTokens.defaultEnabled,
      stalls: FACTS.turnStalls.defaultEnabled,
      cost: FACTS.turnCostRate.defaultEnabled,
    },
  };

  // Assert: the live defaults come from the registry, and the quiet default
  // is the literal set the design names.
  assert.deepStrictEqual(DEFAULT_CONFIG.footerSegments, fromRegistry.footerSegments);
  assert.deepStrictEqual(DEFAULT_CONFIG.telemetry, fromRegistry.telemetry);
  assert.deepStrictEqual(DEFAULT_CONFIG.footerSegments, {
    cwd: true,
    gitBranch: true,
    gitStatus: true,
    gitCommit: false,
    runtime: false,
    context: true,
    tokens: true,
    cost: true,
    extensionStatuses: true,
  });
  assert.deepStrictEqual(DEFAULT_CONFIG.telemetry, {
    enabled: true,
    tps: true,
    ttft: true,
    duration: false,
    tokens: false,
    stalls: true,
    cost: false,
  });
  // The same defaults arrive through the partial-file funnel.
  assert.deepStrictEqual(applyDefaults({}).footerSegments, DEFAULT_CONFIG.footerSegments);
  assert.deepStrictEqual(applyDefaults({}).telemetry, DEFAULT_CONFIG.telemetry);
});

it("every registry key exists in the schema and every schema flag maps to a fact", () => {
  // Arrange: the decoded config and the registry's keyed facts.
  const decoded = Result.getOrThrow(Schema.decodeResult(TuiConfig)(DEFAULT_CONFIG));
  const facts: readonly FactRecord[] = EffectRecord.values(FACTS);
  const registryKeys = EffectArray.flatMap(facts, (fact) =>
    fact.key === undefined ? [] : [fact.key],
  );

  // Assert: every registry key resolves in the decoded config.
  for (const key of registryKeys) {
    const container = EffectString.startsWith(key, "footerSegments.")
      ? decoded.footerSegments
      : decoded.telemetry;
    const flag = EffectString.slice(
      key,
      Option.getOrElse(EffectString.indexOf(key, "."), () => -1) + 1,
    );
    assert.strictEqual(typeof (container as Record<string, unknown>)[flag], "boolean", key);
  }

  // Assert: every section flag (except the surface switch) has exactly one fact.
  const sections = [
    { name: "footerSegments", flags: EffectRecord.keys(decoded.footerSegments) },
    {
      name: "telemetry",
      flags: EffectArray.filter(EffectRecord.keys(decoded.telemetry), (flag) => flag !== "enabled"),
    },
  ] as const;
  for (const section of sections) {
    for (const flag of section.flags) {
      const key = `${section.name}.${flag}`;
      const owners = EffectArray.filter(registryKeys, (candidate) => candidate === key);
      assert.strictEqual(owners.length, 1, `${key}: expected one fact owner, got ${owners.length}`);
    }
  }
});

interface MemFs {
  readonly fs: Partial<FileSystem.FileSystem>;
  readonly files: Map<string, string>;
  readonly dirs: Set<string>;
}

function makeMemFs(init: Record<string, string> = {}, dirs: ReadonlyArray<string> = []): MemFs {
  const files = new Map<string, string>(EffectRecord.toEntries(init));
  const dirSet = new Set<string>(dirs);

  const fs: Partial<FileSystem.FileSystem> = {
    exists: (path) => Effect.succeed(files.has(path) || dirSet.has(path)),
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
        files.set(path, data);
      }),
    makeDirectory: (path, options) =>
      Effect.sync(() => {
        if (options?.recursive ?? false) {
          let current = path;
          while (current !== "/" && current !== ".") {
            dirSet.add(current);
            const idx = Option.getOrElse(EffectString.lastIndexOf(current, "/"), () => -1);
            current = idx <= 0 ? "/" : EffectString.slice(current, 0, idx);
          }
          dirSet.add(current);
        } else {
          dirSet.add(path);
        }
      }),
  };

  return { fs, files, dirs: dirSet };
}

function runWithMem<A, E>(
  mem: MemFs,
  program: Effect.Effect<A, E, TuiConfigService>,
): Effect.Effect<A, E> {
  return program.pipe(Effect.provide(TuiConfigService.layerTest(TEST_PATH, mem.fs)));
}

it.effect("load creates defaults when the config file is missing", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
    assert.strictEqual(mem.files.has(TEST_PATH), true);
    assert.strictEqual(mem.files.get(TEST_PATH), encodeConfig(DEFAULT_CONFIG) + "\n");
  }),
);

it.effect("load twice returns the same defaults", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const program = Effect.gen(function* () {
      const svc = yield* TuiConfigService;
      const first = yield* svc.load;
      const second = yield* svc.load;
      return [first, second] as const;
    });
    const [first, second] = yield* runWithMem(mem, program);
    assert.deepStrictEqual(first, DEFAULT_CONFIG);
    assert.deepStrictEqual(second, DEFAULT_CONFIG);
    assert.strictEqual(mem.files.has(TEST_PATH), true);
  }),
);

it.effect("load applies a top-level partial override", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ enabled: false }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.enabled, false);
    assert.strictEqual(cfg.settingsLanguage, DEFAULT_CONFIG.settingsLanguage);
    assert.deepStrictEqual(cfg.icons, DEFAULT_CONFIG.icons);
    assert.deepStrictEqual(cfg.footerSegments, DEFAULT_CONFIG.footerSegments);
    assert.deepStrictEqual(cfg.telemetry, DEFAULT_CONFIG.telemetry);
  }),
);

it.effect("load returns vim on when the file stores it", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ vim: true }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.vim, true);
    assert.strictEqual(cfg.enabled, DEFAULT_CONFIG.enabled);
    assert.strictEqual(cfg.settingsLanguage, DEFAULT_CONFIG.settingsLanguage);
    assert.deepStrictEqual(cfg.icons, DEFAULT_CONFIG.icons);
    assert.deepStrictEqual(cfg.footerSegments, DEFAULT_CONFIG.footerSegments);
    assert.deepStrictEqual(cfg.telemetry, DEFAULT_CONFIG.telemetry);
  }),
);

it.effect("load defaults vim to off when the file omits it", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ enabled: true }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.vim, false);
  }),
);

it.effect("load applies a nested partial override", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ icons: { mode: "nerd" } }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.icons.mode, "nerd");
    assert.strictEqual(cfg.enabled, DEFAULT_CONFIG.enabled);
    assert.deepStrictEqual(cfg.footerSegments, DEFAULT_CONFIG.footerSegments);
  }),
);

it.effect("load applies a partial footer override", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({
      [TEST_PATH]: jsonText({ footerSegments: { cwd: false, gitCommit: true } }),
    });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.footerSegments.cwd, false);
    assert.strictEqual(cfg.footerSegments.gitCommit, true);
    assert.strictEqual(cfg.footerSegments.gitBranch, DEFAULT_CONFIG.footerSegments.gitBranch);
    assert.strictEqual(cfg.footerSegments.runtime, DEFAULT_CONFIG.footerSegments.runtime);
  }),
);

it.effect("load accepts an explicit valid settingsLanguage", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ settingsLanguage: "en" }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.settingsLanguage, "en");
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
  }),
);

it.effect("load fails with ConfigParseError for an invalid icon mode", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ icons: { mode: "bogus" } }) });
    const tag = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigParseError");
  }),
);

it.effect("load fails with ConfigParseError for invalid JSON", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: "not json{" });
    const tag = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigParseError");
  }),
);

it.effect("load fails with ConfigParseError for a wrong-typed field", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ enabled: "yes" }) });
    const tag = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigParseError");
  }),
);

it.effect("load ignores unknown keys", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ enabled: true, futureKey: 1 }) });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    );
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
    assert.strictEqual("futureKey" in cfg, false);
  }),
);

it.effect("load fails with ConfigWriteError when creating the default file fails", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const failingMem: MemFs = {
      ...mem,
      fs: {
        ...mem.fs,
        writeFileString: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "writeFileString",
              pathOrDescriptor: TEST_PATH,
              description: "cannot write",
            }),
          ),
      },
    };
    const tag = yield* runWithMem(
      failingMem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigWriteError");
  }),
);

it.effect("load fails with ConfigParseError for an unsupported settingsLanguage", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: jsonText({ settingsLanguage: "zh" }) });
    const tag = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.load;
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigParseError");
  }),
);

it.effect("save writes the config and load reads it back", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        yield* svc.save(DEFAULT_CONFIG);
        return yield* svc.load;
      }),
    );
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
    assert.strictEqual(mem.files.get(TEST_PATH), encodeConfig(DEFAULT_CONFIG) + "\n");
  }),
);

it.effect("save round-trips the vim field", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        yield* svc.save({ ...DEFAULT_CONFIG, vim: true });
        return yield* svc.load;
      }),
    );
    assert.strictEqual(cfg.vim, true);
    const encoded = mem.files.get(TEST_PATH)!;
    assert.strictEqual(EffectString.includes(encoded, '"vim": true'), true);
  }),
);

it.effect("save creates missing directories recursively", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const deepPath = "/tmp/tui-test/deep/tui.json";
    const program = Effect.gen(function* () {
      const svc = yield* TuiConfigService;
      yield* svc.save(DEFAULT_CONFIG);
      return yield* svc.load;
    });
    const cfg = yield* program.pipe(Effect.provide(TuiConfigService.layerTest(deepPath, mem.fs)));
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
    assert.strictEqual(mem.files.has(deepPath), true);
    assert.strictEqual(mem.dirs.has("/tmp/tui-test/deep"), true);
  }),
);

it.effect("save fails with ConfigWriteError when the filesystem rejects the write", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const failingMem: MemFs = {
      ...mem,
      fs: {
        ...mem.fs,
        writeFileString: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "writeFileString",
              pathOrDescriptor: TEST_PATH,
              description: "cannot write",
            }),
          ),
      },
    };
    const tag = yield* runWithMem(
      failingMem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.save(DEFAULT_CONFIG);
      }),
    ).pipe(
      Effect.match({
        onFailure: (err) => err._tag,
        onSuccess: () => "unexpected-success",
      }),
    );
    assert.strictEqual(tag, "ConfigWriteError");
  }),
);

it.effect("loadOrDefault falls back to defaults and logs on failure", () =>
  Effect.gen(function* () {
    const mem = makeMemFs({ [TEST_PATH]: "not json{" });
    const cfg = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        return yield* svc.loadOrDefault;
      }),
    );
    assert.deepStrictEqual(cfg, DEFAULT_CONFIG);
  }),
);

it("getConfigPath returns tui.json inside the agent directory", () => {
  assert.strictEqual(getConfigPath(), join(getAgentDir(), "tui.json"));
});

it("DEFAULT_CONFIG decodes cleanly through the TuiConfig schema", () => {
  const decoded = Result.getOrThrow(Schema.decodeResult(TuiConfig)(DEFAULT_CONFIG));
  assert.deepStrictEqual({ ...decoded }, DEFAULT_CONFIG);
});

it("default config is vim-off", () => {
  assert.strictEqual(DEFAULT_CONFIG.vim, false);
});

it("applyDefaults defaults vim to off from a partial file", () => {
  const partial = { footerSegments: { cwd: false } } as const;
  const cfg: TuiConfigType = applyDefaults(partial);
  assert.strictEqual(cfg.vim, false);
  assert.strictEqual(cfg.enabled, DEFAULT_CONFIG.enabled);
});

it("applyDefaults fills in every field from a partial file", () => {
  const partial = { footerSegments: { cwd: false } } as const;
  const cfg: TuiConfigType = applyDefaults(partial);
  assert.strictEqual(cfg.enabled, DEFAULT_CONFIG.enabled);
  assert.strictEqual(cfg.footerSegments.cwd, false);
  assert.strictEqual(cfg.footerSegments.gitBranch, DEFAULT_CONFIG.footerSegments.gitBranch);
});

it("ConfigParseError carries the expected tag", () => {
  const err = ConfigParseError.make({ path: "x", message: "bad" });
  assert.strictEqual(err._tag, "ConfigParseError");
  assert.instanceOf(err, ConfigParseError);
});

it("ConfigWriteError carries the expected tag", () => {
  const err = ConfigWriteError.make({ path: "x", message: "bad" });
  assert.strictEqual(err._tag, "ConfigWriteError");
  assert.instanceOf(err, ConfigWriteError);
});

// ---------------------------------------------------------------------------
// Smart compaction: shared with the tracker reader
// ---------------------------------------------------------------------------

const CONTRACT_FIXTURE = new URL(
  "../../tracker/test-fixtures/tui-config.contract.json",
  import.meta.url,
);

it.effect("the shared contract fixture decodes into the smart-compaction section", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(fileURLToPath(CONTRACT_FIXTURE));
    const config = applyDefaults(decodeConfig(raw));
    assert.strictEqual(config.smartCompaction.enabled, true);
    assert.strictEqual(config.smartCompaction.classifier, "typesafe/jev-latest");
    assert.strictEqual(config.smartCompaction.needsContextProbabilityThreshold, 0.5);
    assert.strictEqual(config.smartCompaction.minAnswerConfidence, 0.5);
    assert.strictEqual(config.smartCompaction.maxCandidates, 8);
    // The four threshold keys are pinned by the fixture, so both suites read
    // the same names and defaults.
    assert.strictEqual(config.smartCompaction.minContextTokens, 100_000);
    assert.strictEqual(config.smartCompaction.minContextFraction, 0.2);
    assert.strictEqual(config.smartCompaction.nudgeContextTokens, 450_000);
    assert.strictEqual(config.smartCompaction.nudgeContextFraction, 0.7);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it("a config file without the smart-compaction section applies the smart-compaction defaults", () => {
  const config = applyDefaults({ enabled: false });
  assert.deepStrictEqual(config.smartCompaction, {
    enabled: true,
    classifier: null,
    needsContextProbabilityThreshold: 0.5,
    minAnswerConfidence: 0.5,
    maxCandidates: 8,
    minContextTokens: 100_000,
    minContextFraction: 0.2,
    nudgeContextTokens: 450_000,
    nudgeContextFraction: 0.7,
  });
});

it("an encoded default config carries all smart-compaction keys", () => {
  const encoded = jsonValue(encodeConfig(DEFAULT_CONFIG)) as {
    smartCompaction: unknown;
  };
  assert.deepStrictEqual(encoded.smartCompaction, {
    enabled: true,
    classifier: null,
    needsContextProbabilityThreshold: 0.5,
    minAnswerConfidence: 0.5,
    maxCandidates: 8,
    minContextTokens: 100_000,
    minContextFraction: 0.2,
    nudgeContextTokens: 450_000,
    nudgeContextFraction: 0.7,
  });
});

it("a config file keeps valid threshold values and defaults each bad one alone", () => {
  const kept = applyDefaults({
    smartCompaction: {
      minContextTokens: 120_000,
      minContextFraction: 0.25,
      nudgeContextTokens: 500_000,
      nudgeContextFraction: 0.75,
    },
  });
  assert.strictEqual(kept.smartCompaction.minContextTokens, 120_000);
  assert.strictEqual(kept.smartCompaction.minContextFraction, 0.25);
  assert.strictEqual(kept.smartCompaction.nudgeContextTokens, 500_000);
  assert.strictEqual(kept.smartCompaction.nudgeContextFraction, 0.75);

  const mixed = applyDefaults({
    smartCompaction: { minContextTokens: 120_000, minContextFraction: 1.5 },
  });
  assert.strictEqual(mixed.smartCompaction.minContextTokens, 120_000);
  assert.strictEqual(mixed.smartCompaction.minContextFraction, 0.2);
});

it("a non-positive token threshold falls back to the default", () => {
  for (const invalid of [0, -1, 1.5]) {
    const config = applyDefaults({ smartCompaction: { minContextTokens: invalid } });
    assert.strictEqual(config.smartCompaction.minContextTokens, 100_000);
  }
});

it("an encoded default config omits the legacy probability aliases", () => {
  const encoded = jsonValue(encodeConfig(DEFAULT_CONFIG)) as {
    smartCompaction: Record<string, unknown>;
  };
  assert.strictEqual("keepContextThreshold" in encoded.smartCompaction, false);
  assert.strictEqual("keepContextMinConfidence" in encoded.smartCompaction, false);
});

it("a config file keeps a valid needs-context probability threshold", () => {
  const config = applyDefaults({ smartCompaction: { needsContextProbabilityThreshold: 0.72 } });
  assert.strictEqual(config.smartCompaction.needsContextProbabilityThreshold, 0.72);
});

it("an out-of-range needs-context probability threshold falls back to the default", () => {
  for (const invalid of [0, 1, -0.1, 1.5]) {
    const config = applyDefaults({
      smartCompaction: { needsContextProbabilityThreshold: invalid },
    });
    assert.strictEqual(config.smartCompaction.needsContextProbabilityThreshold, 0.5);
  }
});

it("a config file keeps a valid min answer confidence", () => {
  const config = applyDefaults({ smartCompaction: { minAnswerConfidence: 0.72 } });
  assert.strictEqual(config.smartCompaction.minAnswerConfidence, 0.72);
});

it("an out-of-range min answer confidence falls back to the default", () => {
  for (const invalid of [0, 1, -0.1, 1.5]) {
    const config = applyDefaults({ smartCompaction: { minAnswerConfidence: invalid } });
    assert.strictEqual(config.smartCompaction.minAnswerConfidence, 0.5);
  }
});

it("a config file with only the legacy probability keys decodes and resolves", () => {
  const config = applyDefaults(
    decodeConfig(
      jsonText({
        smartCompaction: { keepContextThreshold: 0.72, keepContextMinConfidence: 0.31 },
      }),
    ),
  );
  assert.strictEqual(config.smartCompaction.needsContextProbabilityThreshold, 0.72);
  assert.strictEqual(config.smartCompaction.minAnswerConfidence, 0.31);
});

it("the current probability keys win over their legacy aliases", () => {
  const config = applyDefaults({
    smartCompaction: {
      needsContextProbabilityThreshold: 0.72,
      keepContextThreshold: 0.31,
      minAnswerConfidence: 0.41,
      keepContextMinConfidence: 0.21,
    },
  });
  assert.strictEqual(config.smartCompaction.needsContextProbabilityThreshold, 0.72);
  assert.strictEqual(config.smartCompaction.minAnswerConfidence, 0.41);
});

it("adjustSmartCompactionProbability steps by 0.05 and clamps inside the open interval", () => {
  assert.strictEqual(adjustSmartCompactionProbability(0.5, 0.05), 0.55);
  assert.strictEqual(adjustSmartCompactionProbability(0.5, -0.05), 0.45);
  assert.strictEqual(adjustSmartCompactionProbability(0.95, 0.05), 0.95);
  assert.strictEqual(adjustSmartCompactionProbability(0.05, -0.05), 0.05);
});

it("a config file keeps a valid max-candidates cap", () => {
  const config = applyDefaults({ smartCompaction: { maxCandidates: 3 } });
  assert.strictEqual(config.smartCompaction.maxCandidates, 3);
});

it("a cap that is not an integer in range falls back to the default", () => {
  for (const invalid of [0, 21, 5.5, -1]) {
    const config = applyDefaults({ smartCompaction: { maxCandidates: invalid } });
    assert.strictEqual(config.smartCompaction.maxCandidates, 8);
  }
});

it("adjustMaxCandidates steps by one and clamps to the bounds", () => {
  assert.strictEqual(adjustMaxCandidates(8, 1), 9);
  assert.strictEqual(adjustMaxCandidates(8, -1), 7);
  assert.strictEqual(adjustMaxCandidates(20, 1), 20);
  assert.strictEqual(adjustMaxCandidates(1, -1), 1);
});

it.effect("save keeps a chosen classifier through a load round trip", () =>
  Effect.gen(function* () {
    const mem = makeMemFs();
    const config = yield* runWithMem(
      mem,
      Effect.gen(function* () {
        const svc = yield* TuiConfigService;
        yield* svc.save({
          ...DEFAULT_CONFIG,
          smartCompaction: {
            ...DEFAULT_CONFIG.smartCompaction,
            enabled: false,
            classifier: "typesafe/jev-latest",
            needsContextProbabilityThreshold: 0.8,
            minAnswerConfidence: 0.8,
            maxCandidates: 3,
          },
        });
        return yield* svc.load;
      }),
    );
    assert.deepStrictEqual(config.smartCompaction, {
      ...DEFAULT_CONFIG.smartCompaction,
      enabled: false,
      classifier: "typesafe/jev-latest",
      needsContextProbabilityThreshold: 0.8,
      minAnswerConfidence: 0.8,
      maxCandidates: 3,
    });
  }),
);

it.prop(
  "a config survives decode after encode",
  { config: configArbitrary },
  ({ config }) => {
    const once = encodeConfig(config);
    assert.deepStrictEqual(
      jsonValue(jsonText(encodeConfig(decodeConfig(once)))),
      jsonValue(jsonText(once)),
    );
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "defaulting a decoded encoded config reproduces it",
  { config: configArbitrary },
  ({ config }) => {
    assert.deepStrictEqual(applyDefaults(decodeConfig(encodeConfig(config))), config);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);
