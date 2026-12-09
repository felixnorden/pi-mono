/* oxlint-disable effecttsgo/node-builtin-import -- a synchronous helper or host callback, with no Effect runtime to take Path or FileSystem from */
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { VimRouter } from "@ftrdotdev/pi-tui";
import {
  Array as EffectArray,
  Effect,
  Fiber,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { endNotice, InspectorReadFailed, type InspectorEnd } from "../presentation/inspector.ts";
import { openInspectorActivation, type InspectorActivation } from "../layers.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import {
  runInspectorAction,
  targetLabel,
  type ActionResult,
  type ActionTarget,
} from "../presentation/actions.ts";
import {
  makeDelegatesOverlay,
  OVERLAY_OPTIONS,
  type OverlayVerb,
} from "../presentation/overlay.ts";
import type { InspectorSnapshot } from "../presentation/snapshot.ts";
import { activeStatus, isIdle, offStatus, STATUS_KEY } from "../presentation/status.ts";
import { makeDelegatesStrip, STRIP_KEY, STRIP_PLACEMENT } from "../presentation/strip.ts";
import {
  gateAgentMessage,
  gateNotice,
  requestAgentMessage,
  requestToastLine,
  type GateNotice,
  settleAgentMessage,
  type RequestNotice,
} from "../presentation/wording.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { errorFields, nullLogSink, type LogSink } from "../runtime/log.ts";
import { DEFAULT_INSPECT_SHORTCUT } from "../presentation/shortcut.ts";
import type { ObservationSeam } from "../runtime/observe.ts";
import type { Timers } from "../runtime/clock.ts";
import type { SessionView } from "../domain/view.ts";
import type { GateAlertHost } from "./gate-alerts.ts";
import type { SettleAlertHost } from "./settle-alerts.ts";
import type { RequestAlertHost } from "./request-alerts.ts";

/** The session-metadata key. Entries are appended, never removed, so the **last** one wins. */
export const ACTIVATION_ENTRY = "delegates.inspector";

/** One announced gate id per entry; a reload reads them back before it starts the watcher. */
export const GATE_ALERT_ENTRY = "delegates.gate-alert";

/** One announced request id per entry, read back on a reload like the gate entries. */
export const REQUEST_ALERT_ENTRY = "delegates.request-alert";

/** The shared TUI settings file, owned by `packages/tui`. */
const TUI_CONFIG_FILE = "tui.json";

/**
 * A flag read from parsed JSON. Only the boolean `true` counts as on: a
 * missing, `"true"`, or `1` value reads as off.
 */
const readFlag = Schema.is(Schema.Literal(true));

export const readActivation = (entries: readonly SessionEntry[]): boolean => {
  const last = EffectArray.filter(
    entries,
    (entry) => entry.type === "custom" && entry.customType === ACTIVATION_ENTRY,
  ).at(-1);
  const data = last?.type === "custom" ? last.data : undefined;
  return Predicate.isObject(data) && readFlag(data.active);
};

/** True when the session carries at least one activation marker, on or off. */
export const hasActivationEntry = (entries: readonly SessionEntry[]): boolean => {
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === ACTIVATION_ENTRY) return true;
  }
  return false;
};

/** Gate ids already announced through this session's metadata. */
export const readGateAlerts = (entries: readonly SessionEntry[]): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== GATE_ALERT_ENTRY) continue;
    const data = entry.data;
    if (Predicate.isObject(data) && typeof data.gateId === "string") ids.add(data.gateId);
  }
  return ids;
};

/** Request ids already announced through this session's metadata. */
export const readRequestAlerts = (entries: readonly SessionEntry[]): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== REQUEST_ALERT_ENTRY) continue;
    const data = entry.data;
    if (Predicate.isObject(data) && typeof data.requestId === "string") {
      ids.add(data.requestId);
    }
  }
  return ids;
};

export interface InspectorHost extends GateAlertHost, RequestAlertHost, SettleAlertHost {
  readonly ui: Pick<ExtensionUIContext, "setWidget" | "custom" | "notify" | "setStatus">;
  readonly mode: ExtensionContext["mode"];
  readonly appendActivation: (active: boolean) => void;
  readonly readActivation: () => boolean;
  /** One warning toast and one parent-agent message per newly pending gate. */
  readonly notifyGate: (gate: GateNotice, shortcut: string) => void;
}

export interface InspectorOverrides {
  readonly observe?: ObservationSeam;
  readonly now?: () => number;
  readonly timers?: Timers;
  readonly view?: () => Promise<SessionView>;
}

export interface InspectorCommandDeps {
  /** The current handle; absent before a session opens or after it closes. */
  readonly session: Ref.Ref<HandleAccessor | undefined>;
  readonly host: (ctx: ExtensionContext) => InspectorHost;
  /** The resolved overlay shortcut; defaults to `ctrl+space`. */
  readonly shortcut?: string;
  /** Test seam: observation, clock and view overrides for the owner. */
  readonly inspector?: InspectorOverrides;
  /** Test seam: the write runner; defaults to `runInspectorAction`. */
  readonly action?: (input: Parameters<typeof runInspectorAction>[0]) => Promise<ActionResult>;
}

/** One activation: one service, one subscription, one sink registry, one cached snapshot. */
interface Activation extends InspectorActivation {
  readonly host: InspectorHost;
  readonly shortcut: string;
  readonly runtime: SessionRuntime;
  readonly sinks: Map<string, () => void>;
  latest: InspectorSnapshot;
  /** The last footer line written, so an unchanged publication writes nothing. */
  lastStatus: string | undefined;
  /** The last action's line: persists until the next action or the overlay closes. */
  statusLine: string | null;
  subscription: Fiber.Fiber<void, never> | undefined;
  stripMounted: boolean;
  stripRender: (() => void) | undefined;
  stripSink: (() => void) | undefined;
}

let activation: Activation | undefined;
/** One lifecycle operation at a time: activation, restore, branch sync and teardown. */
let operation: Promise<void> = Promise.resolve();

const serial = <T>(run: () => Promise<T>): Promise<T> => {
  const next = operation.then(run, run);
  operation = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

/** The host seam: the extension API is the only writer of the marker. */
export const hostFor = (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  log: () => LogSink = () => nullLogSink,
): InspectorHost => ({
  ui: ctx.ui,
  mode: ctx.mode,
  appendActivation: (active) => {
    pi.appendEntry(ACTIVATION_ENTRY, { active });
  },
  readActivation: () => readActivation(ctx.sessionManager.getEntries()),
  readGateAlerts: () => readGateAlerts(ctx.sessionManager.getEntries()),
  appendGateAlert: (gateId) => {
    pi.appendEntry(GATE_ALERT_ENTRY, { gateId });
  },
  readRequestAlerts: () => readRequestAlerts(ctx.sessionManager.getEntries()),
  appendRequestAlert: (requestId) => {
    pi.appendEntry(REQUEST_ALERT_ENTRY, { requestId });
  },
  notifyRequest: (notice: RequestNotice) => {
    try {
      ctx.ui.notify(requestToastLine(notice), "warning");
    } catch (error) {
      log().write("warn", "inspector.notify_failed", {
        requestId: notice.requestId,
        surface: "ui",
        ...errorFields(error),
      });
    }
    try {
      pi.sendMessage(
        {
          customType: "delegates.request",
          content: requestAgentMessage(notice),
          display: true,
          details: { runId: notice.runId, requestId: notice.requestId },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch (error) {
      // The toast already landed; a host that refuses messages must not fail the view.
      log().write("warn", "inspector.notify_failed", {
        requestId: notice.requestId,
        surface: "agent",
        ...errorFields(error),
      });
    }
  },
  notifySettled: (notice, omitted = 0) => {
    try {
      // A settle is the signal an orchestrator waits for, so it may start a turn,
      // exactly as a gate alert or a request alert does.
      pi.sendMessage(
        {
          customType: "delegates.settled",
          content: settleAgentMessage(notice, omitted),
          display: true,
          details: { runIds: EffectArray.map(notice.rows, (row) => row.runId) },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch (error) {
      // `pi.sendMessage` is fire-and-forget: it returns a promise whose rejection the host
      // swallows, so only a synchronous throw — an inactive session refusing the append —
      // reaches this line.
      log().write("warn", "settle.notify_failed", {
        runs: EffectArray.join(
          EffectArray.map(notice.rows, (row) => row.runId),
          ",",
        ),
        ...errorFields(error),
      });
    }
  },
  notifyGate: (gate, shortcut) => {
    try {
      ctx.ui.notify(gateNotice(gate), "warning");
    } catch (error) {
      log().write("warn", "inspector.notify_failed", {
        gateId: gate.id,
        surface: "ui",
        ...errorFields(error),
      });
    }
    try {
      pi.sendMessage(
        {
          customType: "delegates.gate",
          content: gateAgentMessage(gate, shortcut),
          display: true,
          details: { runId: gate.runId, gate: gate.gate },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch (error) {
      // The toast already landed; a host that refuses messages must not fail the view.
      log().write("warn", "inspector.notify_failed", {
        gateId: gate.id,
        surface: "agent",
        ...errorFields(error),
      });
    }
  },
});

const messageOf = (error: unknown): string => {
  if (error instanceof Error) {
    const cause = error.cause;
    if (cause instanceof Error) return cause.message;
    if (typeof cause === "string") return cause;
    return error.message;
  }
  return String(error);
};

const readVimEnabled = async (): Promise<boolean> => {
  try {
    const raw = await readFile(join(getAgentDir(), TUI_CONFIG_FILE), "utf8");
    const parsed: unknown = Option.getOrUndefined(
      Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(raw),
    );
    return Predicate.isObject(parsed) && readFlag(parsed.vim);
  } catch {
    return false;
  }
};

const readVimRouter = async (): Promise<VimRouter["Service"]> => {
  const enabled = await readVimEnabled();
  return VimRouter.make(() => enabled);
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
      return makeDelegatesStrip({
        getSnapshot: () => current.latest,
        theme,
        shortcut: current.shortcut,
      });
    },
    { placement: STRIP_PLACEMENT },
  );
};

/** The strip is a live-work surface: mount it when a counter turns non-zero, hide it when idle. */
const syncStrip = (current: Activation): void => {
  if (isIdle(current.latest.counts)) {
    if (current.stripMounted) unmountStrip(current);
    return;
  }
  if (!current.stripMounted) mountStrip(current);
};

/**
 * Writes the footer line only when it changed. Both high-frequency paths — a
 * publication and an activation — go through here; an unchanged snapshot costs
 * no repaint. The restore path writes once per session bind and stays outside
 * this cache: a reload clears the host footer, so the line must be re-asserted
 * rather than skipped.
 */
const writeStatus = (current: Activation, text: string): void => {
  if (current.lastStatus === text) return;
  current.lastStatus = text;
  current.host.ui.setStatus(STATUS_KEY, text);
};

/** A gate is announced by the session watcher, not by an activation. */
const publish = (current: Activation, next: InspectorSnapshot): void => {
  current.latest = next;
  writeStatus(current, activeStatus(next.counts, current.shortcut));
  syncStrip(current);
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
  if (host.mode !== "tui") return;
  const handle = Ref.getUnsafe(deps.session);
  if (handle?.run === undefined) return;
  const runtime = handle.runtime;
  const alreadyMarked = host.readActivation();
  let opened: InspectorActivation;
  let snapshot: InspectorSnapshot;
  try {
    opened = await Effect.runPromise(
      openInspectorActivation({ ...handle, run: handle.run }, deps.inspector ?? {}),
    );
    snapshot = await Effect.runPromise(opened.service.snapshot);
  } catch (error) {
    // The failure keeps its type: a read that failed says so, in one log entry.
    if (Schema.is(InspectorReadFailed)(error)) {
      runtime.log.write("error", "inspector.read_failed", errorFields(error));
    }
    const line = endNotice({
      kind: "runtime-ended",
      reason: `failed to start: ${messageOf(error)}`,
    });
    if (line !== undefined) host.ui.notify(line, "warning");
    return;
  }
  const service = opened.service;

  const current: Activation = {
    host,
    shortcut: deps.shortcut ?? DEFAULT_INSPECT_SHORTCUT,
    service,
    run: opened.run,
    fork: opened.fork,
    interrupt: opened.interrupt,
    close: opened.close,
    runtime,
    sinks: new Map(),
    latest: snapshot,
    lastStatus: undefined,
    statusLine: null,
    subscription: undefined,
    stripMounted: false,
    stripRender: undefined,
    stripSink: undefined,
  };
  activation = current;
  if (options.writeMarker && !alreadyMarked) host.appendActivation(true);
  writeStatus(current, activeStatus(snapshot.counts, current.shortcut));
  syncStrip(current);
  current.subscription = await current.fork(
    Stream.runForEach(
      // The replay is the snapshot this activation already shows; a publication that
      // landed before the fork started is a replay too, so drop by revision, once.
      Stream.dropWhile(service.changes, (next) => next.revision <= snapshot.revision),
      (next) => Effect.sync(() => publish(current, next)),
    ),
  );
  await current.fork(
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
  await serial(async () => {
    const host = deps.host(ctx);
    if (host.mode !== "tui") return;
    if (activation !== undefined) {
      await teardownActivation();
      return;
    }
    await activate(deps, host, { writeMarker: true });
  });
};

/** The row a write addresses: a gate row names gate and run, a run row names its run. */
const targetOf = (snapshot: InspectorSnapshot, rowId: string): ActionTarget | undefined => {
  const gate = Option.getOrUndefined(
    EffectArray.findFirst(snapshot.gates, (candidate) => candidate.id === rowId),
  );
  if (gate !== undefined) return { rowId, runId: gate.runId, gate: gate.gate };
  const row = Option.getOrUndefined(
    EffectArray.findFirst(snapshot.rows, (candidate) => candidate.id === rowId),
  );
  if (row === undefined) return undefined;
  // One gate on a waiting row is actionable there: route to the gate's owner run,
  // which is the parent run for a fanout or review child.
  if (row.gates.length === 1) {
    const gateName = row.gates[0];
    if (gateName === undefined) return undefined;
    const owned = Option.getOrUndefined(
      EffectArray.findFirst(
        snapshot.gates,
        (candidate) =>
          candidate.gate === gateName &&
          (candidate.runId === row.runId || candidate.childRunIds.includes(row.runId)),
      ),
    );
    if (owned !== undefined) return { rowId, runId: owned.runId, gate: owned.gate };
  }
  return { rowId, runId: row.runId };
};

/** One keypress, one write; the line lands when the write returns, never before. */
const dispatchAction = (
  current: Activation,
  action: (input: Parameters<typeof runInspectorAction>[0]) => Promise<ActionResult>,
  rowId: string,
  verb: OverlayVerb,
  isOpen: () => boolean,
): void => {
  const target = targetOf(current.latest, rowId);
  if (target === undefined) return;
  void action({
    runtime: current.runtime,
    target,
    verb,
    refresh: () => current.run(current.service.refresh),
  })
    .then((result) => {
      // The overlay may have closed, or the activation may have been replaced,
      // while the write was in flight: a late line must not reappear.
      if (!isOpen() || activation !== current) return;
      current.statusLine = result.message;
      current.sinks.get("overlay:render")?.();
    })
    .catch((error: unknown) => {
      current.runtime.log.write("warn", "inspector.action_failed", {
        target: targetLabel(target),
        ...errorFields(error),
      });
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
  await serial(async () => {
    const host = deps.host(ctx);
    if (event.reason === "fork" && host.readActivation()) host.appendActivation(false);
    if (host.mode !== "tui") return;
    if (activation !== undefined) return;
    const entries = ctx.sessionManager.getEntries();
    if (shouldRestore(event.reason, entries)) {
      await activate(deps, host, { writeMarker: false });
      return;
    }
    // Only a session that opted in carries the hint; a fresh one writes no line.
    if (hasActivationEntry(entries)) host.ui.setStatus(STATUS_KEY, offStatus());
  });
};

/**
 * Auto-activation for a delegate launch. A session with no marker turns the
 * inspector on; an explicit off marker is left alone.
 */
export const ensureInspector = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
): Promise<void> => {
  await serial(async () => {
    const host = deps.host(ctx);
    if (host.mode !== "tui" || activation !== undefined) return;
    const entries = ctx.sessionManager.getEntries();
    if (hasActivationEntry(entries) && !readActivation(entries)) return;
    try {
      await activate(deps, host, { writeMarker: true });
    } catch (error) {
      const line = endNotice({
        kind: "runtime-ended",
        reason: `failed to start: ${messageOf(error)}`,
      });
      if (line !== undefined) host.ui.notify(line, "warning");
    }
  });
};

/** A branch move can change which entries the branch carries, including the marker. */
export const syncInspectorBranch = async (
  deps: InspectorCommandDeps,
  ctx: ExtensionContext,
): Promise<void> => {
  await serial(async () => {
    const host = deps.host(ctx);
    const active = host.readActivation();
    if (active && activation === undefined) {
      await activate(deps, host, { writeMarker: false });
      return;
    }
    if (!active && activation !== undefined) await teardownActivation({ markOff: false });
  });
};

/**
 * Both doors to the overlay. Each refuses when the inspector is off: a silent
 * shortcut reads as a broken key when the real answer is `/delegates`.
 */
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
      let actionSequence = 0;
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
        onAction: (rowId, verb) => {
          actionSequence += 1;
          const sequence = actionSequence;
          // A second verb may overlap the first; only the latest dispatch may
          // write the status line, whichever result arrives first.
          dispatchAction(
            current,
            deps.action ?? runInspectorAction,
            rowId,
            verb,
            () => !closed && sequence === actionSequence,
          );
        },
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

/** The only two registrations for the overlay: `/delegates:overlay` and the configured shortcut. */
export const registerInspectorOverlay = (pi: ExtensionAPI, deps: InspectorCommandDeps): void => {
  pi.registerCommand("delegates:overlay", {
    description: "Open the delegates inspector overlay",
    handler: (_args, ctx) => openInspectorOverlay(deps, ctx, { refuse: true }),
  });
  pi.registerShortcut(
    (deps.shortcut ?? DEFAULT_INSPECT_SHORTCUT) as Parameters<ExtensionAPI["registerShortcut"]>[0],
    {
      description: "Delegates: open the inspector overlay",
      handler: (ctx) => openInspectorOverlay(deps, ctx, { refuse: true }),
    },
  );
};

/** Remove the overlay, the strip, the subscription, then close the activation's scope. Idempotent. */
const teardownActivation = async (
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
  // A toggle leaves the hint; a reload, shutdown or runtime end clears the line.
  current.host.ui.setStatus(STATUS_KEY, options.markOff === false ? undefined : offStatus());
  for (const [key, sink] of current.sinks) {
    if (key !== "overlay:close") sink();
  }
  current.sinks.clear();
  if (current.subscription !== undefined) {
    await current.interrupt(current.subscription).catch(() => undefined);
  }
  await current.close();
};

/** Remove the overlay, the strip, the subscription, then close the activation's scope. Idempotent. */
export const teardownInspector = (
  options: {
    readonly markOff?: boolean;
  } = {},
): Promise<void> => serial(() => teardownActivation(options));
