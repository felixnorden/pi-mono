/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Ref, String as EffectString, Option, Result } from "effect";
import { assert, beforeEach, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { makeTempDir } from "../../test-support/platform.ts";
import { fakeObservations } from "../../test-support/fake-observations.ts";
import { inspectorClock } from "../../test-support/inspector-clock.ts";
import { makeStubPi, type StubPi } from "../../test-support/stub-pi.ts";
import { makeStubTui } from "../../test-support/stub-tui.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { waitFor } from "../../test-support/wait.ts";
import { registerDelegatesCommand } from "./commands.ts";
import { createCatalogue, defineAgent } from "../domain/definitions.ts";
import { CODING_EXTENSION } from "../domain/names.ts";
import { launch, type HostDefaults } from "../domain/orchestration/launch.ts";
import { type GateRecord } from "../domain/orchestration/gates.ts";
import type { ChildView, RunStatus, RunView, SessionView } from "../domain/view.ts";
import { nullLogSink, type LogFields, type LogLevel, type LogSink } from "../runtime/log.ts";
import type { ActionResult } from "../presentation/actions.ts";
import {
  isLiveStatus,
  liveAddress,
  RUN_INDEX_ADDRESS,
  runAddress,
  TASK_GRAPH_ADDRESS,
} from "../presentation/inspector.ts";
import { STRIP_KEY, STRIP_PLACEMENT } from "../presentation/strip.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { ControlPlane } from "../control/plane.ts";
import type { RunRow } from "../control/schema.ts";
import type { RunRouter } from "../runtime/router.ts";
import { supervisorHandleFor } from "../../test-support/supervisor-handle.ts";

import {
  ACTIVATION_ENTRY,
  ensureInspector,
  hostFor,
  readActivation,
  registerInspectorOverlay,
  runDelegatesCommand,
  teardownInspector,
  type InspectorCommandDeps,
} from "./inspector-command.ts";
import { OVERLAY_OPTIONS } from "../presentation/overlay.ts";
import type { RequestNotice, SettleNotice } from "../presentation/wording.ts";
import { DEFAULT_INSPECT_SHORTCUT } from "../presentation/shortcut.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import type { HandleAccessor } from "../runtime/handle.ts";

const plainTheme = {
  fg: (_color: string, text: string): string => text,
  bg: (_color: string, text: string): string => text,
  bold: (text: string): string => text,
  style: (text: string): string => text,
} as unknown as Theme;

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const gatedCatalogue = createCatalogue([deployer]);

const openRuntime = async (log?: LogSink): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-inspector-command-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
    ...(log === undefined ? {} : { log }),
  });
};

const recordingLog = (): {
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

const runView = (
  input: Partial<RunView> & { readonly runId: string; readonly status: RunStatus },
): RunView => ({
  definition: "scout",
  mode: "single",
  lane: "default",
  conversationId: null,
  taskId: null,
  answer: null,
  durationMs: null,
  children: [],
  missing: [],
  gates: [],
  requests: [],
  diagnostic: null,
  execution: "wait",
  maxTurns: null,
  failure: null,
  ...input,
});

const childView = (
  input: Partial<ChildView> & { readonly child: number; readonly runId: string },
): ChildView => ({
  conversationId: null,
  taskId: null,
  agent: "scout",
  status: "running",
  answer: null,
  durationMs: null,
  maxTurns: null,
  failure: null,
  ...input,
});

const view = (runs: readonly RunView[], gates: SessionView["gates"] = []): SessionView => ({
  runs,
  lanes: [],
  gates,
  reviews: [],
  requests: [],
});

const gateOf = (input: Partial<GateRecord> & { readonly gate: string }): GateRecord => ({
  runId: "run:r1",
  status: "pending",
  tool: "bash",
  taskId: null,
  taskIds: [],
  childRunIds: [],
  requestedAt: 1_000,
  deadline: 0,
  decision: null,
  decidedBy: null,
  reason: null,
  ...input,
});

const liveView = (label = "deployer", status: RunStatus = "running"): SessionView =>
  view([
    runView({
      runId: "run:a",
      status,
      conversationId: 10,
      definition: "fanout",
      children: [
        childView({ child: 0, runId: "run:a:child:0", conversationId: 10, agent: label, status }),
      ],
    }),
  ]);

const answeredView = (): SessionView =>
  view([
    runView({
      runId: "run:done",
      status: "answered",
      children: [childView({ child: 0, runId: "run:done", status: "answered" })],
    }),
  ]);

const sequence = (
  items: readonly SessionView[],
): { readonly read: () => Promise<SessionView>; readonly reads: () => number } => {
  let reads = 0;
  return {
    read: () => {
      const index = Math.min(reads, items.length - 1);
      reads += 1;
      return Promise.resolve(items[index] as SessionView);
    },
    reads: () => reads,
  };
};

const ctxOf = (stub: StubPi): ExtensionContext => stub.context as ExtensionContext;

const depsOf = (
  stub: StubPi,
  runtime: TestSession,
  options: {
    readonly observe?: ReturnType<typeof fakeObservations>;
    readonly view?: () => Promise<SessionView>;
    readonly shortcut?: string;
    readonly onEndFiber?: () => void;
  } = {},
): InspectorCommandDeps => ({
  session: Ref.makeUnsafe<HandleAccessor | undefined>(runtime.handle),
  host: (ctx) => hostFor(stub.api, ctx),
  ...(options.shortcut === undefined ? {} : { shortcut: options.shortcut }),
  inspector: {
    ...(options.observe === undefined ? {} : { observe: options.observe }),
    ...(options.view === undefined ? {} : { view: options.view }),
    ...(options.onEndFiber === undefined ? {} : { onEndFiber: () => options.onEndFiber?.() }),
    now: () => 4_000,
    timers: inspectorClock(),
  },
});

const widgetFactory = (
  stub: StubPi,
  index = stub.widgetCalls.length - 1,
): ((tui: unknown, theme: Theme) => { render: (width: number) => string[] }) => {
  const call = stub.widgetCalls[index];
  assert.ok(call !== undefined, "a widget registration exists");
  return call.content as (tui: unknown, theme: Theme) => { render: (width: number) => string[] };
};

const markerEntries = (stub: StubPi): SessionEntry[] =>
  EffectArray.filter(
    stub.entries,
    (entry) => entry.type === "custom" && entry.customType === ACTIVATION_ENTRY,
  );

const activationMarker = (active: boolean): SessionEntry =>
  ({ type: "custom", customType: ACTIVATION_ENTRY, data: { active } }) as SessionEntry;

/** A router double for the command surface: the listing reads the plane, never the router. */
const silentRouter: RunRouter["Service"] = {
  claim: () => Effect.succeed(Result.fail({ code: "unused", detail: "no claim in this test" })),
  read: () => Effect.succeedNone,
  rehydrate: () => Effect.succeedNone,
  act: () => Effect.succeed(Result.fail({ code: "unused", detail: "no act in this test" })),
};

/** The row the listing reads: the plane is the only store a command opens. */
const seededRow: RunRow = {
  runId: "run:seed",
  definition: "scout",
  lane: "coding",
  mode: "single",
  status: "running",
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 1_000,
  updatedAt: 1_000,
};

const seedListing = async (handle: ReturnType<typeof supervisorHandleFor>): Promise<void> => {
  await Effect.runPromise(
    handle.run(Effect.flatMap(ControlPlane, (plane) => plane.upsertRun(seededRow))),
  );
};

const reset = async (): Promise<void> => {
  await teardownInspector({ markOff: false });
};

// A test cut short by the runner must not leave an activation for the next file.
beforeEach(async () => {
  await reset();
});

it("activation resolves one inspector, writes one marker and registers one widget", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );

    assert.deepStrictEqual(stub.entries, [activationMarker(true)]);
    assert.strictEqual(stub.widgetCalls.length, 1);
    assert.deepStrictEqual(stub.widgetCalls[0]?.options, { placement: STRIP_PLACEMENT });
    assert.strictEqual(stub.customCalls.length, 0);
    assert.ok(fake.attaches.includes(RUN_INDEX_ADDRESS));
    assert.ok(fake.attaches.includes(TASK_GRAPH_ADDRESS));
    assert.ok(fake.attaches.includes(runAddress("run:a")));
    assert.ok(fake.attaches.includes(liveAddress(10)));
    assert.strictEqual(views.reads(), 1);

    const component = widgetFactory(stub)(makeStubTui(), plainTheme);
    const lines = component.render(80);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(lines[1]?.includes("running 1"), String(lines[1]));
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(lines[2]?.includes("deployer"), String(lines[2]));
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a failed activation provisions nothing and writes one ending line", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  let fail = true;
  const views = {
    read: () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(liveView())),
  };
  try {
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );

    assert.deepStrictEqual(stub.entries, []);
    assert.strictEqual(stub.widgetCalls.length, 0);
    assert.strictEqual(stub.customCalls.length, 0);
    assert.strictEqual(stub.notices.length, 1);
    assert.strictEqual(stub.notices[0]?.severity, "warning");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(stub.notices[0]?.message.includes("failed to start: boom"));

    // A second press retries and succeeds.
    fail = false;
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    assert.strictEqual(markerEntries(stub).length, 1);
    assert.strictEqual(stub.widgetCalls.length, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the mount requests one render per published revision and drops the replay", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([
    liveView("first"),
    liveView("second"),
    liveView("third"),
    liveView("fourth"),
  ]);
  try {
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    const tui = makeStubTui();
    widgetFactory(stub)(tui, plainTheme).render(80);
    assert.strictEqual(tui.renders, 0);

    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => tui.renders === 1, "one render for the second revision");
    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => tui.renders === 2, "one render for the third revision");
    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => tui.renders === 3, "one render for the fourth revision");

    const component = widgetFactory(stub)(makeStubTui(), plainTheme);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(component.render(80)[2]?.includes("fourth"));
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a second press deactivates everything once", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    await runDelegatesCommand(deps, ctxOf(stub));
    const reads = views.reads();
    await runDelegatesCommand(deps, ctxOf(stub));

    assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
    assert.deepStrictEqual(
      EffectArray.map(
        markerEntries(stub),
        (entry) => (entry as { data?: { active?: boolean } }).data,
      ),
      [{ active: true }, { active: false }],
    );
    assert.strictEqual(new Set(fake.detaches).size, fake.detaches.length);
    assert.deepStrictEqual(fake.attached(), []);

    fake.push(RUN_INDEX_ADDRESS);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(views.reads(), reads);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("two presses before the first activation settles resolve one inspector and end off", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    await Promise.all([
      runDelegatesCommand(deps, ctxOf(stub)),
      runDelegatesCommand(deps, ctxOf(stub)),
    ]);

    assert.ok(fake.attaches.length > 0);
    assert.strictEqual(fake.detaches.length, fake.attaches.length);
    assert.deepStrictEqual(fake.attached(), []);
    assert.strictEqual(
      EffectArray.filter(stub.widgetCalls, (call) => call.content !== undefined).length,
      1,
    );
    assert.deepStrictEqual(
      EffectArray.map(
        markerEntries(stub),
        (entry) => (entry as { data?: { active?: boolean } }).data,
      ),
      [{ active: true }, { active: false }],
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a teardown waits for an activation that is still building", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    const starting = runDelegatesCommand(deps, ctxOf(stub));
    await teardownInspector({ markOff: false });
    await starting;

    assert.ok(fake.attaches.length > 0);
    assert.strictEqual(fake.detaches.length, fake.attaches.length);
    assert.deepStrictEqual(fake.attached(), []);
    assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a third press reactivates at revision 1", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView("first"), liveView("second")]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    await runDelegatesCommand(deps, ctxOf(stub));
    const firstAttaches = fake.attaches.length;
    await runDelegatesCommand(deps, ctxOf(stub));
    const detachesAfterOff = fake.detaches.length;

    await runDelegatesCommand(deps, ctxOf(stub));
    assert.strictEqual(fake.attaches.length, firstAttaches * 2);
    assert.strictEqual(fake.detaches.length, detachesAfterOff);
    assert.strictEqual(
      EffectArray.filter(stub.widgetCalls, (call) => call.content !== undefined).length,
      2,
    );

    const component = widgetFactory(stub)(makeStubTui(), plainTheme);
    const lines = component.render(80);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(lines[2]?.includes("second"), String(lines[2]));
  } finally {
    await reset();
    await runtime.close();
  }
});

it("an activation whose last marker is already true appends nothing", async () => {
  const stub = makeStubPi({ mode: "tui" });
  stub.entries.push({
    type: "custom",
    customType: ACTIVATION_ENTRY,
    data: { active: true },
  } as SessionEntry);
  const runtime = await openRuntime();
  const fake = fakeObservations();
  try {
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: async () => liveView() }),
      ctxOf(stub),
    );
    assert.strictEqual(markerEntries(stub).length, 1);
    assert.strictEqual(stub.widgetCalls.length, 1);
    assert.ok(fake.attaches.length > 0);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the strip mounts on live work and hides when the run settles", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([answeredView(), liveView(), liveView(), answeredView()]);
  try {
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    // Idle at activation: the footer says so and no box takes the screen.
    assert.strictEqual(stub.widgetCalls.length, 0);
    assert.strictEqual(stub.statusCalls[0]?.text, "delegates idle · ctrl+space");

    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => stub.statusCalls.length === 2, "the live push published");
    assert.strictEqual(stub.widgetCalls.length, 1);
    assert.strictEqual(typeof stub.widgetCalls[0]?.content, "function");
    assert.deepStrictEqual(stub.widgetCalls[0]?.options, { placement: STRIP_PLACEMENT });
    assert.strictEqual(stub.statusCalls[1]?.text, "delegates running 1 · ctrl+space");

    // Same snapshot again: the footer already reads this, so nothing is written.
    fake.push(RUN_INDEX_ADDRESS);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.strictEqual(stub.statusCalls.length, 2, "an unchanged publication writes no line");
    assert.strictEqual(stub.widgetCalls.length, 1, "the live box stays mounted");

    // Back to idle: the box leaves, the footer stays.
    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => stub.statusCalls.length === 3, "the settle published");
    assert.strictEqual(stub.statusCalls[2]?.text, "delegates idle · ctrl+space");
    assert.strictEqual(stub.widgetCalls.length, 2);
    assert.strictEqual(stub.widgetCalls[1]?.content, undefined);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the command prints today's listing outside tui mode and touches nothing", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  const handle = supervisorHandleFor({ router: silentRouter });
  let inspectorCalls = 0;
  try {
    await seedListing(handle);
    registerDelegatesCommand(stub.api, {
      definitions: createCatalogue().all,
      supervisor: () => handle,
      log: () => nullLogSink,
      inspector: async () => {
        inspectorCalls += 1;
      },
    });
    const handler = stub.registrations.commandHandlers.get("delegates");
    assert.ok(handler !== undefined);
    await handler("", ctxOf(stub));

    assert.strictEqual(inspectorCalls, 0);
    assert.strictEqual(stub.widgetCalls.length, 0);
    assert.strictEqual(stub.customCalls.length, 0);
    assert.strictEqual(stub.entries.length, 0);
    assert.strictEqual(stub.notices.length, 1);
    assert.strictEqual(stub.notices[0]?.severity, "info");
    const text = stub.notices[0]?.message ?? "";
    assert.ok(EffectString.includes(text, "scout"), text);
    assert.ok(EffectString.includes(text, "run:seed"), text);
    // The lane comes from the same plane rows; gates and requests wait for later slices.
    assert.ok(EffectString.includes(text, "coding: running 1, queued 0, answered 0"), text);
  } finally {
    await handle.close();
  }
});

it("readActivation takes the last entry, and a false marker turns it off", () => {
  const marker = (active: boolean): SessionEntry =>
    ({ type: "custom", customType: ACTIVATION_ENTRY, data: { active } }) as SessionEntry;
  assert.strictEqual(readActivation([]), false);
  assert.strictEqual(readActivation([marker(true)]), true);
  assert.strictEqual(readActivation([marker(true), marker(false)]), false);
  assert.strictEqual(readActivation([marker(false), marker(true)]), true);
  assert.strictEqual(readActivation([{ type: "label" } as SessionEntry]), false);
});

it("ensureInspector activates a session with no marker, once", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    await ensureInspector(depsOf(stub, runtime, { observe: fake, view: views.read }), ctxOf(stub));
    assert.deepStrictEqual(
      EffectArray.map(
        markerEntries(stub),
        (entry) => (entry as { data?: { active?: boolean } }).data,
      ),
      [{ active: true }],
    );
    assert.strictEqual(stub.widgetCalls.length, 1);

    await ensureInspector(depsOf(stub, runtime, { observe: fake, view: views.read }), ctxOf(stub));
    assert.strictEqual(markerEntries(stub).length, 1);
    assert.strictEqual(stub.widgetCalls.length, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("ensureInspector leaves an explicit off marker alone", async () => {
  const stub = makeStubPi({ mode: "tui" });
  stub.entries.push(activationMarker(false));
  const runtime = await openRuntime();
  try {
    await ensureInspector(depsOf(stub, runtime), ctxOf(stub));
    assert.deepStrictEqual(stub.widgetCalls, []);
    assert.strictEqual(markerEntries(stub).length, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("ensureInspector activates an active marker without appending", async () => {
  const stub = makeStubPi({ mode: "tui" });
  stub.entries.push(activationMarker(true));
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    await ensureInspector(depsOf(stub, runtime, { observe: fake, view: views.read }), ctxOf(stub));
    assert.strictEqual(markerEntries(stub).length, 1);
    assert.strictEqual(stub.widgetCalls.length, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("ensureInspector does nothing outside tui", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  const runtime = await openRuntime();
  try {
    await ensureInspector(depsOf(stub, runtime), ctxOf(stub));
    assert.deepStrictEqual(stub.entries, []);
    assert.deepStrictEqual(stub.widgetCalls, []);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a live row is one that can still change", () => {
  for (const status of ["queued", "running", "waiting"] as const) {
    assert.strictEqual(isLiveStatus(status), true);
  }
  for (const status of ["answered", "failed", "stopped", "denied"] as const) {
    assert.strictEqual(isLiveStatus(status), false);
  }
});

it("the strip key is one widget", () => {
  assert.strictEqual(STRIP_KEY, "delegates-inspector");
});

interface MountedOverlay {
  readonly call: NonNullable<ReturnType<typeof mountCall>>;
  readonly tui: ReturnType<typeof makeStubTui>;
  readonly component: { render: (width: number) => string[]; handleInput: (data: string) => void };
}

const mountCall = (stub: StubPi, index = stub.customCalls.length - 1) => stub.customCalls[index];

const mountOverlay = (stub: StubPi): MountedOverlay => {
  const call = mountCall(stub);
  assert.ok(call !== undefined, "an overlay was mounted");
  assert.ok(call.done !== undefined, "the overlay can be closed");
  const tui = makeStubTui();
  const component = (
    call.factory as (
      tui: unknown,
      theme: Theme,
      keybindings: unknown,
      done: (value?: unknown) => void,
    ) => { render: (width: number) => string[]; handleInput: (data: string) => void }
  )(tui, plainTheme, undefined, call.done);
  return { call, tui, component };
};

const registerOverlay = (stub: StubPi, deps: InspectorCommandDeps): void => {
  registerInspectorOverlay(stub.api, deps);
};

const fireShortcut = (stub: StubPi, shortcut = DEFAULT_INSPECT_SHORTCUT): void => {
  const registered = stub.registrations.shortcuts.get(shortcut);
  assert.ok(registered !== undefined);
  void registered.handler(ctxOf(stub));
};

const fireOverlayCommand = (stub: StubPi): void => {
  const handler = stub.registrations.commandHandlers.get("delegates:overlay");
  assert.ok(handler !== undefined);
  void handler("", ctxOf(stub));
};

it("the shortcut refuses before activation", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    fireShortcut(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(stub.customCalls.length, 0);
    assert.strictEqual(stub.widgetCalls.length, 0);
    assert.strictEqual(stub.entries.length, 0);
    assert.strictEqual(views.reads(), 0);
    assert.deepStrictEqual(stub.notices, [
      { message: "inspector is off — run /delegates to turn it on", severity: "warning" },
    ]);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the shortcut mounts one overlay per press", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");

    const call = mountCall(stub);
    assert.ok(call !== undefined);
    assert.strictEqual((call.options as { overlay?: boolean }).overlay, true);
    const overlayOptions = (call.options as { overlayOptions?: () => unknown }).overlayOptions;
    assert.strictEqual(typeof overlayOptions, "function");
    assert.deepStrictEqual(overlayOptions?.(), OVERLAY_OPTIONS);
    const mounted = mountOverlay(stub);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(mounted.component.render(80)[0]?.includes("Delegates"));
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a configured shortcut registers that key and the strip names it", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    const deps = depsOf(stub, runtime, {
      observe: fake,
      view: views.read,
      shortcut: "ctrl+alt+i",
    });
    registerOverlay(stub, deps);
    await runDelegatesCommand(deps, ctxOf(stub));

    assert.ok(stub.registrations.shortcuts.has("ctrl+alt+i"));
    assert.strictEqual(stub.registrations.shortcuts.has(DEFAULT_INSPECT_SHORTCUT), false);
    const lines = widgetFactory(stub)(makeStubTui(), plainTheme).render(80);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(lines[1]?.includes("ctrl+alt+i"), EffectArray.join(lines, "\n"));

    fireShortcut(stub, "ctrl+alt+i");
    await waitFor(() => stub.customCalls.length === 1, "the configured shortcut mounted");
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the overlay command refuses when the inspector is off", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: async () => liveView() }));
    fireOverlayCommand(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(stub.customCalls.length, 0);
    assert.strictEqual(stub.entries.length, 0);
    assert.strictEqual(stub.widgetCalls.length, 0);
    assert.deepStrictEqual(
      EffectArray.map(stub.notices, (notice) => [notice.message, notice.severity]),
      [["inspector is off — run /delegates to turn it on", "warning"]],
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the overlay command opens the overlay when activated", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    const before = stub.entries.length;
    fireOverlayCommand(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay command mounted");
    assert.strictEqual(stub.entries.length, before);
    assert.ok(stub.notices.length === 0);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the mount registers its close handle with the activation", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { call } = mountOverlay(stub);

    await teardownInspector();
    assert.strictEqual(call.doneCalls, 1);
    assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);

    await teardownInspector();
    assert.strictEqual(call.doneCalls, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("closing the overlay keeps the strip and writes no notice", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    const widgetCalls = stub.widgetCalls.length;
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { call, component } = mountOverlay(stub);

    component.handleInput("\x1b");
    assert.strictEqual(call.doneCalls, 1);
    assert.strictEqual(stub.widgetCalls.length, widgetCalls);
    assert.strictEqual(stub.notices.length, 0);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a publication repaints the open overlay", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView("first"), liveView("second")]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { tui, component } = mountOverlay(stub);
    component.render(80);
    assert.strictEqual(tui.renders, 0);
    component.handleInput("\r");

    const rendersBeforePush = tui.renders;
    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(
      () => tui.renders === rendersBeforePush + 1,
      "the publication repainted the overlay",
      2_000,
    );
    assert.ok(
      EffectArray.some(component.render(80), (line) => EffectString.includes(line, "second")),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the action status line survives the push that settles the row", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const run = await runIn(
    runtime,
    launch(
      { kind: "single", agent: "deployer", task: "deploy it" },
      { runtime, catalogue: gatedCatalogue, host, waitMs: 10_000 },
    ),
  );
  const runId = run.view.runId;
  const waiting = view([
    runView({
      runId,
      status: "waiting",
      definition: "deployer",
      children: [childView({ child: 0, runId, agent: "deployer", status: "waiting" })],
    }),
  ]);
  const stopped = view([
    runView({
      runId,
      status: "stopped",
      definition: "deployer",
      children: [childView({ child: 0, runId, agent: "deployer", status: "stopped" })],
    }),
  ]);
  const views = sequence([waiting, stopped]);
  const fake = fakeObservations();
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { component } = mountOverlay(stub);

    component.handleInput("s");
    await waitFor(
      () =>
        EffectArray.some(component.render(80), (line) =>
          EffectString.includes(line, `stopped run ${runId}`),
        ),
      "the action line landed",
      2_000,
    );

    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(
      () =>
        EffectArray.some(
          component.render(80),
          (line) =>
            EffectString.includes(line, `${runId} ·`) || EffectString.includes(line, "· stopped"),
        ),
      "the settling push landed",
      2_000,
    );
    assert.ok(
      EffectArray.some(component.render(80), (line) =>
        EffectString.includes(line, `stopped run ${runId}`),
      ),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a gate on a waiting child is approved through the parent run", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const childRun = "run:fan:child:0";
  const current = view(
    [
      runView({
        runId: "run:fan",
        definition: "fanout",
        status: "waiting",
        gates: ["deploy"],
        children: [childView({ child: 0, runId: childRun, agent: "deployer", status: "waiting" })],
      }),
    ],
    [gateOf({ runId: "run:fan", gate: "deploy", childRunIds: [childRun] })],
  );
  const targets: unknown[] = [];
  try {
    const deps: InspectorCommandDeps = {
      ...depsOf(stub, runtime, { view: async () => current }),
      action: (input) => {
        targets.push(input.target);
        return Promise.resolve({ ok: true, message: "approved gate deploy" });
      },
    };
    registerOverlay(stub, deps);
    await runDelegatesCommand(deps, ctxOf(stub));
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { component } = mountOverlay(stub);

    component.handleInput("\r");
    component.handleInput("\x1b[B");
    assert.strictEqual(
      EffectArray.some(component.render(80), (line) => EffectString.includes(line, "deployer")),
      true,
    );
    component.handleInput("a");

    assert.deepStrictEqual(targets, [
      { rowId: `child:${childRun}`, runId: "run:fan", gate: "deploy" },
    ]);
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a late action result writes no status line after the overlay closes", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  let settle: ((result: ActionResult) => void) | undefined;
  try {
    const deps: InspectorCommandDeps = {
      ...depsOf(stub, runtime, { observe: fake, view: views.read }),
      action: () =>
        new Promise<ActionResult>((resolve) => {
          settle = resolve;
        }),
    };
    registerOverlay(stub, deps);
    await runDelegatesCommand(deps, ctxOf(stub));
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const first = mountOverlay(stub);
    first.component.handleInput("s");
    first.component.handleInput("\x1b");
    assert.strictEqual(first.call.doneCalls, 1);

    settle?.({ ok: true, message: "stopped run run:a" });
    await Promise.resolve();
    await Promise.resolve();

    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 2, "the overlay reopened");
    const lines = mountOverlay(stub).component.render(80);
    assert.ok(
      !EffectArray.some(lines, (line) => EffectString.includes(line, "stopped run run:a")),
      EffectArray.join(lines, "\n"),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a rejected action is logged and leaves no status line", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const log = recordingLog();
  const runtime = await openRuntime(log.sink);
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    const deps: InspectorCommandDeps = {
      ...depsOf(stub, runtime, { observe: fake, view: views.read }),
      action: () => Promise.reject(new Error("boom")),
    };
    registerOverlay(stub, deps);
    await runDelegatesCommand(deps, ctxOf(stub));
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { component } = mountOverlay(stub);
    component.handleInput("s");

    await waitFor(
      () =>
        EffectArray.filter(log.entries, (entry) => entry.code === "inspector.action_failed")
          .length > 0,
      "the rejected action was logged",
    );
    const failures = EffectArray.filter(
      log.entries,
      (entry) => entry.code === "inspector.action_failed",
    );
    assert.strictEqual(failures.length, 1);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(String(failures[0]?.fields.detail).includes("boom"), jsonText(failures));
    assert.ok(
      !EffectArray.some(component.render(80), (line) => EffectString.includes(line, "stopped run")),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a second verb while one is in flight is dispatched and the last result wins", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const gated = view(
    [],
    [gateOf({ gate: "deploy", requestedAt: 1_000 }), gateOf({ gate: "smoke", requestedAt: 2_000 })],
  );
  const views = sequence([gated]);
  const pending: ((result: ActionResult) => void)[] = [];
  const targets: string[] = [];
  try {
    const deps: InspectorCommandDeps = {
      ...depsOf(stub, runtime, { observe: fake, view: views.read }),
      action: (input) => {
        targets.push(input.target.gate ?? input.target.runId);
        return new Promise<ActionResult>((resolve) => {
          pending.push(resolve);
        });
      },
    };
    registerOverlay(stub, deps);
    await runDelegatesCommand(deps, ctxOf(stub));
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { component } = mountOverlay(stub);

    component.handleInput("a");
    component.handleInput("\x1b[B");
    component.handleInput("a");
    assert.deepStrictEqual(targets, ["deploy", "smoke"]);
    assert.strictEqual(pending.length, 2);

    // The second gate resolves first; the first must not overwrite it.
    pending[1]?.({ ok: true, message: "approved gate smoke on run run:r1" });
    await Promise.resolve();
    await Promise.resolve();
    pending[0]?.({ ok: true, message: "approved gate deploy on run run:r1" });
    await Promise.resolve();
    await Promise.resolve();

    const lines = component.render(80);
    assert.ok(
      EffectArray.some(lines, (line) => EffectString.includes(line, "approved gate smoke")),
      EffectArray.join(lines, "\n"),
    );
    assert.ok(
      !EffectArray.some(lines, (line) => EffectString.includes(line, "approved gate deploy")),
      EffectArray.join(lines, "\n"),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("three toggles append three markers", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView("one"), liveView("two"), liveView("three")]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    await runDelegatesCommand(deps, ctxOf(stub));
    await runDelegatesCommand(deps, ctxOf(stub));
    await runDelegatesCommand(deps, ctxOf(stub));
    assert.deepStrictEqual(
      EffectArray.map(
        markerEntries(stub),
        (entry) => (entry as { data?: { active?: boolean } }).data,
      ),
      [{ active: true }, { active: false }, { active: true }],
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("the footer line follows the toggle", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView("one"), liveView("one")]);
  try {
    const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
    await runDelegatesCommand(deps, ctxOf(stub));
    const on = stub.statusCalls.at(-1);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(on?.text?.startsWith("delegates ") === true);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(on?.text?.includes(DEFAULT_INSPECT_SHORTCUT) === true);
    await runDelegatesCommand(deps, ctxOf(stub));
    assert.strictEqual(stub.statusCalls.at(-1)?.text, "delegates off · /delegates");
    assert.deepStrictEqual(
      EffectArray.map(stub.statusCalls, (call) => call.key),
      ["delegates", "delegates"],
    );
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a forced close writes exactly one notice", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  try {
    registerOverlay(stub, depsOf(stub, runtime, { observe: fake, view: views.read }));
    await runDelegatesCommand(
      depsOf(stub, runtime, { observe: fake, view: views.read }),
      ctxOf(stub),
    );
    fireShortcut(stub);
    await waitFor(() => stub.customCalls.length === 1, "the overlay mounted");
    const { call } = mountOverlay(stub);
    await Effect.runPromise(Effect.promise(() => runtime.close()));

    await waitFor(() => stub.notices.length === 1, "the forced-close notice", 3_000);
    assert.strictEqual(stub.notices[0]?.severity, "warning");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(stub.notices[0]?.message.includes("the session closed"));
    assert.strictEqual(call.doneCalls, 1);
    assert.strictEqual(stub.widgetCalls.at(-1)?.content, undefined);
    assert.deepStrictEqual(fake.attached(), []);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(stub.notices.length, 1);
  } finally {
    await reset();
    await runtime.close();
  }
});

const requestNotice = (): RequestNotice => ({
  id: "request:run:1:12:c1",
  runId: "run:1",
  childRunId: "run:1",
  requestId: "12:c1",
  prompt: EffectString.repeat("x", 400),
  options: [
    { label: "staging", description: null, recommended: false },
    { label: "production", description: null, recommended: false },
  ],
  allowOther: true,
  deadline: 1_000,
});

it("the Pi surface posts one bounded toast and one follow-up message", () => {
  const stub = makeStubPi();
  stub.activate();
  const host = hostFor(stub.api, ctxOf(stub));
  host.notifyRequest(requestNotice());

  assert.strictEqual(stub.notices.length, 1);
  assert.deepStrictEqual(stub.notices[0], {
    message: `request 12:c1 asks: ${EffectString.repeat("x", 120)}`,
    severity: "warning",
  });

  assert.strictEqual(stub.messages.length, 1);
  const sent = stub.messages[0]?.message as {
    readonly customType: string;
    readonly content: string;
    readonly details: unknown;
  };
  assert.strictEqual(sent.customType, "delegates.request");
  assert.deepStrictEqual(sent.details, { runId: "run:1", requestId: "12:c1" });
  assert.ok(EffectString.includes(sent.content, '"prompt":"'), sent.content);
  assert.ok(EffectString.includes(sent.content, '"questions"'), sent.content);
  assert.ok(EffectString.includes(sent.content, "question tool when it exists"), sent.content);
  assert.ok(EffectString.includes(sent.content, "Do not answer for them"), sent.content);
  assert.ok(EffectString.includes(sent.content, '"action":"decline"'), sent.content);
  assert.ok(!EffectString.includes(sent.content, '"label":"staging"' + "x"), sent.content);
  assert.deepStrictEqual(stub.messages[0]?.options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });
});

it("a settle notice starts a turn, like a gate or a request", () => {
  const stub = makeStubPi();
  stub.activate();
  const host = hostFor(stub.api, ctxOf(stub));
  const notice: SettleNotice = {
    rows: [
      {
        runId: "run:1",
        definition: "scout",
        outcome: "answered",
        failure: null,
        parentRunId: null,
      },
    ],
  };
  host.notifySettled(notice);

  assert.strictEqual(stub.notices.length, 0);
  assert.strictEqual(stub.messages.length, 1);
  const sent = stub.messages[0]?.message as {
    readonly customType: string;
    readonly content: string;
    readonly details: unknown;
  };
  assert.strictEqual(sent.customType, "delegates.settled");
  assert.deepStrictEqual(sent.details, { runIds: ["run:1"] });
  assert.ok(EffectString.includes(sent.content, "1 run settled."), sent.content);
  assert.ok(
    EffectString.includes(sent.content, "end the turn when nothing is scheduled"),
    sent.content,
  );
  assert.deepStrictEqual(stub.messages[0]?.options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });
});

it("a request alert entry is read back on a reload", () => {
  const stub = makeStubPi();
  stub.activate();
  const host = hostFor(stub.api, ctxOf(stub));
  host.appendRequestAlert("request:run:1:12:c1");

  assert.deepStrictEqual([...host.readRequestAlerts()], ["request:run:1:12:c1"]);
});

it("an activation reports the read failure type when the layer fails to build", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const log = recordingLog();
  const runtime = await openRuntime(log.sink);
  const fake = fakeObservations();
  const deps = depsOf(stub, runtime, {
    observe: fake,
    view: () => Promise.reject(new Error("boom")),
  });
  try {
    await runDelegatesCommand(deps, ctxOf(stub));

    assert.deepStrictEqual(stub.entries, []);
    assert.strictEqual(stub.widgetCalls.length, 0);
    const recorded = Option.getOrUndefined(
      EffectArray.findFirst(log.entries, (entry) => entry.code === "inspector.read_failed"),
    );
    assert.ok(recorded !== undefined, "the read failure is recorded");
    assert.strictEqual(recorded.level, "error");
    assert.strictEqual(stub.notices.length, 1);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(stub.notices[0]?.message.includes("failed to start: boom"));
  } finally {
    await reset();
    await runtime.close();
  }
});

it("teardown detaches a sink before it interrupts the subscription when the overlay closes", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const events: string[] = [];
  const fake = fakeObservations({ onDetach: () => events.push("scope-closed") });
  const views = sequence([liveView("first"), liveView("second")]);
  const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
  try {
    await runDelegatesCommand(deps, ctxOf(stub));
    const repainting = { requestRender: () => events.push("detach") };
    widgetFactory(stub)(repainting, plainTheme).render(80);
    fake.push(RUN_INDEX_ADDRESS);
    await waitFor(() => views.reads() === 2, "the push published");

    await runDelegatesCommand(deps, ctxOf(stub));

    // Every sink detaches before the activation's scope closes its observations.
    const firstDetach = events.indexOf("detach");
    const firstClosed = events.indexOf("scope-closed");
    assert.ok(firstDetach >= 0, `the sink detached: ${jsonText(events)}`);
    assert.ok(firstClosed > firstDetach, `the scope closed after: ${jsonText(events)}`);
    assert.ok(EffectArray.every(events.slice(firstClosed), (event) => event === "scope-closed"));
    const after = events.length;
    fake.push(RUN_INDEX_ADDRESS);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(events.length, after, "the interrupted subscription repaints nothing");
  } finally {
    await reset();
    await runtime.close();
  }
});

it("one inspector is constructed per activation when two activations run", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([liveView()]);
  let builds = 0;
  const deps = depsOf(stub, runtime, {
    observe: fake,
    view: views.read,
    onEndFiber: () => {
      builds += 1;
    },
  });
  try {
    await runDelegatesCommand(deps, ctxOf(stub));
    assert.strictEqual(builds, 1);
    await runDelegatesCommand(deps, ctxOf(stub));
    await runDelegatesCommand(deps, ctxOf(stub));
    assert.strictEqual(builds, 2, "the second activation builds its own inspector");

    await Promise.all([
      runDelegatesCommand(deps, ctxOf(stub)),
      runDelegatesCommand(deps, ctxOf(stub)),
    ]);
    assert.strictEqual(builds, 3, "a de-duplicated double press adds no second inspector");
  } finally {
    await reset();
    await runtime.close();
  }
});

it("a second activation reads the store again instead of reusing the first snapshot", async () => {
  const stub = makeStubPi({ mode: "tui" });
  const runtime = await openRuntime();
  const fake = fakeObservations();
  const views = sequence([view([]), liveView()]);
  const deps = depsOf(stub, runtime, { observe: fake, view: views.read });
  try {
    await runDelegatesCommand(deps, ctxOf(stub));
    assert.strictEqual(views.reads(), 1);
    assert.strictEqual(stub.widgetCalls.length, 0, "the idle first snapshot mounts no strip");

    await runDelegatesCommand(deps, ctxOf(stub));
    await runDelegatesCommand(deps, ctxOf(stub));

    assert.strictEqual(views.reads(), 2, "the new activation read the store again");
    assert.ok(
      EffectString.includes(
        EffectArray.join(widgetFactory(stub)(makeStubTui(), plainTheme).render(80), "\n"),
        "deployer",
      ),
    );
  } finally {
    await reset();
    await runtime.close();
  }
});
