/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import { Option, Predicate, Result, Schema } from "effect";
import * as EffectArray from "effect/Array";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ConfigDiagnostic {
  /** A stable identifier: `config.<problem>`. */
  readonly code: string;
  /** Display-only text that names the file and the problem. */
  readonly detail: string;
}

export const CHILD_RUNTIMES = ["inherit", "node", "bun"] as const;

/** The runtime a child process starts under, or `inherit` for the host's own executable. */
export type ChildRuntime = (typeof CHILD_RUNTIMES)[number];

export interface DelegatesConfig {
  readonly laneCap: number;
  readonly sessionCeiling: number;
  /** The budget a child gets when no level declares one. */
  readonly maxTurns: number;
  /** The one ceiling every resolved budget is clamped to. */
  readonly maxTurnsCeiling: number;
  readonly launchWaitMs: number;
  /** The process boundary's timings: spawn, handshake, the feed's depth and the heartbeat. */
  readonly process: {
    /**
     * Which executable runs a child: the host's own (`inherit`, the default), or a named
     * runtime from PATH. A Bun host already gives a Bun child; naming `node` there is the
     * escape hatch, and naming `bun` from a Node host is the faster child.
     */
    readonly childRuntime: ChildRuntime;
    /** How long the spawn call may take before the claim is refused as a spawn failure. */
    readonly spawnTimeoutMs: number;
    readonly handshakeTimeoutMs: number;
    readonly feedDepth: number;
    readonly controlAckTimeoutMs: number;
    /** How often the child publishes a heartbeat. */
    readonly heartbeatMs: number;
    /**
     * A cap on the missed-beat window: three `heartbeatMs` beats mark a child
     * unresponsive, and this shortens that window when it is smaller.
     */
    readonly idleMs: number;
  };
  /** How long a closed run's store outlives its terminal fact. */
  readonly retention: {
    /** The window since `terminalAt` before the store, its trace rows and its lock file go. */
    readonly windowMs: number;
  };
  readonly diagnostics: readonly ConfigDiagnostic[];
}

export const DEFAULTS: Omit<DelegatesConfig, "diagnostics"> = {
  laneCap: 4,
  sessionCeiling: 8,
  maxTurns: 120,
  maxTurnsCeiling: 400,
  launchWaitMs: 600_000,
  process: {
    // The host's own executable: a Bun host already runs a Bun child, so nothing switches.
    childRuntime: "inherit",
    // The spawn call returns a handle, not a ready child; the handshake has its own bound.
    spawnTimeoutMs: 5_000,
    handshakeTimeoutMs: 5_000,
    feedDepth: 512,
    controlAckTimeoutMs: 10_000,
    heartbeatMs: 5_000,
    idleMs: 600_000,
  },
  retention: {
    // Thirty days: long enough that a person can read a closed run's own record.
    windowMs: 2_592_000_000,
  },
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
  const process = Predicate.isObject(parsed.process) ? parsed.process : {};
  const retention = Predicate.isObject(parsed.retention) ? parsed.retention : {};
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

  const pickRuntime = (value: unknown, fallback: ChildRuntime, name: string): ChildRuntime => {
    if (value === undefined) return fallback;
    const found = EffectArray.findFirst(CHILD_RUNTIMES, (runtime) => runtime === value);
    if (Option.isSome(found)) return found.value;
    diagnostics.push({
      code: "config.invalid_value",
      detail: `${path}: ${name} must be "${EffectArray.join(CHILD_RUNTIMES, '", "')}"; using "${fallback}".`,
    });
    return fallback;
  };

  return {
    laneCap: pick(caps.laneCap, DEFAULTS.laneCap, "caps.laneCap"),
    sessionCeiling: pick(caps.sessionCeiling, DEFAULTS.sessionCeiling, "caps.sessionCeiling"),
    maxTurns: pick(defaults.maxTurns, DEFAULTS.maxTurns, "defaults.maxTurns"),
    maxTurnsCeiling: pick(caps.maxTurns, DEFAULTS.maxTurnsCeiling, "caps.maxTurns"),
    launchWaitMs: pick(defaults.launchWaitMs, DEFAULTS.launchWaitMs, "defaults.launchWaitMs"),
    process: {
      childRuntime: pickRuntime(
        process.childRuntime,
        DEFAULTS.process.childRuntime,
        "process.childRuntime",
      ),
      spawnTimeoutMs: pick(
        process.spawnTimeoutMs,
        DEFAULTS.process.spawnTimeoutMs,
        "process.spawnTimeoutMs",
      ),
      handshakeTimeoutMs: pick(
        process.handshakeTimeoutMs,
        DEFAULTS.process.handshakeTimeoutMs,
        "process.handshakeTimeoutMs",
      ),
      feedDepth: pick(process.feedDepth, DEFAULTS.process.feedDepth, "process.feedDepth"),
      controlAckTimeoutMs: pick(
        process.controlAckTimeoutMs,
        DEFAULTS.process.controlAckTimeoutMs,
        "process.controlAckTimeoutMs",
      ),
      heartbeatMs: pick(process.heartbeatMs, DEFAULTS.process.heartbeatMs, "process.heartbeatMs"),
      idleMs: pick(process.idleMs, DEFAULTS.process.idleMs, "process.idleMs"),
    },
    retention: {
      windowMs: pick(retention.windowMs, DEFAULTS.retention.windowMs, "retention.windowMs"),
    },
    diagnostics,
  };
};
