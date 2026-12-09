/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { McpExposure, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { AgentDoc, type ToolRegistration } from "@earendil-works/pi-durable";
import type { CallToolResult, Tool } from "@earendil-works/pi-mcp";
import { MCP_OUTPUT_MAX_BYTES } from "@earendil-works/pi-mcp";
import { Array as EffectArray, Effect, Schema, String as EffectString, Option } from "effect";
import { assert, it } from "@effect/vitest";
import { jsonText, jsonValue } from "@ftrdotdev/pi-test-kit";
import { rejects } from "../../test-support/assertions.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import { join, makeDir, makeTempDir, readText, writeText } from "../../test-support/platform.ts";
import { waitFor } from "../../test-support/wait.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { createCatalogue, type AgentDefinition } from "../domain/definitions.ts";
import type { AdmissionHost } from "../domain/orchestration/admission.ts";
import type { HostDefaults } from "../domain/orchestration/launch.ts";
import { launch } from "../domain/orchestration/launch.ts";
import { refusingSandbox } from "../domain/orchestration/workflow.ts";
import { resolverFor, RunIndexDoc } from "../domain/run-records.ts";
import { bindToolkit, ToolkitUnresolved, type ToolkitResolver } from "../domain/toolkit.ts";
import { viewRun, viewSession } from "../domain/view.ts";
import { createDelegatesExtension } from "../extension/entry.ts";
import { createDelegatesRegistry } from "./extensions.ts";
import type { LogFields, LogLevel, LogSink } from "./log.ts";
import { nullLogSink } from "./log.ts";
import {
  connectServers,
  readMcpConfig,
  type McpClientFactory,
  type McpClientPort,
  type McpHost,
} from "./mcp.ts";
import { HostModelAdapter } from "./models.ts";
import { storePathFor, type SessionIdentity, type SessionRuntime } from "./session.ts";
import { openReadOnlyRuntime } from "../layers.ts";
import { systemTimers, type Timers } from "./clock.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";

/** A workspace with an agent directory and a project directory, both under one temp root. */
const tempWorkspace = async (options: {
  readonly global?: unknown;
  readonly project?: unknown;
  readonly projectTrusted?: boolean;
}): Promise<{
  readonly agentDir: string;
  readonly cwd: string;
  readonly projectPath: string;
  readonly read: (projectTrusted?: boolean) => ReturnType<typeof readMcpConfig>;
}> => {
  const root = await makeTempDir("delegates-mcp-");
  const agentDir = join(root, "agent");
  const cwd = join(root, "repo");
  await makeDir(agentDir);
  await makeDir(cwd);
  const projectPath = join(cwd, ".pi", "mcp.json");
  if (options.global !== undefined) {
    await writeText(join(agentDir, "mcp.json"), textOf(options.global));
  }
  if (options.project !== undefined) {
    await makeDir(join(cwd, ".pi"));
    await writeText(projectPath, textOf(options.project));
  }
  return {
    agentDir,
    cwd,
    projectPath,
    read: (projectTrusted = options.projectTrusted ?? false) =>
      readMcpConfig({ agentDir, cwd, projectTrusted }),
  };
};

/** A string is written as raw file text, so a malformed file needs no special case. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : jsonText(value));

const codes = (result: ReturnType<typeof readMcpConfig>): readonly string[] =>
  EffectArray.map(result.diagnostics, (diagnostic) => diagnostic.code);

it("a global entry is read and validated", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "node", args: ["server.js"] } } },
  });
  const result = workspace.read();
  assert.strictEqual(result.servers.length, 1);
  const entry = result.servers[0]!;
  assert.strictEqual(entry.name, "demo");
  assert.strictEqual(entry.scope, "global");
  assert.strictEqual((entry.config as { command?: string }).command, "node");
  assert.deepStrictEqual(result.diagnostics, []);
});

it("a project entry replaces a global entry of the same name", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "a" } } },
    project: { mcpServers: { demo: { command: "b" } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.strictEqual(result.servers.length, 1);
  const entry = result.servers[0]!;
  assert.strictEqual((entry.config as { command?: string }).command, "b");
  assert.strictEqual(entry.scope, "project");
});

it("an override-only entry keeps the global config", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "a" } } },
    project: { mcpServers: { demo: { enabled: false } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.strictEqual(result.servers.length, 1);
  const entry = result.servers[0]!;
  assert.strictEqual((entry.config as { enabled?: boolean }).enabled, false);
  assert.strictEqual((entry.config as { command?: string }).command, "a");
  assert.strictEqual(entry.override, workspace.projectPath);
});

it("the project file is ignored without trust", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "a" } } },
    project: { mcpServers: { demo: { enabled: false } } },
  });
  const result = workspace.read(false);
  assert.strictEqual(result.servers.length, 1);
  assert.notStrictEqual((result.servers[0]!.config as { enabled?: boolean }).enabled, false);
});

it("a malformed file is a diagnostic, not a throw", async () => {
  const truncated = await tempWorkspace({ global: '{"mcpServers": ' });
  const first = truncated.read();
  assert.deepStrictEqual(first.servers, []);
  assert.deepStrictEqual(codes(first), ["mcp.config_invalid"]);

  const mixed = await tempWorkspace({
    global: {
      mcpServers: {
        good: { command: "a" },
        bad: { args: ["no command and no url"] },
      },
    },
  });
  const second = mixed.read();
  assert.deepStrictEqual(
    EffectArray.map(second.servers, (entry) => entry.name),
    ["good"],
  );
  assert.deepStrictEqual(codes(second), ["mcp.server_invalid"]);
});

it("a disabled server is kept with enabled false", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "node", enabled: false } } },
  });
  const result = workspace.read();
  assert.strictEqual(result.servers.length, 1);
  assert.strictEqual((result.servers[0]!.config as { enabled?: boolean }).enabled, false);
});

it("a disabled server writes no diagnostic", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "node", enabled: false } } },
  });
  assert.deepStrictEqual(workspace.read().diagnostics, []);
});

it("two servers that share a namespace are diagnosed", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { "a-b": { command: "a" }, a_b: { command: "b" } } },
  });
  const result = workspace.read();
  assert.deepStrictEqual(codes(result), ["mcp.namespace_collision"]);
  assert.deepStrictEqual(
    EffectArray.map(result.servers, (entry) => entry.name),
    ["a-b"],
  );
  const detail = result.diagnostics[0]!.detail;
  assert.ok(EffectString.includes(detail, "a-b"), detail);
  assert.ok(EffectString.includes(detail, "a_b"), detail);
});

it("an override with an extra key is refused and the global entry stands", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "a" } } },
    project: { mcpServers: { demo: { enabled: false, headers: { A: "b" } } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.deepStrictEqual(codes(result), ["mcp.server_invalid"]);
  const entry = result.servers[0]!;
  assert.strictEqual((entry.config as { command?: string }).command, "a");
  assert.notStrictEqual((entry.config as { enabled?: boolean }).enabled, false);
});

it("a project entry with auth is refused", async () => {
  const workspace = await tempWorkspace({
    project: {
      mcpServers: { docs: { url: "https://example.test/mcp", auth: { provider: "x" } } },
    },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.deepStrictEqual(result.servers, []);
  assert.deepStrictEqual(codes(result), ["mcp.server_invalid"]);
  assert.ok(
    EffectString.includes(result.diagnostics[0]!.detail, "auth"),
    result.diagnostics[0]!.detail,
  );
});

it("a project stdio entry may set auth, which no transport reads", async () => {
  const workspace = await tempWorkspace({
    project: { mcpServers: { local: { command: "node", auth: { provider: "x" } } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  // The host refuses auth only beside `url`; a stdio entry keeps the inert field.
  assert.deepStrictEqual(codes(result), []);
  assert.deepStrictEqual(
    EffectArray.map(result.servers, (entry) => entry.name),
    ["local"],
  );
});

it("a project override without a global server is refused", async () => {
  const workspace = await tempWorkspace({
    project: { mcpServers: { demo: { enabled: false } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.deepStrictEqual(result.servers, []);
  assert.deepStrictEqual(codes(result), ["mcp.override_without_server"]);
});

it("a malformed container is a diagnostic", async () => {
  const shapes = await tempWorkspace({ global: { mcpServers: [] } });
  const first = shapes.read();
  assert.deepStrictEqual(first.servers, []);
  assert.deepStrictEqual(codes(first), ["mcp.config_invalid"]);

  const toggle = await tempWorkspace({ global: { autoEnableCodemode: "yes" } });
  const second = toggle.read();
  assert.deepStrictEqual(second.servers, []);
  assert.deepStrictEqual(codes(second), ["mcp.config_invalid"]);
  assert.ok(EffectString.includes(second.diagnostics[0]!.detail, "autoEnableCodemode"));

  const nullToggle = await tempWorkspace({ global: { autoEnableCodemode: null } });
  assert.deepStrictEqual(codes(nullToggle.read()), ["mcp.config_invalid"]);
});

it("a malformed entry never throws", async () => {
  const workspace = await tempWorkspace({
    global: {
      mcpServers: {
        text: "not an object",
        list: ["a"],
        empty: null,
        number: 3,
        good: { command: "node" },
      },
    },
  });
  const result = workspace.read();
  assert.deepStrictEqual(
    EffectArray.map(result.servers, (entry) => entry.name),
    ["good"],
  );
  assert.deepStrictEqual(codes(result), Array<string>(4).fill("mcp.server_invalid"));
});

it("a malformed exposure value is refused without throwing", async () => {
  const workspace = await tempWorkspace({
    global: {
      mcpServers: {
        numberExposure: { command: "node", exposure: 42 },
        listToolExposure: { command: "node", toolExposure: ["echo"] },
        mixedToolExposure: { command: "node", toolExposure: { echo: 7, add: null, ok: "direct" } },
      },
    },
  });
  const result = workspace.read();
  const byName = new Map(EffectArray.map(result.servers, (entry) => [entry.name, entry.config]));
  assert.strictEqual(byName.get("numberExposure")?.exposure, "codemode");
  assert.strictEqual(byName.get("listToolExposure")?.toolExposure, undefined);
  assert.deepStrictEqual(byName.get("mixedToolExposure")?.toolExposure, { ok: "direct" });
  assert.ok(
    EffectArray.every(result.diagnostics, (diagnostic) => diagnostic.code === "mcp.server_invalid"),
  );
  // One for the number, one for the array, and one per bad tool value.
  assert.strictEqual(result.diagnostics.length, 4);
});

it("a non-string env value is a diagnostic", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "node", env: { TOKEN: 5 } } } },
  });
  const result = workspace.read();
  assert.deepStrictEqual(result.servers, []);
  assert.deepStrictEqual(codes(result), ["mcp.server_invalid"]);
});

it("a merged override is re-validated", async () => {
  const workspace = await tempWorkspace({
    global: { mcpServers: { demo: { command: "a" } } },
    project: { mcpServers: { demo: { enabled: "yes" } } },
    projectTrusted: true,
  });
  const result = workspace.read();
  assert.deepStrictEqual(codes(result), ["mcp.server_invalid"]);
  assert.strictEqual(result.servers[0]!.name, "demo");
  assert.strictEqual((result.servers[0]!.config as { enabled?: unknown }).enabled, undefined);
});

it("a missing mcpServers key is empty", async () => {
  const workspace = await tempWorkspace({ global: {} });
  const result = workspace.read();
  assert.deepStrictEqual(result.servers, []);
  assert.deepStrictEqual(result.diagnostics, []);
});

it("an exposure value is normalized", async () => {
  const workspace = await tempWorkspace({
    global: {
      mcpServers: {
        alias: { command: "a", exposure: "codemode-deferred" },
        plain: { command: "b" },
        bad: { command: "c", exposure: "hiddenn" },
        tools: {
          command: "d",
          toolExposure: { echo: "codemode-deferred", add: "hiddenn" },
        },
      },
    },
  });
  const result = workspace.read();
  const byName = new Map(EffectArray.map(result.servers, (entry) => [entry.name, entry.config]));
  assert.strictEqual((byName.get("alias") as { exposure?: string }).exposure, "deferred");
  assert.strictEqual((byName.get("plain") as { exposure?: string }).exposure, "codemode");
  const tools = byName.get("tools") as { toolExposure?: Record<string, string> };
  assert.deepStrictEqual(tools.toolExposure, { echo: "deferred" });
  assert.deepStrictEqual(codes(result), ["mcp.server_invalid", "mcp.server_invalid"]);
  const details = EffectArray.join(
    EffectArray.map(result.diagnostics, (diagnostic) => diagnostic.detail),
    " ",
  );
  assert.ok(EffectString.includes(details, "hiddenn"), details);
  assert.ok(EffectString.includes(details, "toolExposure"), details);
  assert.ok(EffectString.includes(details, "add"), details);
});

interface FakeClient {
  readonly client: McpClientPort;
  readonly closed: () => number;
  readonly closeListeners: (() => void)[];
}

const fakeClient = (
  options: {
    readonly tools?: readonly Tool[];
    readonly callTool?: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
    readonly listTools?: () => Promise<Tool[]>;
  } = {},
): FakeClient => {
  let closed = 0;
  const closeListeners: (() => void)[] = [];
  const client = {
    listTools: options.listTools ?? (async () => [...(options.tools ?? [])]),
    callTool:
      options.callTool ?? (async () => ({ content: [{ type: "text" as const, text: "hi" }] })),
    onClose: (listener: () => void) => {
      closeListeners.push(listener);
      return () => {};
    },
    close: async () => {
      closed += 1;
    },
  };
  return { client, closed: () => closed, closeListeners };
};

const fakeFactory = (
  make: (name: string) => Promise<McpClientPort>,
): {
  readonly factory: McpClientFactory;
  readonly asked: string[];
  readonly entries: McpServerEntry[];
} => {
  const asked: string[] = [];
  const entries: McpServerEntry[] = [];
  return {
    asked,
    entries,
    factory: {
      connect: async (entry) => {
        asked.push(entry.name);
        entries.push(entry);
        return make(entry.name);
      },
    },
  };
};

/** The fields a test entry sets, in pi's own types; the transport fields stay per helper. */
type EntryFields = {
  readonly enabled?: boolean;
  readonly exposure?: McpExposure;
  readonly toolExposure?: Record<string, McpExposure>;
  readonly timeout?: number;
};

const entryOf = (
  name: string,
  config: EntryFields & { readonly env?: Record<string, string> } = {},
): McpServerEntry => ({
  name,
  config: { command: "node", ...config },
  source: "/tmp/mcp.json",
  scope: "global",
});

const httpEntryOf = (
  name: string,
  config: EntryFields & { readonly headers?: Record<string, string> } = {},
): McpServerEntry => ({
  name,
  config: { url: "https://example.test/mcp", ...config },
  source: "/tmp/mcp.json",
  scope: "global",
});

const hostFor = async (
  entries: readonly McpServerEntry[],
  options: {
    readonly factory?: McpClientFactory;
    readonly timers?: Timers;
    readonly log?: LogSink;
    readonly referenced?: ReadonlySet<string>;
    readonly env?: Record<string, string | undefined>;
    readonly onLost?: (server: string) => void;
    readonly sessionDir?: string;
  } = {},
): Promise<McpHost> => {
  const sessionDir = options.sessionDir ?? (await makeTempDir("delegates-mcp-"));
  return connectServers(entries, options.log ?? nullLogSink, {
    referenced: options.referenced ?? new Set(EffectArray.map(entries, (entry) => entry.name)),
    timers: options.timers ?? systemTimers,
    sessionDir,
    ...(options.factory === undefined ? {} : { factory: options.factory }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.onLost === undefined ? {} : { onLost: options.onLost }),
  });
};

const registryFor = (
  mcp: McpHost,
  options: { readonly log?: LogSink; readonly timers?: Timers } = {},
) =>
  createDelegatesRegistry({
    admission,
    skills,
    sandbox: refusingSandbox(),
    mcp,
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
  });

const toolIn = (
  mcp: McpHost,
  name: string,
  options: { readonly log?: LogSink; readonly timers?: Timers } = {},
): ToolRegistration => {
  const found = Option.getOrUndefined(
    EffectArray.findFirst(
      registryFor(mcp, options).registry.snapshot().tools(),
      (entry) => entry.tool.name === name,
    ),
  );
  assert.ok(found !== undefined, `tool ${name} is not installed`);
  return found.tool;
};

const outputText = (result: {
  readonly output?: readonly { readonly type: string; readonly text?: string }[];
}): string =>
  EffectArray.join(
    EffectArray.map(result.output ?? [], (item) => item.text ?? ""),
    "",
  );

const skills: SkillsCatalogue["Service"] = {
  all: () => [],
  find: () => undefined,
  resolve: () => [],
  render: () => "",
  diagnostics: Effect.succeed([]),
  reload: Effect.succeed([]),
};

const admission: AdmissionHost = {
  inspect: () => Promise.reject(new Error("the install must not inspect the harness")),
  caps: () => ({ laneCap: 1, sessionCeiling: 1 }),
  pollMs: 10,
};

/** A timer source this test fires by hand, so no test waits ten seconds. */
const manualTimers = (): {
  readonly timers: Timers;
  readonly fire: () => void;
  readonly pending: () => number;
} => {
  const armed = new Map<number, () => void>();
  let next = 1;
  return {
    timers: {
      setTimeout: (callback) => {
        const handle = next++;
        armed.set(handle, callback);
        return handle;
      },
      clearTimeout: (handle) => {
        armed.delete(handle as number);
      },
    },
    fire: () => {
      for (const [handle, callback] of Array.from(armed.entries())) {
        armed.delete(handle);
        callback();
      }
    },
    pending: () => armed.size,
  };
};

const recordingSink = (): {
  readonly sink: LogSink;
  readonly entries: { level: LogLevel; code: string; fields: LogFields }[];
} => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  return {
    entries,
    sink: {
      write: (level, code, fields = {}) => {
        entries.push({ level, code, fields });
      },
    },
  };
};

it("a connected server's tools are registered under its namespace", async () => {
  const fake = fakeClient({
    tools: [{ name: "echo", description: "Echoes text", inputSchema: {} }],
  });
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const snapshot = registryFor(host).registry.snapshot();
    const extension = snapshot.extension("mcp:demo");
    assert.ok(extension !== undefined);
    assert.strictEqual(extension.namespace?.name, "mcp__demo");
    const tool = Option.getOrUndefined(
      EffectArray.findFirst(snapshot.tools(), (entry) => entry.tool.name === "mcp__demo__echo"),
    )?.tool;
    assert.ok(tool !== undefined);
    // MCP servers may omit `type` and `properties`; the harness validates against both.
    const parameters = tool.parameters as { readonly type?: string; readonly properties?: unknown };
    assert.strictEqual(parameters.type, "object");
    assert.deepStrictEqual(parameters.properties, {});
  } finally {
    await host.close();
  }
});

it("a tool call returns the server's text", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const result = await toolIn(host, "mcp__demo__echo").execute(
      { text: "hi" },
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.notStrictEqual(result.isError, true);
    assert.deepStrictEqual(result.output, [{ type: "text", text: "hi" }]);
  } finally {
    await host.close();
  }
});

it("a server that cannot connect degrades", async () => {
  const factory = fakeFactory(async () => {
    throw new Error("spawn ENOENT");
  }).factory;
  const host = await hostFor([entryOf("demo")], { factory });
  try {
    assert.deepStrictEqual(host.connections, []);
    assert.deepStrictEqual(host.presence.unconnected, ["demo"]);
    assert.deepStrictEqual(host.failures, [{ server: "demo", code: "mcp.connect_failed" }]);
    assert.strictEqual(host.diagnostics.length, 1);
    assert.strictEqual(host.diagnostics[0]?.code, "mcp.connect_failed");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(host.diagnostics[0]?.detail.includes("demo"), host.diagnostics[0]?.detail);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(host.diagnostics[0]?.detail.includes("spawn ENOENT"), host.diagnostics[0]?.detail);
  } finally {
    await host.close();
  }
});

it("a server that cannot list its tools degrades", async () => {
  const fake = fakeClient({ listTools: () => Promise.reject(new Error("tools/list refused")) });
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    assert.deepStrictEqual(host.connections, []);
    assert.deepStrictEqual(host.failures, [{ server: "demo", code: "mcp.list_tools_failed" }]);
    assert.strictEqual(host.diagnostics[0]?.code, "mcp.list_tools_failed");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(host.diagnostics[0]?.detail.includes("tools/list refused"));
    // The client is closed, so a server whose tools cannot be listed keeps no process.
    assert.strictEqual(fake.closed(), 1);
  } finally {
    await host.close();
  }
});

it("a disabled server connects nothing", async () => {
  const fake = fakeClient();
  const { factory, asked } = fakeFactory(async () => fake.client);
  const host = await hostFor([entryOf("demo", { enabled: false })], { factory });
  try {
    assert.deepStrictEqual(asked, []);
    assert.deepStrictEqual(host.diagnostics, []);
    assert.deepStrictEqual(host.failures, []);
  } finally {
    await host.close();
  }
});

it("close closes every connection", async () => {
  const first = fakeClient();
  const second = fakeClient();
  const host = await hostFor([entryOf("a"), entryOf("b")], {
    factory: fakeFactory(async (name) => (name === "a" ? first.client : second.client)).factory,
  });
  await host.close();
  assert.strictEqual(first.closed(), 1);
  assert.strictEqual(second.closed(), 1);
  await host.close();
  assert.strictEqual(first.closed(), 1);
});

it("a connect that never answers degrades after 10 s", async () => {
  const timers = manualTimers();
  const hanging = new Promise<McpClientPort>(() => {});
  const host = hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => hanging).factory,
    timers: timers.timers,
  });
  await waitFor(() => timers.pending() === 1, "the connect deadline is armed");
  timers.fire();
  const connected = await host;
  assert.deepStrictEqual(connected.connections, []);
  assert.deepStrictEqual(connected.failures, [{ server: "demo", code: "mcp.connect_timeout" }]);
  assert.strictEqual(connected.diagnostics[0]?.code, "mcp.connect_timeout");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(connected.diagnostics[0]?.detail.includes("demo"));
  assert.strictEqual(timers.pending(), 0);
});

it("a toolExposure entry overrides the server exposure", async () => {
  const fake = fakeClient({
    tools: [
      { name: "echo", inputSchema: {} },
      { name: "add", inputSchema: {} },
      { name: "secret", inputSchema: {} },
    ],
  });
  const host = await hostFor(
    [entryOf("demo", { exposure: "hidden", toolExposure: { echo: "direct", add: "codemode" } })],
    { factory: fakeFactory(async () => fake.client).factory },
  );
  try {
    assert.strictEqual(host.connections.length, 1);
    const snapshot = registryFor(host).registry.snapshot();
    const tools = snapshot.tools();
    const callers = (name: string) =>
      Option.getOrUndefined(EffectArray.findFirst(tools, (entry) => entry.tool.name === name))?.tool
        .callers;
    assert.deepStrictEqual(callers("mcp__demo__echo"), ["model", "tools"]);
    assert.deepStrictEqual(callers("mcp__demo__add"), ["tools"]);
    assert.ok(!EffectArray.some(tools, (entry) => entry.tool.name === "mcp__demo__secret"));
  } finally {
    await host.close();
  }
});

it("a pattern toolExposure applies only after an exact name misses", async () => {
  const fake = fakeClient({
    tools: [
      { name: "echo", inputSchema: {} },
      { name: "echoes", inputSchema: {} },
    ],
  });
  const host = await hostFor(
    [entryOf("demo", { toolExposure: { "ec*": "deferred", echo: "direct" } })],
    {
      factory: fakeFactory(async () => fake.client).factory,
    },
  );
  try {
    const tools = registryFor(host).registry.snapshot().tools();
    const exact = Option.getOrUndefined(
      EffectArray.findFirst(tools, (entry) => entry.tool.name === "mcp__demo__echo"),
    )?.tool;
    const pattern = Option.getOrUndefined(
      EffectArray.findFirst(tools, (entry) => entry.tool.name === "mcp__demo__echoes"),
    )?.tool;
    assert.deepStrictEqual(exact?.callers, ["model", "tools"]);
    assert.strictEqual(exact?.deferred, undefined);
    assert.deepStrictEqual(pattern?.callers, ["model", "tools"]);
    assert.strictEqual(pattern?.deferred, true);
  } finally {
    await host.close();
  }
});

it("connects run concurrently", async () => {
  const asked: string[] = [];
  let release = (): void => {};
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  const clients = new Map([
    ["a", fakeClient()],
    ["b", fakeClient()],
  ]);
  const factory: McpClientFactory = {
    connect: async (entry) => {
      asked.push(entry.name);
      if (asked.length === 2) release();
      await both;
      return clients.get(entry.name)!.client;
    },
  };
  const host = await hostFor([entryOf("a"), entryOf("b")], { factory });
  try {
    assert.deepStrictEqual(asked, ["a", "b"]);
    assert.deepStrictEqual(
      EffectArray.map(host.connections, (connection) => connection.server),
      ["a", "b"],
    );
  } finally {
    await host.close();
  }
});

it("a call is bounded by the server timeout", async () => {
  const timers = manualTimers();
  const { sink, entries } = recordingSink();
  const fake = fakeClient({
    tools: [{ name: "slow", inputSchema: {} }],
    callTool: () => new Promise(() => {}),
  });
  const host = await hostFor([entryOf("demo", { timeout: 1 })], {
    factory: fakeFactory(async () => fake.client).factory,
    timers: timers.timers,
    log: sink,
  });
  try {
    const pending = toolIn(host, "mcp__demo__slow", {
      log: sink,
      timers: timers.timers,
    }).execute({}, {} as never, BACKGROUND_CONTEXT);
    await Promise.resolve();
    timers.fire();
    const result = await pending;
    assert.strictEqual(result.isError, true);
    assert.ok(EffectString.includes(outputText(result), "demo"), outputText(result));
    assert.deepStrictEqual(
      EffectArray.map(
        EffectArray.filter(entries, (entry) => EffectString.startsWith(entry.code, "mcp.")),
        (entry) => entry.code,
      ),
      ["mcp.call_timeout"],
    );
    assert.strictEqual(entries[0]?.fields.server, "demo");
  } finally {
    await host.close();
  }
});

it("a call stops when the run is aborted", async () => {
  const timers = manualTimers();
  const { sink, entries } = recordingSink();
  const fake = fakeClient({
    tools: [{ name: "slow", inputSchema: {} }],
    callTool: () => new Promise(() => {}),
  });
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
    timers: timers.timers,
    log: sink,
  });
  try {
    const controller = new AbortController();
    const context = {
      ...BACKGROUND_CONTEXT,
      abortSignal: controller.signal,
    } as typeof BACKGROUND_CONTEXT;
    const pending = toolIn(host, "mcp__demo__slow", {
      log: sink,
      timers: timers.timers,
    }).execute({}, {} as never, context);
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    assert.strictEqual(result.isError, true);
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => entry.code === "mcp.call_timeout"),
      [],
    );
    assert.strictEqual(timers.pending(), 0);
  } finally {
    await host.close();
  }
});

const sessionIdentity = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-mcp-session-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const models = (): HostModelAdapter => new HostModelAdapter(stubHostSource());

const definitionOf = (name: string, tools: readonly string[]): AgentDefinition => ({
  name,
  role: name,
  prompt: { role: name },
  tools,
  extensions: [],
  approval: { gates: [] },
});

const writeMcpJson = async (dir: string, servers: Record<string, unknown>): Promise<void> => {
  await writeText(join(dir, "mcp.json"), jsonText({ mcpServers: servers }));
};

it("only a referenced server connects", async () => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, { demo: { command: "node" }, other: { command: "node" } });
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { factory, asked } = fakeFactory(async () => fake.client);
  const runtime = await openTestSession({
    identity,
    models: models(),
    catalogue: createCatalogue([definitionOf("echoer", ["read", "mcp__demo__*"])]),
    mcpFactory: factory,
    sandbox: refusingSandbox(),
  });
  try {
    assert.deepStrictEqual(asked, ["demo"]);
    const installed = EffectArray.map(
      runtime.registry.snapshot().installed(),
      (extension) => extension.name,
    );
    assert.ok(installed.includes("mcp:demo"));
    assert.ok(!installed.includes("mcp:other"));
    assert.deepStrictEqual(runtime.mcpPresence.unconnected, ["other"]);
  } finally {
    await runtime.close();
  }
});

it("an exact tool name references its server", async () => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, { demo: { command: "node" } });
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { factory, asked } = fakeFactory(async () => fake.client);
  const runtime = await openTestSession({
    identity,
    models: models(),
    catalogue: createCatalogue([definitionOf("echoer", ["mcp__demo__echo"])]),
    mcpFactory: factory,
    sandbox: refusingSandbox(),
  });
  try {
    assert.deepStrictEqual(asked, ["demo"]);
    const bound = await Effect.runPromise(
      bindToolkit(runtime.catalogue.find("echoer")!, resolverOf(runtime)),
    );
    assert.deepStrictEqual(bound.names.tools, ["mcp__demo__echo"]);
    assert.ok(bound.names.extensions.includes("mcp:demo"));
  } finally {
    await runtime.close();
  }
});

it("a runtime with no MCP reference connects nothing", async () => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, { demo: { command: "node" } });
  const fake = fakeClient();
  const { factory, asked } = fakeFactory(async () => fake.client);
  const runtime = await openTestSession({
    identity,
    models: models(),
    catalogue: createCatalogue([definitionOf("reader", ["read"])]),
    mcpFactory: factory,
    sandbox: refusingSandbox(),
  });
  try {
    assert.deepStrictEqual(asked, []);
    const installed = EffectArray.map(
      runtime.registry.snapshot().installed(),
      (extension) => extension.name,
    );
    assert.ok(!EffectArray.some(installed, (name) => EffectString.startsWith(name, "mcp:")));
  } finally {
    await runtime.close();
  }
});

it("the runtime reports unconnected servers", async () => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, {
    demo: { command: "node" },
    other: { command: "node" },
    third: { command: "node", enabled: false },
  });
  const factory: McpClientFactory = {
    connect: async (entry) => {
      if (entry.name === "other") throw new Error("spawn ENOENT");
      return fakeClient({ tools: [{ name: "echo", inputSchema: {} }] }).client;
    },
  };
  const runtime = await openTestSession({
    identity,
    models: models(),
    catalogue: createCatalogue([
      definitionOf("echoer", ["read", "mcp__demo__*", "mcp__other__*", "mcp__third__*"]),
    ]),
    mcpFactory: factory,
    sandbox: refusingSandbox(),
  });
  try {
    assert.deepStrictEqual(runtime.mcpPresence.unconnected, ["other", "third"]);
  } finally {
    await runtime.close();
  }
});

it("session start shows one aggregated notice", async () => {
  const sessionDir = await makeTempDir("delegates-mcp-entry-");
  const agentDir = await makeTempDir("delegates-mcp-agent-");
  await writeMcpJson(agentDir, {
    demo: { command: "/nonexistent/delegates-mcp-demo" },
    other: { command: "/nonexistent/delegates-mcp-other" },
    off: { command: "node", enabled: false },
    unused: { command: "node" },
  });
  const stub = makeStubPi({
    sessionId: "s-1",
    sessionDir,
    cwd: sessionDir,
    modelRegistry: models(),
  });
  createDelegatesExtension({
    agentDir,
    definitions: [definitionOf("echoer", ["read", "mcp__demo__*", "mcp__other__*", "mcp__off__*"])],
  })(stub.api);
  try {
    await stub.fire("session_start", { type: "session_start", reason: "startup" });
    assert.strictEqual(stub.notices.length, 1);
    const notice = stub.notices[0]!;
    assert.strictEqual(notice.severity, "warning");
    assert.ok(EffectString.includes(notice.message, "demo"), notice.message);
    assert.ok(EffectString.includes(notice.message, "other"), notice.message);
    assert.ok(!EffectString.includes(notice.message, "off"), notice.message);
    assert.ok(!EffectString.includes(notice.message, "unused"), notice.message);
    const lines = EffectArray.map(
      EffectString.split(
        EffectString.trim(await readText(join(sessionDir, "delegates.log"))),
        "\n",
      ),
      (line) => jsonValue(line) as { code: string; detail?: string },
    );
    const failures = EffectArray.filter(lines, (line) => line.code === "mcp.connect_failed");
    assert.strictEqual(failures.length, 2);
  } finally {
    await stub.fire("session_shutdown", { type: "session_shutdown" });
  }
});

const hostDefaults: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const openWithMcp = async (options: {
  readonly definitions: readonly AgentDefinition[];
  readonly servers: Record<string, unknown>;
  readonly factory: McpClientFactory;
}): Promise<{ readonly runtime: TestSession; readonly identity: SessionIdentity }> => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, options.servers);
  const runtime = await openTestSession({
    identity,
    models: models(),
    catalogue: createCatalogue(options.definitions),
    mcpFactory: options.factory,
    sandbox: refusingSandbox(),
  });
  return { runtime, identity };
};

const resolverOf = (runtime: SessionRuntime): ToolkitResolver =>
  resolverFor({
    registry: runtime.registry.snapshot(),
    skills: runtime.skills,
    presence: runtime.mcpPresence,
  });

const validHost = (runtime: SessionRuntime) => ({
  runtime,
  catalogue: runtime.catalogue,
  host: hostDefaults,
  waitMs: 5_000,
});

it("a definition selects a server's tools by pattern", async () => {
  const fake = fakeClient({
    tools: [
      { name: "echo", inputSchema: {} },
      { name: "add", inputSchema: {} },
    ],
  });
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["read", "mcp__demo__*"])],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const bound = await Effect.runPromise(
      bindToolkit(runtime.catalogue.find("echoer")!, resolverOf(runtime)),
    );
    assert.ok(bound.names.tools.includes("mcp__demo__echo"), String(bound.names.tools));
    assert.ok(bound.names.tools.includes("mcp__demo__add"));
    assert.ok(bound.names.extensions.includes("mcp:demo"));
    // A codemode-exposed tool needs codemode, and only codemode: `runs` stays opt-in.
    assert.ok(bound.names.extensions.includes("codemode"), String(bound.names.extensions));
    assert.ok(!bound.names.extensions.includes("runs"));
  } finally {
    await runtime.close();
  }
});

it("an exact MCP tool name selects its server extension", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__echo"])],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const bound = await Effect.runPromise(
      bindToolkit(runtime.catalogue.find("echoer")!, resolverOf(runtime)),
    );
    assert.deepStrictEqual(bound.names.tools, ["mcp__demo__echo"]);
    assert.ok(bound.names.extensions.includes("mcp:demo"));
  } finally {
    await runtime.close();
  }
});

it("an unknown namespace fails the launch", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const factory: McpClientFactory = {
    connect: async (entry) => {
      if (entry.name === "absent") throw new Error("spawn ENOENT");
      return fake.client;
    },
  };
  const { runtime } = await openWithMcp({
    definitions: [
      definitionOf("echoer", ["mcp__demo__*"]),
      definitionOf("absentees", ["mcp__absent__*"]),
    ],
    servers: { demo: { command: "node" }, absent: { command: "node" } },
    factory,
  });
  try {
    await rejects(
      runIn(
        runtime,
        launch({ kind: "single", agent: "absentees", task: "go" }, validHost(runtime)),
      ),
      (error: unknown) =>
        Schema.is(ToolkitUnresolved)(error) &&
        EffectString.includes(error.message, "mcp__absent__") &&
        EffectString.includes(error.message, "mcp__demo") &&
        EffectString.includes(error.message, "absent") &&
        EffectString.includes(error.message, "not connected"),
    );
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("a pattern that matches no tool of a known server fails", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__zzz*"])],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    await rejects(
      runIn(runtime, launch({ kind: "single", agent: "echoer", task: "go" }, validHost(runtime))),
      (error: unknown) =>
        Schema.is(ToolkitUnresolved)(error) &&
        EffectString.includes(error.message, "mcp__demo__zzz*") &&
        EffectString.includes(error.message, "mcp__demo__echo"),
    );
  } finally {
    await runtime.close();
  }
});

it("a cross-server pattern is refused", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { runtime } = await openWithMcp({
    definitions: [
      definitionOf("echoer", ["mcp__demo__*"]),
      definitionOf("every", ["mcp__*"]),
      definitionOf("partial", ["mcp__d*"]),
      definitionOf("plain", ["read*"]),
    ],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    for (const agent of ["every", "partial", "plain"]) {
      await rejects(
        runIn(runtime, launch({ kind: "single", agent, task: "go" }, validHost(runtime))),
        (error: unknown) =>
          Schema.is(ToolkitUnresolved)(error) &&
          EffectString.includes(error.message, "mcp__<server>__*") &&
          EffectString.includes(error.message, "mcp__demo"),
      );
    }
    assert.strictEqual(await runtime.snapshot(RunIndexDoc), undefined);
  } finally {
    await runtime.close();
  }
});

it("a deferred tool selects the tool-search extension", async () => {
  const fake = fakeClient({
    tools: [
      { name: "echo", inputSchema: {} },
      { name: "add", inputSchema: {} },
    ],
  });
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__*"])],
    servers: { demo: { command: "node", exposure: "deferred" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const bound = await Effect.runPromise(
      bindToolkit(runtime.catalogue.find("echoer")!, resolverOf(runtime)),
    );
    assert.ok(bound.names.extensions.includes("tool-search"), String(bound.names.extensions));
    assert.ok(!bound.names.extensions.includes("tool_search"));
    assert.ok(
      EffectArray.some(
        runtime.registry.snapshot().tools(),
        (entry) => entry.tool.name === "tool_search",
      ),
    );
    assert.ok(bound.names.tools.includes("mcp__demo__echo"));
  } finally {
    await runtime.close();
  }
});

it("a direct tool does not select tool-search", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__*"])],
    servers: { demo: { command: "node", exposure: "direct" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    const bound = await Effect.runPromise(
      bindToolkit(runtime.catalogue.find("echoer")!, resolverOf(runtime)),
    );
    assert.ok(!bound.names.extensions.includes("tool-search"));
  } finally {
    await runtime.close();
  }
});

const launchWithMcp = async () => {
  const fake = fakeClient({
    tools: [
      { name: "echo", inputSchema: {} },
      { name: "add", inputSchema: {} },
    ],
  });
  const opened = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__*"])],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(async () => fake.client).factory,
  });
  const result = await runIn(
    opened.runtime,
    launch({ kind: "single", agent: "echoer", task: "say hi" }, validHost(opened.runtime)),
  );
  return { ...opened, result };
};

it("the document records expanded names, not the pattern", async () => {
  const { runtime, result } = await launchWithMcp();
  try {
    const agent = await runtime.run((context) =>
      runtime.harness.snapshot(AgentDoc, result.view.conversationId as never, context),
    );
    assert.deepStrictEqual(agent?.tools, ["mcp__demo__echo", "mcp__demo__add"]);
    const viewed = await runIn(runtime, viewRun(result.view.runId, runtime));
    assert.deepStrictEqual(viewed.missing, []);
  } finally {
    await runtime.close();
  }
});

it("a viewer does not report MCP names missing", async () => {
  const { runtime, identity, result } = await launchWithMcp();
  await runtime.close();
  const viewer = await openReadOnlyRuntime({
    storePath: storePathFor(identity),
    models: models(),
  });
  try {
    const view = await viewer.run(viewSession(viewer));
    const run = Option.getOrUndefined(
      EffectArray.findFirst(view.runs, (entry) => entry.runId === result.view.runId),
    );
    assert.ok(run !== undefined);
    assert.deepStrictEqual(run.missing, []);
  } finally {
    await viewer.close();
  }
});

it("an http entry builds an http transport", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const { factory, asked, entries } = fakeFactory(async () => fake.client);
  const host = await hostFor(
    [
      httpEntryOf("docs", {
        headers: { Authorization: "Bearer ${TOKEN}" },
      }),
    ],
    { factory, env: { TOKEN: "secret" } },
  );
  try {
    assert.deepStrictEqual(asked, ["docs"]);
    assert.strictEqual(host.connections.length, 1);
    const config = entries[0]!.config as {
      readonly url?: string;
      readonly headers?: Record<string, string>;
    };
    assert.strictEqual(config.url, "https://example.test/mcp");
    assert.deepStrictEqual(config.headers, { Authorization: "Bearer secret" });
  } finally {
    await host.close();
  }
});

it("a missing variable leaves the literal and writes a diagnostic", async () => {
  const fake = fakeClient();
  const { factory } = fakeFactory(async () => fake.client);
  const host = await hostFor(
    [
      httpEntryOf("docs", {
        headers: { Authorization: "Bearer ${DEFINITELY_UNSET_TOKEN}" },
      }),
    ],
    { factory, env: {} },
  );
  try {
    const diagnostic = host.diagnostics[0]!;
    assert.strictEqual(diagnostic.code, "mcp.env_missing");
    assert.ok(
      EffectString.includes(diagnostic.detail, "DEFINITELY_UNSET_TOKEN"),
      diagnostic.detail,
    );
    assert.ok(EffectString.includes(diagnostic.detail, "docs"), diagnostic.detail);
    assert.strictEqual(host.connections.length, 1);
  } finally {
    await host.close();
  }
});

it("a command substitution is refused", async () => {
  const fake = fakeClient();
  const { factory, asked } = fakeFactory(async () => fake.client);
  const host = await hostFor([entryOf("demo", { env: { TOKEN: "!op read op://vault/token" } })], {
    factory,
    env: {},
  });
  try {
    assert.deepStrictEqual(asked, []);
    assert.deepStrictEqual(host.connections, []);
    assert.strictEqual(host.diagnostics.length, 1);
    assert.strictEqual(host.diagnostics[0]?.code, "mcp.env_unsupported");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(host.diagnostics[0]?.detail.includes("demo"));
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(!(host.diagnostics[0]?.detail.includes("op://vault/token") ?? false));
  } finally {
    await host.close();
  }
});

it("a large result is bounded and saved", async () => {
  const full = EffectString.repeat("x", MCP_OUTPUT_MAX_BYTES + 1);
  const fake = fakeClient({
    tools: [{ name: "long", inputSchema: {} }],
    callTool: async () => ({ content: [{ type: "text", text: full }] }),
  });
  const sessionDir = await makeTempDir("delegates-mcp-output-");
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
    sessionDir,
  });
  try {
    const result = await toolIn(host, "mcp__demo__long").execute(
      {},
      {} as never,
      BACKGROUND_CONTEXT,
    );
    const text = outputText(result);
    assert.ok(EffectString.includes(text, "truncated output"), EffectString.slice(text, 0, 120));
    assert.ok(EffectString.includes(text, "chars truncated"), EffectString.slice(text, 0, 120));
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    const diagnostic = result.diagnostics?.find((entry) => entry.code === "mcp.output_saved");
    assert.ok(diagnostic !== undefined);
    const match = / saved at (.+)\.$/.exec(diagnostic.message);
    assert.ok(match !== null, diagnostic.message);
    const path = match[1]!;
    assert.ok(EffectString.startsWith(path, join(sessionDir, "mcp")), path);
    const saved = await readText(path);
    assert.strictEqual(saved.length, full.length);
  } finally {
    await host.close();
  }
});

it("a connection that drops mid-session notifies once", async () => {
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const notified: string[] = [];
  const { sink, entries } = recordingSink();
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
    log: sink,
    onLost: (server) => notified.push(server),
  });
  try {
    for (const listener of fake.closeListeners) listener();
    for (const listener of fake.closeListeners) listener();
    assert.deepStrictEqual(notified, ["demo"]);
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => entry.code === "mcp.connection_lost").length,
      1,
    );
    const result = await toolIn(host, "mcp__demo__echo", { log: sink }).execute(
      {},
      {} as never,
      BACKGROUND_CONTEXT,
    );
    assert.strictEqual(result.isError, true);
    assert.ok(EffectString.includes(outputText(result), "demo"), outputText(result));
  } finally {
    await host.close();
  }
});

it("presence drops a server whose connection closed", async () => {
  const fake = fakeClient();
  const host = await hostFor([entryOf("demo")], {
    factory: fakeFactory(async () => fake.client).factory,
  });
  try {
    assert.deepStrictEqual(host.presence.unconnected, []);
    for (const listener of fake.closeListeners) listener();
    assert.deepStrictEqual(host.presence.unconnected, ["demo"]);
  } finally {
    await host.close();
  }
});

it("shutdown closes connections after the harness", async () => {
  const identity = await sessionIdentity("s-1");
  const events: string[] = [];
  const mcp: McpHost = {
    connections: [],
    diagnostics: [],
    failures: [],
    presence: { unconnected: [] },
    close: async () => {
      events.push("mcp");
    },
  };
  const runtime = await openTestSession({
    identity,
    models: models(),
    mcp,
    sandbox: refusingSandbox(),
  });
  void runtime.harness.closed.then(() => events.push("harness"));
  await runtime.close();
  assert.deepStrictEqual(events, ["harness", "mcp"]);
});

it("a drop notifies once through the runtime", async () => {
  const identity = await sessionIdentity("s-1");
  await writeMcpJson(identity.agentDir, { demo: { command: "node" } });
  const fake = fakeClient({ tools: [{ name: "echo", inputSchema: {} }] });
  const notices: string[] = [];
  const { sink, entries } = recordingSink();
  const runtime = await openTestSession({
    identity,
    models: models(),
    log: sink,
    notify: (message) => notices.push(message),
    catalogue: createCatalogue([definitionOf("echoer", ["mcp__demo__*"])]),
    mcpFactory: fakeFactory(async () => fake.client).factory,
    sandbox: refusingSandbox(),
  });
  try {
    for (const listener of fake.closeListeners) listener();
    for (const listener of fake.closeListeners) listener();
    assert.strictEqual(notices.length, 1, EffectArray.join(notices, " | "));
    assert.ok(EffectString.includes(notices[0]!, "demo"), notices[0]);
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => entry.code === "mcp.connection_lost").length,
      1,
    );
  } finally {
    await runtime.close();
  }
});

it("a viewer opens no connection", async () => {
  const identity = await sessionIdentity("s-1");
  const { runtime } = await openWithMcp({
    definitions: [definitionOf("echoer", ["mcp__demo__*"])],
    servers: { demo: { command: "node" } },
    factory: fakeFactory(
      async () => fakeClient({ tools: [{ name: "echo", inputSchema: {} }] }).client,
    ).factory,
  });
  await runtime.close();
  const viewer = await openReadOnlyRuntime({
    storePath: storePathFor(identity),
    models: models(),
  });
  try {
    const installed = EffectArray.map(
      viewer.registry.snapshot().installed(),
      (extension) => extension.name,
    );
    assert.ok(!EffectArray.some(installed, (name) => EffectString.startsWith(name, "mcp:")));
    assert.strictEqual(viewer.mcpPresence, undefined);
    // The read-only path has no factory to spy on: it builds no MCP layer, which
    // the resolver the viewer uses shows as no servers and no missing-name signal.
    const resolver = resolverFor({ registry: viewer.registry.snapshot(), skills: viewer.skills });
    assert.deepStrictEqual(resolver.mcpServers, []);
    assert.strictEqual(resolver.unconnected, undefined);
  } finally {
    await viewer.close();
  }
});
