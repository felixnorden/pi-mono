import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { VimRouter } from "@ftrdotdev/pi-tui";
import { Effect, Fiber, ManagedRuntime, Stream } from "effect";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  endNotice,
  Inspector,
  type InspectorEnd,
  type InspectorService,
} from "../presentation/inspector.ts";
import { runInspectorAction, type ActionTarget } from "../presentation/actions.ts";
import {
  makeDelegatesOverlay,
  OVERLAY_OPTIONS,
  type OverlayVerb,
} from "../presentation/overlay.ts";
import type { InspectorSnapshot } from "../presentation/snapshot.ts";
import {
  makeDelegatesStrip,
  STRIP_KEY,
  STRIP_PLACEMENT,
  stripVisible,
} from "../presentation/strip.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { ObservationSeam } from "../runtime/observe.ts";
import type { Timers } from "../runtime/timers.ts";
import type { SessionView } from "../domain/view.ts";

/** The session-metadata key. Entries are appended, never removed, so the **last** one wins. */
export const ACTIVATION_ENTRY = "delegates.inspector";

/** `alt+i` is bound to nothing in the shipped defaults and decodes from raw `ESC i`. */
export const INSPECT_SHORTCUT = "alt+i";

/** The shared TUI settings file, owned by `packages/tui`. */
const TUI_CONFIG_FILE = "tui.json";

export const readActivation = (entries: readonly SessionEntry[]): boolean => {
  const last = entries
    .filter((entry) => entry.type === "custom" && entry.customType === ACTIVATION_ENTRY)
    .at(-1);
  const data =
    last?.type === "custom" ? (last.data as { active?: boolean } | undefined) : undefined;
  return data?.active === true;
};

export interface InspectorHost {
  readonly ui: Pick<ExtensionUIContext, "setWidget" | "custom" | "notify">;
  readonly mode: ExtensionContext["mode"];
  readonly appendActivation: (active: boolean) => void;
  readonly readActivation: () => boolean;
}

export interface InspectorOverrides {
  readonly observe?: ObservationSeam;
  readonly now?: () => number;
  readonly timers?: Timers;
  readonly view?: () => Promise<SessionView>;
}

export interface InspectorCommandDeps {
  readonly runtime: () => SessionRuntime | undefined;
  readonly host: (ctx: ExtensionContext) => InspectorHost;
  /** Test seam: observation, clock and view overrides for the owner. */
  readonly inspector?: InspectorOverrides;
}

/** One activation: one layer, one subscription, one sink registry, one cached snapshot. */
interface Activation {
  readonly host: InspectorHost;
  readonly layer: ManagedRuntime.ManagedRuntime<Inspector, unknown>;
  readonly service: InspectorService;
  readonly runtime: SessionRuntime;
  readonly sinks: Map<string, () => void>;
  latest: InspectorSnapshot;
  /** The last action's line: persists until the next action or the overlay closes. */
  statusLine: string | null;
  subscription: Fiber.Fiber<void, unknown> | undefined;
  stripMounted: boolean;
  stripRender: (() => void) | undefined;
  stripSink: (() => void) | undefined;
}

let activation: Activation | undefined;

/** The host seam: the extension API is the only writer of the marker. */
export const hostFor = (pi: ExtensionAPI, ctx: ExtensionContext): InspectorHost => ({
  ui: ctx.ui,
  mode: ctx.mode,
  appendActivation: (active) => {
    pi.appendEntry(ACTIVATION_ENTRY, { active });
  },
  readActivation: () => readActivation(ctx.sessionManager.getEntries()),
});

const messageOf = (error: unknown): string => {
  if (error instanceof Error) {
    const cause = (error as { readonly cause?: unknown }).cause;
    if (cause instanceof Error) return cause.message;
    if (typeof cause === "string") return cause;
    return error.message;
  }
  return String(error);
};

const readVimEnabled = async (): Promise<boolean> => {
  try {
    const raw = await readFile(join(getAgentDir(), TUI_CONFIG_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { readonly vim?: unknown }).vim === true
    );
  } catch {
    return false;
  }
};

const readVimRouter = async (): Promise<VimRouter["Service"]> => {
  const enabled = await readVimEnabled();
  return Effect.runSync(
    Effect.service(VimRouter).pipe(Effect.provide(VimRouter.make(() => enabled))),
  );
};

const registerSink = (current: Activation, key: string, sink: () => void): (() => void) => {
  current.sinks.set(key, sink);
  return () => {
    if (current.sinks.get(key) === sink) current.sinks.delete(key);
  };
};

const unmountStrip = (current: Activation): void => {
  current.host.ui.setWidget(STRIP_KEY, undefined);
  current.stripMounted = false;
  current.stripRender = undefined;
  current.stripSink?.();
  current.stripSink = undefined;
};

const mountStrip = (current: Activation): void => {
  current.stripMounted = true;
  current.host.ui.setWidget(
    STRIP_KEY,
    (tui: { requestRender: () => void }, theme) => {
      current.stripRender = () => tui.requestRender();
      current.stripSink = registerSink(current, "strip", () => current.stripRender?.());
      return makeDelegatesStrip({ getSnapshot: () => current.latest, theme });
    },
    { placement: STRIP_PLACEMENT },
  );
};

/** One publication: store it, then keep every mounted surface in step. */
const publish = (current: Activation, next: InspectorSnapshot): void => {
  current.latest = next;
  if (stripVisible(next)) {
    if (!current.stripMounted) mountStrip(current);
  } else if (current.stripMounted) {
    unmountStrip(current);
  }
  // A publication repaints mounted surfaces; it never runs the overlay's close handle.
  for (const [key, sink] of current.sinks) {
    if (key !== "overlay:close") sink();
  }
};

const activate = async (
  deps: InspectorCommandDeps,
  host: InspectorHost,
  options: { readonly writeMarker: boolean },
): Promise<void> => {
  const runtime = deps.runtime();
  if (runtime === undefined) return;
  const alreadyMarked = host.readActivation();
  const layer = ManagedRuntime.make(Inspector.layer({ runtime, ...deps.inspector }));
  let service: InspectorService;
  let snapshot: InspectorSnapshot;
  try {
    service = await layer.runPromise(
      Effect.gen(function* () {
        return yield* Inspector;
      }),
    );
    snapshot = await layer.runPromise(service.snapshot);
  } catch (error) {
    await layer.dispose().catch(() => undefined);
    const line = endNotice({
      kind: "runtime-ended",
      reason: `failed to start: ${messageOf(error)}`,
    });
    if (line !== undefined) host.ui.notify(line, "warning");
    return;
  }

  const current: Activation = {
    host,
    layer,
    service,
    runtime,
    sinks: new Map(),
    latest: snapshot,
    statusLine: null,
    subscription: undefined,
    stripMounted: false,
    stripRender: undefined,
    stripSink: undefined,
  };
  activation = current;
  if (options.writeMarker && !alreadyMarked) host.appendActivation(true);
  if (stripVisible(snapshot)) mountStrip(current);
  current.subscription = layer.runFork(
    Stream.runForEach(Stream.drop(service.changes, 1), (next) =>
      Effect.sync(() => publish(current, next)),
    ),
  );
  layer.runFork(
    Stream.runForEach(service.end, (end) => Effect.sync(() => handleEnd(current, end))),
  );
};

/** The one forced-close notice, written once, before the layer is disposed. */
const announceEnd = (host: InspectorHost, end: InspectorEnd): void => {
  const line = endNotice(end);
  if (line !== undefined) host.ui.notify(line, "warning");
};

/** A runtime end writes one notice and tears every surface down once. */
const handleEnd = (current: Activation, end: InspectorEnd): void => {
  if (activation !== current || end.kind !== "runtime-ended") return;
  announceEnd(current.host, end);
  void teardownInspector({ markOff: false });
};

/**
 * Toggles: a live activation tears down, otherwise a fresh owner is
 * provisioned, the marker is written and the strip is mounted.
 */
export const runDelegatesCommand = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
): Promise<void> => {
  const host = deps.host(ctx);
  if (host.mode !== "tui") return;
  if (activation !== undefined) {
    await teardownInspector();
    return;
  }
  await activate(deps, host, { writeMarker: true });
};

/** The row a write addresses: a gate row names gate and run, a run row names its run. */
const targetOf = (snapshot: InspectorSnapshot, rowId: string): ActionTarget | undefined => {
  const gate = snapshot.gates.find((candidate) => candidate.id === rowId);
  if (gate !== undefined) return { rowId, runId: gate.runId, gate: gate.gate };
  const row = snapshot.rows.find((candidate) => candidate.id === rowId);
  return row === undefined ? undefined : { rowId, runId: row.runId };
};

/** One keypress, one write; the line lands when the write returns, never before. */
const dispatchAction = (current: Activation, rowId: string, verb: OverlayVerb): void => {
  if (verb === "inspect") return;
  const target = targetOf(current.latest, rowId);
  if (target === undefined) return;
  void runInspectorAction({
    runtime: current.runtime,
    target,
    verb,
    refresh: () => current.layer.runPromise(current.service.refresh),
  }).then((result) => {
    current.statusLine = result.message;
    current.sinks.get("overlay:render")?.();
  });
};

export type SessionStartReason = "startup" | "reload" | "new" | "resume" | "fork";

/** Restoring is a reason test plus the last marker entry, nothing else. */
export const shouldRestore = (
  reason: SessionStartReason,
  entries: readonly SessionEntry[],
): boolean => reason !== "new" && reason !== "fork" && readActivation(entries);

/**
 * Restore at session start: a fork copies the marker but shows nothing, so it
 * appends `{ active: false }`; every other allowed reason provisions a fresh
 * owner layer when the last marker is active.
 */
export const restoreInspector = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
  event: { readonly reason: SessionStartReason },
): Promise<void> => {
  const host = deps.host(ctx);
  if (event.reason === "fork" && host.readActivation()) host.appendActivation(false);
  if (!shouldRestore(event.reason, ctx.sessionManager.getEntries())) return;
  if (activation !== undefined) return;
  await activate(deps, host, { writeMarker: false });
};

/** A branch move can change which entries the branch carries, including the marker. */
export const syncInspectorBranch = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
): Promise<void> => {
  const host = deps.host(ctx);
  const active = host.readActivation();
  if (active && activation === undefined) {
    await activate(deps, host, { writeMarker: false });
    return;
  }
  if (!active && activation !== undefined) await teardownInspector({ markOff: false });
};

/** Both doors to the overlay: the command refuses when off, the shortcut is inert. */
export const openInspectorOverlay = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
  options: { readonly refuse: boolean },
): Promise<void> => {
  const host = deps.host(ctx);
  if (host.mode !== "tui") return;
  const current = activation;
  if (current === undefined) {
    if (options.refuse) {
      host.ui.notify("inspector is off — run /delegates to turn it on", "warning");
    }
    return;
  }
  const vim = await readVimRouter();
  await host.ui.custom<undefined>(
    (tui, theme, _kb, done) => {
      let closed = false;
      let unregister: (() => void) | undefined;
      let unregisterRepaint: (() => void) | undefined;
      const close = (): void => {
        if (closed) return;
        closed = true;
        unregister?.();
        unregister = undefined;
        unregisterRepaint?.();
        unregisterRepaint = undefined;
        current.statusLine = null;
        done(undefined);
      };
      unregister = registerSink(current, "overlay:close", close);
      unregisterRepaint = registerSink(current, "overlay:render", () => tui.requestRender());
      const overlay = makeDelegatesOverlay({
        getSnapshot: () => current.latest,
        theme,
        router: vim,
        requestRender: () => tui.requestRender(),
        statusLine: () => current.statusLine,
        onAction: (rowId, verb) => dispatchAction(current, rowId, verb),
        onClose: close,
      });
      return {
        render: (width: number) => overlay.render(width),
        invalidate: () => overlay.invalidate(),
        handleInput: (data: string) => {
          overlay.handleInput(data);
          tui.requestRender();
        },
      };
    },
    { overlay: true, overlayOptions: () => OVERLAY_OPTIONS },
  );
};

/** The only two registrations for the overlay: `/delegates:overlay` and `alt+i`. */
export const registerInspectorOverlay = (pi: ExtensionAPI, deps: InspectorCommandDeps): void => {
  pi.registerCommand("delegates:overlay", {
    description: "Open the delegates inspector overlay",
    handler: (_args, ctx) => openInspectorOverlay(deps, ctx, { refuse: true }),
  });
  pi.registerShortcut(INSPECT_SHORTCUT, {
    description: "Delegates: open the inspector overlay",
    handler: (ctx) => openInspectorOverlay(deps, ctx, { refuse: false }),
  });
};

/** Remove the overlay, the strip, the subscription, then dispose the layer. Idempotent. */
export const teardownInspector = async (
  options: {
    readonly markOff?: boolean;
  } = {},
): Promise<void> => {
  const current = activation;
  if (current === undefined) return;
  activation = undefined;
  if (options.markOff !== false) current.host.appendActivation(false);
  const closeOverlay = current.sinks.get("overlay:close");
  closeOverlay?.();
  current.sinks.delete("overlay:close");
  unmountStrip(current);
  for (const [key, sink] of current.sinks) {
    if (key !== "overlay:close") sink();
  }
  current.sinks.clear();
  if (current.subscription !== undefined) {
    await current.layer.runPromise(Fiber.interrupt(current.subscription)).catch(() => undefined);
  }
  await current.layer.dispose();
};
