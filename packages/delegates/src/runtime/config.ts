/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import { Predicate, Result, Schema } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ConfigDiagnostic {
  /** A stable identifier: `config.<problem>`. */
  readonly code: string;
  /** Display-only text that names the file and the problem. */
  readonly detail: string;
}

export interface DelegatesConfig {
  readonly laneCap: number;
  readonly sessionCeiling: number;
  /** The budget a child gets when no level declares one. */
  readonly maxTurns: number;
  /** The one ceiling every resolved budget is clamped to. */
  readonly maxTurnsCeiling: number;
  readonly launchWaitMs: number;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

export const DEFAULTS: Omit<DelegatesConfig, "diagnostics"> = {
  laneCap: 4,
  sessionCeiling: 8,
  maxTurns: 120,
  maxTurnsCeiling: 400,
  launchWaitMs: 600_000,
};

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * Reads `<agentDir>/delegates.json`; never throws, reports problems as
 * diagnostics. `read` is injectable so tests need no file system.
 */
export const readDelegatesConfig = (
  agentDir: string,
  read: (path: string) => string | undefined = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
): DelegatesConfig => {
  const path = join(agentDir, "delegates.json");
  const text = read(path);
  if (text === undefined) return { ...DEFAULTS, diagnostics: [] };

  const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text);
  if (Result.isFailure(decoded)) {
    return {
      ...DEFAULTS,
      diagnostics: [
        {
          code: "config.invalid_json",
          detail: `${path} is not valid JSON: ${decoded.failure.message}`,
        },
      ],
    };
  }
  const parsed = decoded.success;

  if (!Predicate.isObject(parsed)) {
    return {
      ...DEFAULTS,
      diagnostics: [{ code: "config.not_object", detail: `${path} must hold a JSON object.` }],
    };
  }

  const caps = Predicate.isObject(parsed.caps) ? parsed.caps : {};
  const defaults = Predicate.isObject(parsed.defaults) ? parsed.defaults : {};
  const diagnostics: ConfigDiagnostic[] = [];
  const pick = (value: unknown, fallback: number, name: string): number => {
    if (value === undefined) return fallback;
    if (isPositiveInteger(value)) return value;
    diagnostics.push({
      code: "config.invalid_value",
      detail: `${path}: ${name} must be a positive integer; using ${fallback}.`,
    });
    return fallback;
  };

  return {
    laneCap: pick(caps.laneCap, DEFAULTS.laneCap, "caps.laneCap"),
    sessionCeiling: pick(caps.sessionCeiling, DEFAULTS.sessionCeiling, "caps.sessionCeiling"),
    maxTurns: pick(defaults.maxTurns, DEFAULTS.maxTurns, "defaults.maxTurns"),
    maxTurnsCeiling: pick(caps.maxTurns, DEFAULTS.maxTurnsCeiling, "caps.maxTurns"),
    launchWaitMs: pick(defaults.launchWaitMs, DEFAULTS.launchWaitMs, "defaults.launchWaitMs"),
    diagnostics,
  };
};
