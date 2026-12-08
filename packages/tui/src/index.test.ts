/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
/* oxlint-disable effecttsgo/node-builtin-import -- the test reads the tree outside the runtime graph */
import { afterEach, assert, it, vi } from "@effect/vitest";
import { themeDouble } from "@ftrdotdev/pi-test-kit";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extensionApiDouble, mountCtxDouble } from "../test-support/doubles.ts";
import tui from "./index.ts";

// ---------------------------------------------------------------------------
// The extension entry (src/index.ts) has no other test: this suite runs the
// real `main` over the production layer graph and pins the wiring the manual
// smoke used to be the only evidence for (mount, session resets, unmount).
// ---------------------------------------------------------------------------

/** The variable `getAgentDir()` reads, inlined (pi does not re-export it). */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Harness {
  readonly registered: string[];
  fire(event: string): Promise<void>;
}

const dirs: string[] = [];

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Registers the extension, then fires its handlers in registration order. */
const harnessOver = (ctx: ExtensionContext): Harness => {
  const handlers = new Map<string, Handler[]>();
  const registered: string[] = [];

  tui(
    extensionApiDouble({
      registerTool: (tool) => registered.push(`tool:${tool.name}`),
      registerCommand: (name) => registered.push(`command:${name}`),
      registerEntryRenderer: (type) => registered.push(`renderer:${type}`),
      appendEntry: () => {},
      getThinkingLevel: () => "low",
      on: (event, handler) => {
        const list = handlers.get(event) ?? [];
        list.push(handler as Handler);
        handlers.set(event, list);
      },
    }),
  );

  return {
    registered,
    async fire(event) {
      for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
    },
  };
};

it("the extension mounts the chrome and unmounts on shutdown", async () => {
  // Arrange: an isolated agent dir. The working directory is the package
  // root, which exists for the whole run: the session start's background git
  // and runtime refresh outlive the test, so a removed cwd would fail the
  // spawn after teardown.
  vi.stubEnv(AGENT_DIR_ENV, tempDir("pi-tui-agent-"));
  const cwd = process.cwd();
  const headers: unknown[] = [];
  const footers: unknown[] = [];
  const editors: unknown[] = [];
  const unmounted: string[] = [];
  const ctx = mountCtxDouble({
    cwd,
    model: {
      provider: "anthropic",
      id: "claude-sonnet-4-0",
      contextWindow: 200000,
      reasoning: true,
    },
    hasUI: true,
    mode: "tui",
    getContextUsage: () => undefined,
    sessionManager: { getCwd: () => cwd, getEntries: () => [] },
    ui: {
      theme: themeDouble(),
      notify: () => {},
      setHeader: (factory) => {
        headers.push(factory);
        if (factory === undefined) unmounted.push("header");
      },
      setFooter: (factory) => {
        footers.push(factory);
        if (factory === undefined) unmounted.push("footer");
      },
      setEditorComponent: (factory) => {
        editors.push(factory);
        if (factory === undefined) unmounted.push("editor");
      },
    },
  });
  const harness = harnessOver(ctx);

  // Assert: the registrations happen at construction, before any session.
  assert.ok(harness.registered.includes("tool:preview"));
  assert.ok(harness.registered.includes("renderer:preview"));
  assert.ok(harness.registered.includes("command:tui"));
  assert.ok(harness.registered.includes("command:preview"));

  // Act: a session mounts all three chrome surfaces from the services.
  await harness.fire("session_start");
  assert.strictEqual(headers.length, 1);
  assert.strictEqual(footers.length, 1);
  assert.strictEqual(editors.length, 1);
  assert.strictEqual(typeof headers[0], "function");
  assert.strictEqual(typeof footers[0], "function");
  assert.strictEqual(typeof editors[0], "function");

  // Act: a run opens and closes through the service-backed tracker.
  await harness.fire("agent_start");
  await harness.fire("agent_end");

  // Act: shutdown unmounts every surface.
  await harness.fire("session_shutdown");
  assert.deepStrictEqual(unmounted, ["header", "footer", "editor"]);

  // Act: a later session mounts again, on the same program.
  await harness.fire("session_start");
  assert.strictEqual(headers.length, 3);
  assert.strictEqual(typeof headers[2], "function");
});
