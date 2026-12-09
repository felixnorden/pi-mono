/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
/* oxlint-disable effecttsgo/async-function -- `ToolRegistration.execute`, `McpClientFactory.connect`, `McpClientPort` and `McpOutputSaver` are the released promise members this periphery wraps, and its four ordinary helpers hand their values on */
import type { Context } from "@earendil-works/chord/context";
import { Array as EffectArray, String as EffectString } from "effect";
import type { McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import type { ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  isMcpServerOverride,
  limitMcpContent,
  McpClient,
  mcpNamespace,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  validateMcpServerConfig,
  type CallToolResult,
  type McpOutputSaver,
  type McpServerConfigResult,
  type Tool,
} from "@earendil-works/pi-mcp";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Context as EffectContext,
  Effect,
  Layer,
  Predicate,
  Result,
  Schema,
  Record as EffectRecord,
} from "effect";
import { reasonOf, LogSinkService, type LogSink } from "./log.ts";
import { TimersService, type Timers } from "./clock.ts";
import type { DefinitionCatalogue } from "../domain/definitions.ts";

/** Where the two `mcp.json` files live; trust comes from the host, never from a file. */
export interface McpConfigSources {
  readonly agentDir: string;
  readonly cwd: string;
  readonly projectTrusted: boolean;
}

export interface McpDiagnostic {
  /** A stable identifier: `mcp.<problem>`. */
  readonly code: string;
  /** Display-only text that names the file and the problem, never a secret. */
  readonly detail: string;
}

export interface McpConfigResult {
  readonly servers: readonly McpServerEntry[];
  readonly diagnostics: readonly McpDiagnostic[];
}

/** The four documented names, the `codemode-deferred` alias, and the `codemode` default. */
export const normalizeExposure = (
  value: unknown,
): { readonly kind: "ok"; readonly exposure: McpExposure } | { readonly kind: "invalid" } => {
  if (value === "codemode-deferred") return { kind: "ok", exposure: "deferred" };
  if (value === "codemode" || value === "deferred" || value === "direct" || value === "hidden") {
    return { kind: "ok", exposure: value };
  }
  return { kind: "invalid" };
};

/** The only keys a project override may set; the host applies the same list. */
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"] as const;

const DEFAULT_EXPOSURE: McpExposure = "codemode";

const EXPOSURE_LIST = "codemode, deferred, direct or hidden";

/** A configured value as a diagnostic shows it; never a secret, only a name. */
const shown = (value: unknown): string =>
  typeof value === "string"
    ? value
    : Result.getOrElse(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown))(value), () =>
        String(value),
      );

const stripBom = (text: string): string =>
  EffectString.startsWith(text, "\uFEFF") ? EffectString.slice(text, 1) : text;

/** One `mcp.json`, parsed far enough to read its entries; every problem is a diagnostic. */
const readConfigFile = (
  path: string,
  diagnostics: McpDiagnostic[],
): Readonly<Record<string, unknown>> => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // A missing file is configuration, not degradation.
    return {};
  }
  const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(stripBom(text));
  if (Result.isFailure(decoded)) {
    diagnostics.push({
      code: "mcp.config_invalid",
      detail: `${path} is not valid JSON: ${decoded.failure.message}`,
    });
    return {};
  }
  const parsed = decoded.success;
  if (!Predicate.isObject(parsed)) {
    diagnostics.push({
      code: "mcp.config_invalid",
      detail: `${path} must hold a JSON object.`,
    });
    return {};
  }
  if (parsed.mcpServers !== undefined && !Predicate.isObject(parsed.mcpServers)) {
    diagnostics.push({
      code: "mcp.config_invalid",
      detail: `${path}: mcpServers must be an object.`,
    });
    return {};
  }
  if (parsed.autoEnableCodemode !== undefined && typeof parsed.autoEnableCodemode !== "boolean") {
    // The toggle itself is not read: the package auto-selects per definition.
    diagnostics.push({
      code: "mcp.config_invalid",
      detail: `${path}: autoEnableCodemode must be a boolean; the value is ignored.`,
    });
  }
  return Predicate.isObject(parsed.mcpServers) ? parsed.mcpServers : {};
};

/**
 * Resolves `exposure` and `toolExposure` from the validated entry. Both arrive unchecked: pi-mcp's
 * validator keeps every field it does not know, and pi's values are not part of its shape.
 */
const resolvedExposures = (
  name: string,
  raw: Readonly<Record<string, unknown>>,
  path: string,
  diagnostics: McpDiagnostic[],
): { readonly exposure: McpExposure; readonly toolExposure?: Record<string, McpExposure> } => {
  const configured = normalizeExposure(raw.exposure ?? DEFAULT_EXPOSURE);
  if (configured.kind === "invalid") {
    diagnostics.push({
      code: "mcp.server_invalid",
      detail: `${path}: server "${name}": exposure "${shown(raw.exposure)}" must be ${EXPOSURE_LIST}; using ${DEFAULT_EXPOSURE}.`,
    });
  }
  const exposure = configured.kind === "ok" ? configured.exposure : DEFAULT_EXPOSURE;

  let toolExposure: Record<string, McpExposure> | undefined;
  if (raw.toolExposure !== undefined) {
    if (!Predicate.isObject(raw.toolExposure)) {
      diagnostics.push({
        code: "mcp.server_invalid",
        detail: `${path}: server "${name}": toolExposure must map tool names to an exposure.`,
      });
    } else {
      toolExposure = {};
      for (const [tool, value] of EffectRecord.toEntries(raw.toolExposure)) {
        const normalized = normalizeExposure(value);
        if (normalized.kind === "ok") toolExposure[tool] = normalized.exposure;
        else {
          diagnostics.push({
            code: "mcp.server_invalid",
            detail:
              `${path}: server "${name}": toolExposure "${tool}" must be ${EXPOSURE_LIST}; ` +
              `"${shown(value)}" is ignored.`,
          });
        }
      }
    }
  }
  return { exposure, ...(toolExposure === undefined ? {} : { toolExposure }) };
};

/** The keys every server may carry, copied from the validated record with their checked types. */
const sharedFields = (
  raw: Readonly<Record<string, unknown>>,
  exposure: McpExposure,
  toolExposure: Record<string, McpExposure> | undefined,
): Pick<McpServerConfig, "exposure" | "description" | "timeout" | "enabled" | "toolExposure"> => ({
  ...(typeof raw.description === "string" ? { description: raw.description } : {}),
  ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
  ...(typeof raw.timeout === "number" ? { timeout: raw.timeout } : {}),
  exposure,
  ...(toolExposure === undefined ? {} : { toolExposure }),
});

/**
 * The entry's config: the transport fields the validator checked, the resolved exposures, and the
 * fields the validator kept unchecked (pi's `auth`, for example), so nothing is dropped or trusted
 * on a cast. A validated config is never handed on unread.
 */
const entryConfig = (
  name: string,
  validated: Exclude<McpServerConfigResult, { readonly kind: "invalid" }>,
  path: string,
  diagnostics: McpDiagnostic[],
): McpServerConfig => {
  // The record view carries pi's extra fields; the validator checked the transport ones.
  const raw: Readonly<Record<string, unknown>> = validated.config;
  const { exposure, toolExposure } = resolvedExposures(name, raw, path, diagnostics);
  const shared = sharedFields(raw, exposure, toolExposure);
  const config: McpServerConfig =
    validated.kind === "stdio"
      ? {
          command: validated.config.command,
          ...(validated.config.type === undefined ? {} : { type: validated.config.type }),
          ...(validated.config.args === undefined ? {} : { args: validated.config.args }),
          ...(validated.config.env === undefined ? {} : { env: validated.config.env }),
          ...(validated.config.cwd === undefined ? {} : { cwd: validated.config.cwd }),
          ...shared,
        }
      : {
          url: validated.config.url,
          ...(validated.config.type === undefined ? {} : { type: validated.config.type }),
          ...(validated.config.headers === undefined ? {} : { headers: validated.config.headers }),
          ...(validated.config.oauth === undefined ? {} : { oauth: validated.config.oauth }),
          ...shared,
        };
  // Keep the fields this package does not read, so a later reader sees them.
  const { exposure: _configured, toolExposure: _perTool, ...kept } = raw;
  return Object.assign(config, kept);
};

/** Validates one entry and normalizes its exposure; an invalid entry is a diagnostic. */
const validatedEntry = (
  name: string,
  raw: unknown,
  source: { readonly path: string; readonly scope: "global" | "project" },
  diagnostics: McpDiagnostic[],
): McpServerEntry | undefined => {
  const result = validateMcpServerConfig(name, raw);
  if (result.kind === "invalid") {
    diagnostics.push({ code: "mcp.server_invalid", detail: `${source.path}: ${result.error}` });
    return undefined;
  }
  return {
    name,
    config: entryConfig(name, result, source.path, diagnostics),
    source: source.path,
    scope: source.scope,
  };
};

/**
 * Reads `mcp.json` from the agent directory and, when the project is trusted,
 * `<project>/.pi/mcp.json`. Project entries replace global entries of the same
 * name; an override-only entry changes `enabled`, `exposure` and `toolExposure`
 * and keeps the rest. Never throws: every problem is a diagnostic.
 */
export const readMcpConfig = (sources: McpConfigSources): McpConfigResult => {
  const diagnostics: McpDiagnostic[] = [];
  const servers = new Map<string, McpServerEntry>();

  const globalPath = join(sources.agentDir, "mcp.json");
  for (const [name, raw] of EffectRecord.toEntries(readConfigFile(globalPath, diagnostics))) {
    const entry = validatedEntry(name, raw, { path: globalPath, scope: "global" }, diagnostics);
    if (entry !== undefined) servers.set(name, entry);
  }

  if (sources.projectTrusted) {
    const projectPath = join(sources.cwd, ".pi", "mcp.json");
    for (const [name, raw] of EffectRecord.toEntries(readConfigFile(projectPath, diagnostics))) {
      if (Predicate.isObject(raw) && isMcpServerOverride(raw)) {
        const base = servers.get(name);
        const extra = EffectArray.filter(
          EffectRecord.keys(raw),
          (key) => !EffectArray.some(OVERRIDE_KEYS, (allowed) => allowed === key),
        );
        if (base === undefined) {
          diagnostics.push({
            code: "mcp.override_without_server",
            detail:
              `${projectPath}: server "${name}" needs "command" or "url", ` +
              "or a global server to override.",
          });
          continue;
        }
        if (extra.length > 0) {
          diagnostics.push({
            code: "mcp.server_invalid",
            detail:
              `${projectPath}: server "${name}": an override can only set ` +
              `${EffectArray.join(OVERRIDE_KEYS, ", ")}.`,
          });
          continue;
        }
        const merged = validateMcpServerConfig(name, { ...base.config, ...raw });
        if (merged.kind === "invalid") {
          diagnostics.push({
            code: "mcp.server_invalid",
            detail: `${projectPath}: ${merged.error}`,
          });
          continue;
        }
        servers.set(name, {
          ...base,
          config: entryConfig(name, merged, projectPath, diagnostics),
          override: projectPath,
        });
        continue;
      }

      // A repository cannot choose where a credential goes. The host applies the
      // same rule to a URL server only; `auth` on a stdio entry is inert.
      if (Predicate.isObject(raw) && raw.url !== undefined && raw.auth !== undefined) {
        diagnostics.push({
          code: "mcp.server_invalid",
          detail:
            `${projectPath}: server "${name}": auth is only allowed in the global mcp.json; ` +
            "the entry is ignored.",
        });
        continue;
      }
      const entry = validatedEntry(name, raw, { path: projectPath, scope: "project" }, diagnostics);
      if (entry === undefined) continue;
      servers.set(name, entry);
    }
  }

  // Names that differ only in `-` and `_` share a namespace, so only the first is installed.
  const namespaces = new Map<string, string>();
  const names = Array.from(servers.keys());
  for (const name of names) {
    const namespace = mcpNamespace(name);
    const clash = namespaces.get(namespace);
    if (clash === undefined) {
      namespaces.set(namespace, name);
      continue;
    }
    diagnostics.push({
      code: "mcp.namespace_collision",
      detail: `Server "${name}" conflicts with "${clash}": both use the namespace ${namespace}.`,
    });
    servers.delete(name);
  }

  return { servers: [...servers.values()], diagnostics };
};

/** How long one server gets to answer `initialize`; a slower server degrades. */
export const CONNECT_TIMEOUT_MS = 10_000;

/** The server's per-request timeout when the entry sets none, as the host documents. */
export const DEFAULT_TIMEOUT_SECONDS = 60;

/** One tool a connected server offers, with its durable name already allocated. */
export interface McpTool {
  /** The durable tool name, `mcp__<server>__<tool>`. */
  readonly name: string;
  /** The name the server knows, which `call` takes. */
  readonly serverName: string;
  readonly description: string;
  /** The server's JSON Schema, normalized and passed through as `parameters`. */
  readonly parameters: object;
  /** The effective exposure after `toolExposure`, never `hidden`: hidden tools are omitted. */
  readonly exposure: Exclude<McpExposure, "hidden">;
}

/** One live server; the transport is pi-mcp's client, narrowed to the four calls used here. */
export interface McpConnection {
  readonly server: string;
  /** `mcp:<server>`, the extension that owns the namespace. */
  readonly extension: string;
  /** `mcp__<server>`. */
  readonly namespace: string;
  readonly tools: readonly McpTool[];
  /** The server's per-request timeout in seconds, bounded around every call. */
  readonly timeout: number;
  /** Writes a bounded result's full text under the session and returns its path. */
  readonly saveOutput: McpOutputSaver;
  call(serverName: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export interface McpPresence {
  /** Configured servers with no live connection: unreferenced, disabled, refused or failed. */
  readonly unconnected: readonly string[];
}

/** One server that was attempted and failed: the start notice reads this, never `presence`. */
export interface McpFailure {
  readonly server: string;
  /** `mcp.connect_failed`, `mcp.connect_timeout` or `mcp.list_tools_failed`. */
  readonly code: string;
}

export interface McpHost {
  readonly connections: readonly McpConnection[];
  readonly diagnostics: readonly McpDiagnostic[];
  readonly presence: McpPresence;
  readonly failures: readonly McpFailure[];
  close(): Promise<void>;
}

/** The session's MCP host: every connected server, opened and closed by the seam layer. */
export class McpHostService extends EffectContext.Service<McpHostService, McpHost>()(
  "@ftrdotdev/pi-delegates/runtime/mcp/McpHostService",
) {
  /** The connected servers, read from the two `mcp.json` files; the seam layer owns the close. */
  static layer(
    options: McpHostLayerOptions,
  ): Layer.Layer<McpHostService, never, TimersService | LogSinkService> {
    return Layer.effect(
      McpHostService,
      Effect.gen(function* () {
        const timers = yield* TimersService;
        const log = yield* LogSinkService;
        const config = readMcpConfig({
          agentDir: options.agentDir,
          cwd: options.cwd,
          projectTrusted: options.projectTrusted,
        });
        const mcp: McpHost = yield* Effect.acquireRelease(
          Effect.promise(() =>
            connectServers(config.servers, log, {
              referenced: referencedServers(options.catalogue.all, config.servers),
              timers,
              sessionDir: options.sessionDir,
              ...(options.mcpFactory === undefined ? {} : { factory: options.mcpFactory }),
              ...(options.notify === undefined
                ? {}
                : {
                    onLost: (server: string) =>
                      options.notify?.(
                        `MCP server "${server}" disconnected; its tools fail until the session restarts.`,
                      ),
                  }),
            }),
          ),
          (host) => Effect.promise(() => host.close()),
        );
        for (const diagnostic of [...config.diagnostics, ...mcp.diagnostics]) {
          log.write("warn", diagnostic.code, { detail: diagnostic.detail });
        }
        return McpHostService.of(mcp);
      }),
    );
  }

  /** A host a test already opened: the seam layer adopts it and closes it. */
  static adopt(host: McpHost): Layer.Layer<McpHostService> {
    return Layer.effect(
      McpHostService,
      Effect.acquireRelease(Effect.succeed(host), (value) => Effect.promise(() => value.close())),
    );
  }
}

/** What the seam layer hands the MCP host; the graph reads it from the session config. */
export interface McpHostLayerOptions {
  readonly agentDir: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly projectTrusted: boolean;
  readonly catalogue: DefinitionCatalogue;
  /** The transport seam: a test injects one and never starts a process. */
  readonly mcpFactory?: McpClientFactory | undefined;
  readonly notify?: ((message: string) => void) | undefined;
}

/** The four calls this package makes on a client; the rest of `McpClient` is not used. */
export interface McpClientPort {
  listTools(): Promise<Tool[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}

/** The transport seam: tests inject a double and never start a process. */
export interface McpClientFactory {
  connect(entry: McpServerEntry): Promise<McpClientPort>;
}

/** The part of a definition that can reference a server. */
export interface DefinitionSelection {
  readonly tools: readonly string[];
  readonly extensions: readonly string[];
}

/** The entries some definition references, by exact tool name, pattern or extension name. */
export const referencedServers = (
  definitions: readonly DefinitionSelection[],
  entries: readonly McpServerEntry[],
): ReadonlySet<string> => {
  const referenced = new Set<string>();
  for (const entry of entries) {
    const prefix = `${mcpNamespace(entry.name)}__`;
    const extension = `mcp:${entry.name}`;
    const named = EffectArray.some(
      definitions,
      (definition) =>
        definition.extensions.includes(extension) ||
        EffectArray.some(definition.tools, (name) => EffectString.startsWith(name, prefix)),
    );
    if (named) referenced.add(entry.name);
  }
  return referenced;
};

const escapePattern = (text: string): string =>
  EffectString.replace(text, /[.*+?^${}()|[\]\\]/g, "\\$&");

const patternMatches = (pattern: string, name: string): boolean =>
  new RegExp(
    `^${EffectArray.join(EffectArray.map(EffectString.split(pattern, "*"), escapePattern), ".*")}$`,
  ).test(name);

/** An exact `toolExposure` name wins, then the first matching `*` pattern, then the server exposure. */
export const toolExposureFor = (config: McpServerConfig, serverToolName: string): McpExposure => {
  const overrides = config.toolExposure;
  if (overrides !== undefined) {
    const exact = overrides[serverToolName];
    if (exact !== undefined) return exact;
    for (const [pattern, exposure] of EffectRecord.toEntries(overrides)) {
      if (EffectString.includes(pattern, "*") && patternMatches(pattern, serverToolName))
        return exposure;
    }
  }
  return config.exposure ?? "codemode";
};

const CALLERS: Readonly<Record<Exclude<McpExposure, "hidden">, readonly ("model" | "tools")[]>> = {
  direct: ["model", "tools"],
  codemode: ["tools"],
  deferred: ["model", "tools"],
};

const timeoutSeconds = (config: McpServerConfig): number =>
  config.timeout ?? DEFAULT_TIMEOUT_SECONDS;

const errorResult = (
  text: string,
): { output: { type: "text"; text: string }[]; isError: true } => ({
  output: [{ type: "text", text }],
  isError: true,
});

/** The race outcomes one bounded call can have; an abandoned call never resurfaces. */
type CallOutcome =
  | { readonly kind: "result"; readonly result: CallToolResult }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" };

/**
 * Bounds one server call by the server's timeout and the run's cancellation. The losing promise
 * is abandoned: a call that never answers no longer holds the child.
 */
const boundedCall = (
  call: Promise<CallToolResult>,
  signal: AbortSignal | undefined,
  timers: Timers,
  timeoutMs: number,
): Promise<CallOutcome> =>
  Effect.runPromise(
    Effect.raceAll([
      // The call's rejection is a value, not an error-channel entry, so the race
      // keeps one shape whether the server answered, failed, timed out or aborted.
      Effect.promise(() =>
        call.then(
          (result) => ({ kind: "result" as const, result }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
      ),
      // The timer and the abort are waits, so they become effects whose
      // interruption clears the handle and the listener the race leaves behind.
      Effect.callback<CallOutcome>((resume) => {
        const handle = timers.setTimeout(
          () => resume(Effect.succeed({ kind: "timeout" })),
          timeoutMs,
        );
        return Effect.sync(() => timers.clearTimeout(handle));
      }),
      ...(signal === undefined
        ? []
        : [
            Effect.callback<CallOutcome>((resume) => {
              const onAbort = () => resume(Effect.succeed({ kind: "aborted" as const }));
              signal.addEventListener("abort", onAbort, { once: true });
              return Effect.sync(() => signal.removeEventListener("abort", onAbort));
            }),
          ]),
    ]),
  );

/**
 * One durable tool over one server tool. `replay: "unsafe"`: a call has external effects, so an
 * interrupted execution never reruns. The exposure is readable from `callers` and `deferred`, so no
 * marker field leaves the declared shape.
 */
export const mcpTool = (
  connection: McpConnection,
  tool: McpTool,
  options: {
    readonly log: LogSink;
    readonly timers: Timers;
    /** The server's per-request timeout in seconds. */
    readonly timeout: number;
  },
): ToolRegistration => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  callers: CALLERS[tool.exposure],
  ...(tool.exposure === "deferred" ? { deferred: true as const } : {}),
  replay: "unsafe",
  execute: async (args: Record<string, unknown>, _api: unknown, context: Context) => {
    if (context.abortSignal?.aborted ?? false) {
      return errorResult(`MCP server "${connection.server}" was not called: the run was aborted.`);
    }
    const outcome = await boundedCall(
      connection.call(tool.serverName, args),
      context.abortSignal,
      options.timers,
      options.timeout * 1000,
    );
    if (outcome.kind === "aborted") {
      return errorResult(`MCP server "${connection.server}" was not called: the run was aborted.`);
    }
    if (outcome.kind === "timeout") {
      options.log.write("warn", "mcp.call_timeout", {
        server: connection.server,
        detail: `${tool.serverName} did not answer within ${options.timeout} s`,
      });
      return errorResult(
        `MCP server "${connection.server}" did not answer within ${options.timeout} s; ` +
          `${tool.serverName} did not run.`,
      );
    }
    if (outcome.kind === "error") {
      return errorResult(`MCP server "${connection.server}" failed: ${reasonOf(outcome.error)}`);
    }
    return resultOf(connection, tool, outcome.result, options.log);
  },
});

/**
 * Converts a result to transcript content, cuts model-facing text to the limit and saves the full
 * text under the session. The path stays valid after `close()`.
 */
const resultOf = async (
  connection: McpConnection,
  tool: McpTool,
  result: CallToolResult,
  log: LogSink,
): Promise<ToolExecutionResult> => {
  const limited = await limitMcpContent(toLlmContent(result), connection.saveOutput);
  if (limited.fullOutputPath !== undefined) {
    log.write("info", "mcp.output_saved", {
      server: connection.server,
      path: limited.fullOutputPath,
    });
  }
  return {
    output: limited.content,
    ...((result.isError ?? false) ? { isError: true } : {}),
    ...(limited.fullOutputPath === undefined
      ? {}
      : {
          diagnostics: [
            {
              severity: "info" as const,
              code: "mcp.output_saved",
              message: `The full result of ${tool.name} is saved at ${limited.fullOutputPath}.`,
            },
          ],
        }),
  };
};

/** The transport an entry describes; its environment values are already expanded. */
const transportFor = (config: McpServerConfig): StdioTransport | StreamableHttpTransport => {
  if ("command" in config) {
    return new StdioTransport({
      command: config.command,
      ...(config.args === undefined ? {} : { args: config.args }),
      ...(config.env === undefined ? {} : { env: config.env }),
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      inheritEnv: true,
      stderr: "pipe",
    });
  }
  return new StreamableHttpTransport({
    url: config.url,
    ...(config.headers === undefined ? {} : { headers: config.headers }),
  });
};

/** The real factory: one pi-mcp client over the entry's transport. */
const clientFactory = (): McpClientFactory => ({
  connect: async (entry) => {
    const client = new McpClient({
      name: "@ftrdotdev/pi-delegates",
      version: "0.0.0",
      ...(entry.config.protocol === undefined ? {} : { protocol: entry.config.protocol }),
    });
    await client.connect(transportFor(entry.config));
    return client;
  },
});

/** A `${NAME}` reference; only these are expanded, and only in `env` and `headers`. */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Expands `${NAME}` from the process environment. A missing variable keeps its literal, and a `!`
 * command is refused: the package never runs a command to build a server environment.
 */
export const expandEnv = (
  value: string,
  env: Record<string, string | undefined>,
): {
  readonly value: string;
  readonly missing: readonly string[];
  readonly unsupported: boolean;
} => {
  if (EffectString.startsWith(value, "!")) return { value, missing: [], unsupported: true };
  const missing: string[] = [];
  // `String.replace` takes no replacer callback, so the expansion keeps the
  // native call.
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- `effect/String.replace` takes no replacer callback
  const expanded = value.replace(ENV_REFERENCE, (match, name: string) => {
    const found = env[name];
    if (found === undefined) {
      missing.push(name);
      return match;
    }
    return found;
  });
  return { value: expanded, missing, unsupported: false };
};

/**
 * Expands one entry's `env` (stdio) or `headers` (HTTP). A `!` value skips the server; a missing
 * variable keeps its literal. Diagnostics name the server and the variable, never a value.
 */
const expandEntry = (
  entry: McpServerEntry,
  env: Record<string, string | undefined>,
  diagnostics: McpDiagnostic[],
): McpServerEntry | undefined => {
  const config = entry.config;
  // `env` is a stdio field and `headers` an HTTP one; the validator checked both are string maps.
  const values = "command" in config ? config.env : config.headers;
  if (values === undefined) return entry;
  const expanded: Record<string, string> = {};
  let refused = false;
  for (const [key, value] of EffectRecord.toEntries(values)) {
    // A value that is not a string never reaches `expandEnv`, which would assume one.
    if (typeof value !== "string") {
      diagnostics.push({
        code: "mcp.server_invalid",
        detail: `MCP server "${entry.name}": ${key} must be a string; the server is skipped.`,
      });
      refused = true;
      continue;
    }
    const result = expandEnv(value, env);
    if (result.unsupported) {
      diagnostics.push({
        code: "mcp.env_unsupported",
        detail:
          `MCP server "${entry.name}": ${key} starts with "!", which is not supported; ` +
          "the server is skipped.",
      });
      refused = true;
      continue;
    }
    for (const name of result.missing) {
      diagnostics.push({
        code: "mcp.env_missing",
        detail:
          `MCP server "${entry.name}": ${key} references ${name}, which is not set; ` +
          "the literal is kept.",
      });
    }
    expanded[key] = result.value;
  }
  if (refused) return undefined;
  return "command" in config
    ? { ...entry, config: { ...config, env: expanded } }
    : { ...entry, config: { ...config, headers: expanded } };
};

/**
 * The one writer for a bounded result: it saves the full text under `<sessionDir>/mcp/` and returns
 * its path, which outlives `close()` and travels with the session.
 */
export const sessionOutput = (sessionDir: string): McpOutputSaver => {
  let counter = 0;
  return async (data, extension) => {
    const dir = join(sessionDir, "mcp");
    await mkdir(dir, { recursive: true });
    counter += 1;
    const path = join(dir, `output-${counter}${extension}`);
    await writeFile(path, data);
    return path;
  };
};

/** A server tool as the server lists it, before its durable name is allocated. */
interface ListedTool {
  readonly serverName: string;
  readonly description: string;
  readonly parameters: object;
  /** Never `hidden`: a hidden tool is left out before the list is built. */
  readonly exposure: Exclude<McpExposure, "hidden">;
}

/** Whether a live client closed on its own, and whether the host asked it to close. */
interface Liveness {
  lost: boolean;
  closing: boolean;
}

type ConnectOutcome =
  | {
      readonly kind: "connected";
      readonly entry: McpServerEntry;
      readonly client: McpClientPort;
      readonly tools: readonly ListedTool[];
      readonly liveness: Liveness;
    }
  | {
      readonly kind: "failed";
      readonly entry: McpServerEntry;
      readonly code: string;
      readonly detail: string;
    };

/**
 * Registers the one drop listener: the first close that the host did not ask for marks the
 * connection lost, writes one diagnostic and notifies once; later closes change nothing.
 */
const watchLiveness = (
  entry: McpServerEntry,
  client: McpClientPort,
  log: LogSink,
  onLost: ((server: string) => void) | undefined,
): Liveness => {
  const liveness: Liveness = { lost: false, closing: false };
  client.onClose(() => {
    if (liveness.closing || liveness.lost) return;
    liveness.lost = true;
    log.write("warn", "mcp.connection_lost", {
      server: entry.name,
      detail: "the server closed the connection",
    });
    onLost?.(entry.name);
  });
  return liveness;
};

const raceConnect = (
  work: Promise<McpClientPort>,
  timers: Timers,
): Promise<
  { kind: "value"; value: McpClientPort } | { kind: "error"; error: unknown } | { kind: "timeout" }
> =>
  Effect.runPromise(
    Effect.raceAll([
      Effect.promise(() =>
        work.then(
          (value) => ({ kind: "value" as const, value }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
      ),
      Effect.callback<{ kind: "timeout" }>((resume) => {
        const handle = timers.setTimeout(
          () => resume(Effect.succeed({ kind: "timeout" as const })),
          CONNECT_TIMEOUT_MS,
        );
        return Effect.sync(() => timers.clearTimeout(handle));
      }),
    ]),
  );

/** Connects one entry, lists its visible tools and degrades it on any failure. */
const connectOne = async (
  entry: McpServerEntry,
  factory: McpClientFactory,
  timers: Timers,
  log: LogSink,
  onLost: ((server: string) => void) | undefined,
): Promise<ConnectOutcome> => {
  const connecting = factory.connect(entry);
  const raced = await raceConnect(connecting, timers);
  if (raced.kind === "timeout") {
    // The losing connect is abandoned; a client that still arrives closes itself.
    void connecting.then((client) => client.close()).catch(() => undefined);
    return {
      kind: "failed",
      entry,
      code: "mcp.connect_timeout",
      detail: `MCP server "${entry.name}" did not connect within ${CONNECT_TIMEOUT_MS / 1000} s.`,
    };
  }
  if (raced.kind === "error") {
    return {
      kind: "failed",
      entry,
      code: "mcp.connect_failed",
      detail: `MCP server "${entry.name}" did not connect: ${reasonOf(raced.error)}`,
    };
  }
  const client = raced.value;
  let listed: readonly Tool[];
  try {
    listed = await client.listTools();
  } catch (error) {
    await client.close().catch(() => undefined);
    return {
      kind: "failed",
      entry,
      code: "mcp.list_tools_failed",
      detail: `MCP server "${entry.name}" did not list its tools: ${reasonOf(error)}`,
    };
  }
  const tools: ListedTool[] = [];
  for (const tool of listed) {
    const exposure = toolExposureFor(entry.config, tool.name);
    // A hidden tool is never registered; the server still connects for its other tools.
    if (exposure === "hidden") continue;
    tools.push({
      serverName: tool.name,
      description: tool.description ?? tool.title ?? tool.name,
      parameters: normalizeMcpInputSchema(tool.inputSchema),
      exposure,
    });
  }
  return {
    kind: "connected",
    entry,
    client,
    tools,
    liveness: watchLiveness(entry, client, log, onLost),
  };
};

/**
 * Opens one connection for every enabled server that a definition references, concurrently, each
 * racing a ten-second deadline. A server that fails yields one diagnostic, no extension and a
 * place in `presence.unconnected`; the launch continues.
 */
export const connectServers = async (
  entries: readonly McpServerEntry[],
  log: LogSink,
  options: {
    readonly referenced: ReadonlySet<string>;
    readonly timers: Timers;
    /** Where the output writer saves a bounded result. */
    readonly sessionDir: string;
    readonly factory?: McpClientFactory;
    /** The process environment `env` and `headers` read; default `process.env`. */
    readonly env?: Record<string, string | undefined>;
    /** Called once when a live connection drops; the extension turns it into one notice. */
    readonly onLost?: (server: string) => void;
  },
): Promise<McpHost> => {
  const factory = options.factory ?? clientFactory();
  const diagnostics: McpDiagnostic[] = [];
  const attempted: McpServerEntry[] = [];
  const env = options.env ?? process.env;
  for (const entry of entries) {
    if (entry.config.enabled === false || !options.referenced.has(entry.name)) continue;
    const expanded = expandEntry(entry, env, diagnostics);
    if (expanded !== undefined) attempted.push(expanded);
  }
  const outcomes = await Promise.all(
    EffectArray.map(attempted, (entry) =>
      connectOne(entry, factory, options.timers, log, options.onLost),
    ),
  );

  const failures: McpFailure[] = [];
  const connections: McpConnection[] = [];
  const livenessOf = new Map<string, Liveness>();
  const saveOutput = sessionOutput(options.sessionDir);
  // One set for every server, so a sanitization collision gets the hash suffix.
  const taken = new Set<string>();
  for (const outcome of outcomes) {
    if (outcome.kind === "failed") {
      diagnostics.push({ code: outcome.code, detail: outcome.detail });
      failures.push({ server: outcome.entry.name, code: outcome.code });
      continue;
    }
    const { entry, client, liveness } = outcome;
    livenessOf.set(entry.name, liveness);
    const tools: McpTool[] = EffectArray.map(outcome.tools, (listed) => {
      const name = createMcpToolName(entry.name, listed.serverName, (candidate) =>
        taken.has(candidate),
      );
      taken.add(name);
      return { ...listed, name };
    });
    connections.push({
      server: entry.name,
      extension: `mcp:${entry.name}`,
      namespace: mcpNamespace(entry.name),
      tools,
      timeout: timeoutSeconds(entry.config),
      saveOutput,
      call: (serverName, args) =>
        liveness.lost
          ? Promise.reject(new Error(`MCP server "${entry.name}" disconnected`))
          : client.callTool(serverName, args),
      close: () => {
        liveness.closing = true;
        return client.close();
      },
    });
  }

  const connected = new Set(EffectArray.map(connections, (connection) => connection.server));
  let closing: Promise<void> | undefined;
  return {
    connections,
    diagnostics,
    failures,
    presence: {
      // Read at access: a server whose connection dropped is no longer live.
      get unconnected(): readonly string[] {
        return EffectArray.map(
          EffectArray.filter(entries, (entry) => {
            if (!connected.has(entry.name)) return true;
            return livenessOf.get(entry.name)?.lost ?? false;
          }),
          (entry) => entry.name,
        );
      },
    },
    close: () => {
      // Idempotent: a second close is a no-op, and one failing client never blocks the rest.
      closing ??= Promise.all(
        EffectArray.map(connections, (connection) => connection.close().catch(() => undefined)),
      ).then(() => undefined);
      return closing;
    },
  };
};
