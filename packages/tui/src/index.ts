import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TuiConfig, DEFAULT_CONFIG, TuiConfigService } from "./config.ts";
import { installEditor } from "./ui/editor.ts";
import { installFooter } from "./ui/footer.ts";
import { installHeader } from "./ui/header.ts";
import { resolveGlyphs } from "./icons.ts";
import {
  makePlainChromeProvider,
  type ChromePort,
  type ChromeProviderSources,
} from "./chrome/port.ts";
import { GitStatus, GitStatusService } from "./commands/git-status.ts";
import { GitExecutionService } from "./commands/git-execution.ts";
import { readRuntimeInfo } from "./runtime.ts";
import { SessionLifecycle } from "./session-lifecycle.ts";
import { PreviewService, registerPreview } from "./ui/preview.ts";
import { registerSettingsCommand } from "./ui/settings-command.ts";
import { composeNotifyLine, TurnTelemetryTracker } from "./telemetry.ts";
import { ActivityTracker, toTrackerEvent, type TrackerEventSource } from "./activity.ts";
import {
  createInitialState,
  getModelMeta,
  invalidateUsageCache,
  type FooterState,
} from "./state.ts";

import { Effect, Layer } from "effect";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";

import { VimRouter } from "./vim/vim-router.ts";
import { EditorTintService } from "./ui/editor-tint.ts";

function isTuiContext(ctx: ExtensionContext): boolean {
  try {
    const mode = (ctx as ExtensionContext & { mode?: string }).mode;
    return ctx.hasUI && (mode === undefined || mode === "tui");
  } catch {
    return false;
  }
}

/**
 * The one provider-selection call site (D1 port boundary A). Plan 2 keeps this
 * signature and changes only the body.
 */
export function buildChromePort(ctx: ExtensionContext, sources: ChromeProviderSources): ChromePort {
  return makePlainChromeProvider(ctx, sources);
}

const main = Effect.fn("tui/main")(function* (pi: ExtensionAPI) {
  const effectContext = yield* Effect.context<
    GitExecutionService | GitStatusService | PreviewService
  >();

  const sessionLifecycle = new SessionLifecycle();
  const state: FooterState = createInitialState();
  const turnTelemetry = new TurnTelemetryTracker();

  const conf = yield* TuiConfigService;
  const tint = yield* EditorTintService;

  let config: TuiConfig = structuredClone(DEFAULT_CONFIG);
  let active = false;
  let lastCtx: ExtensionContext | undefined;
  let requestFooterRender: (() => void) | undefined;
  let workingTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupHeader: (() => void) | undefined;
  let cleanupFooter: (() => void) | undefined;
  let cleanupEditor: (() => void) | undefined;
  /** The single mount provider every chrome surface reads (survives uninstall for the notify line). */
  let mountedPort: ChromePort | undefined;

  const getThinkingLevel = () => (sessionLifecycle.isCurrent() ? pi.getThinkingLevel() : "off");

  const applyUi = (ctx: ExtensionContext) => {
    if (!isTuiContext(ctx)) return;
    if (!config.enabled) {
      uninstallUi(ctx);
      return;
    }
    if (!active) {
      const port = buildChromePort(ctx, {
        state: () => state,
        config: () => config,
        model: () => getModelMeta(ctx, getThinkingLevel),
        extensionStatuses: () => new Map(), // replaced per mount by footerData
      });
      mountedPort = port;
      cleanupHeader = installHeader(ctx, port);
      cleanupFooter = installFooter(ctx, port, {
        setRequestRender: (fn) => {
          requestFooterRender = fn ?? undefined;
        },
        scheduleGitRefresh: () => {
          void scheduleGitRefresh(ctx);
        },
      });
      cleanupEditor = installEditor(pi, ctx, {
        getVimEnabled: () => config.vim,
        getGlyphs: () => resolveGlyphs(port.facts.config().icons.mode),
        tint,
      });
      active = true;
    }
  };

  const uninstallUi = (ctx: ExtensionContext) => {
    if (!isTuiContext(ctx)) return;
    if (active) {
      cleanupHeader?.();
      cleanupFooter?.();
      cleanupEditor?.();
      cleanupHeader = undefined;
      cleanupFooter = undefined;
      cleanupEditor = undefined;
      requestFooterRender = undefined;
      active = false;
    }
  };

  const scheduleGitRefresh = async (ctx: ExtensionContext) => {
    if (!sessionLifecycle.isCurrent()) return;
    const generation = sessionLifecycle.currentGeneration();
    const cwd = ctx.cwd;
    const git = await Effect.runPromiseWith(effectContext)(
      Effect.gen(function* () {
        const svc = yield* GitStatusService;
        return yield* svc.read(cwd, { readTag: config.footerSegments.gitCommit });
      }).pipe(
        Effect.catchTags({
          GitSpawnError: (err) =>
            Effect.logWarning(`git status spawn failed: ${err.message}`).pipe(
              Effect.as(GitStatus.empty()),
            ),
          GitTimeoutError: (err) =>
            Effect.logWarning(
              `git status timed out after ${err.durationMillis}ms (${err.command})`,
            ).pipe(Effect.as(GitStatus.empty())),
          GitStatusError: (err) =>
            Effect.logWarning(`git status unexpected output: ${err.stdout}`).pipe(
              Effect.as(GitStatus.empty()),
            ),
        }),
      ),
    );
    if (!sessionLifecycle.isCurrent(generation)) return;
    state.git = git;
    requestFooterRender?.();
  };

  const refreshRuntime = async (ctx: ExtensionContext) => {
    if (!sessionLifecycle.isCurrent()) return;
    const generation = sessionLifecycle.currentGeneration();
    const cwd = ctx.cwd;
    const runtime = await readRuntimeInfo(cwd);
    if (!sessionLifecycle.isCurrent(generation)) return;
    state.runtime = runtime;
    requestFooterRender?.();
  };

  const refreshInteractiveState = (ctx: ExtensionContext, project = false) => {
    if (!sessionLifecycle.isCurrent() || !ctx.hasUI) return;
    if (project) {
      void scheduleGitRefresh(ctx);
      void refreshRuntime(ctx);
    }
    requestFooterRender?.();
  };

  const startWorkingTimer = () => {
    stopWorkingTimer();
    const tick = () => {
      if (!sessionLifecycle.isCurrent() || !active) return;
      requestFooterRender?.();
    };
    tick();
    // The footer timer renders whole seconds (`formatDuration`), so a 1s
    // cadence keeps the display exact and avoids 3 wasted full-layout
    // re-renders per second.
    workingTimer = setInterval(tick, 1000);
    workingTimer.unref?.();
  };

  const stopWorkingTimer = () => {
    if (workingTimer) {
      clearInterval(workingTimer);
      workingTimer = undefined;
    }
  };

  pi.on("session_start", async (_event, ctx) =>
    Effect.runPromiseWith(effectContext)(
      Effect.gen(function* () {
        sessionLifecycle.start();
        lastCtx = ctx;
        state.sessionStartEpoch = Date.now();
        state.lastDoneIn = undefined;
        state.tracker = new ActivityTracker();
        invalidateUsageCache();

        config = yield* conf.load.pipe(Effect.mapError((e) => ctx.ui.notify(e.message, "error")));

        applyUi(ctx);

        refreshInteractiveState(ctx, true);
      }),
    ),
  );

  pi.on("session_shutdown", async (_event, ctx) => {
    sessionLifecycle.shutdown();
    stopWorkingTimer();
    // Session handoff resets the timer state machine: the next session
    // starts from a clean tracker (matches the session_start reset).
    state.tracker = new ActivityTracker();
    state.lastDoneIn = undefined;
    if (active) {
      uninstallUi(ctx);
    }
    lastCtx = undefined;
  });

  pi.on("agent_start", (event, _ctx) => {
    turnTelemetry.handle(event);
    if (!sessionLifecycle.isCurrent()) return;
    state.tracker.handle({ type: "run_start", now: Date.now() });
    state.lastDoneIn = undefined;
    startWorkingTimer();
  });

  pi.on("agent_end", (_event, _ctx) => {
    if (!sessionLifecycle.isCurrent()) return;
    stopWorkingTimer();
    // closeRun folds any span still open at run end (a prompt can outlive
    // the run, like the previous waitingAccum fold), so the frozen
    // breakdown never includes user-decision time. lastDoneIn keeps its
    // active-work semantics: total minus waits.
    const wasOpen = state.tracker.isRunOpen();
    const frozen = state.tracker.closeRun(Date.now());
    if (wasOpen) state.lastDoneIn = frozen.total - frozen.wait;
    requestFooterRender?.();
  });

  // pi 0.84.4+ ui_prompt_* events: blocking ctx.ui prompts (select/confirm/
  // input/editor/custom) pause the agent, so their wall-clock spans must not
  // count toward the footer's working/done time. Nested spans are coalesced
  // by pi; the tracker ignores a wait_start that is already open defensively.
  pi.on("ui_prompt_start", (_event, _ctx) => {
    if (!sessionLifecycle.isCurrent()) return;
    state.tracker.handle({ type: "wait_start", now: Date.now() });
    if (state.tracker.isRunOpen()) requestFooterRender?.();
  });

  pi.on("ui_prompt_end", (_event, _ctx) => {
    if (!sessionLifecycle.isCurrent()) return;
    state.tracker.handle({ type: "wait_end", now: Date.now() });
    requestFooterRender?.();
  });

  pi.on("turn_start", (event) => {
    turnTelemetry.handle(event);
  });

  // Translate pi event fields into tracker descriptors at the boundary and
  // drop the no-op mappings (user/toolResult messages). The tracker never
  // sees pi types; only assistant message spans and tool executions charge
  // buckets. The tracker ignores events while no run is open, so a stray
  // event outside the current session is harmless.
  const track = (source: TrackerEventSource) => {
    const mapped = toTrackerEvent(source);
    if (mapped) state.tracker.handle(mapped);
  };

  pi.on("message_start", (event) => {
    turnTelemetry.handle(event);
    track({ kind: "message_start", role: event.message.role, now: Date.now() });
  });

  pi.on("message_update", (event) => {
    turnTelemetry.handle(event);
  });

  pi.on("tool_execution_start", (event) => {
    turnTelemetry.handle(event);
    track({ kind: "tool_execution_start", toolCallId: event.toolCallId, now: Date.now() });
  });

  pi.on("turn_end", (event) => {
    turnTelemetry.handle(event);
  });

  pi.on("agent_settled", (event, ctx) => {
    const telemetry = turnTelemetry.handle(event);
    if (
      telemetry &&
      config.enabled &&
      config.telemetry.enabled &&
      isTuiContext(ctx) &&
      mountedPort
    ) {
      const message = composeNotifyLine(telemetry, {
        theme: ctx.ui.theme,
        config: config.telemetry,
        iconMode: mountedPort.facts.config().icons.mode,
        width: mountedPort.facts.notifyWidth(),
      });
      if (message) ctx.ui.notify(message, "info");
    }
  });

  pi.on("model_select", (_event, ctx) => {
    refreshInteractiveState(ctx);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    refreshInteractiveState(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    turnTelemetry.handle(event);
    track({ kind: "message_end", role: event.message.role, now: Date.now() });
    if (!sessionLifecycle.isCurrent()) return;
    invalidateUsageCache();
    refreshInteractiveState(ctx);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    track({ kind: "tool_execution_end", toolCallId: event.toolCallId, now: Date.now() });
    refreshInteractiveState(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    if (!sessionLifecycle.isCurrent()) return;
    invalidateUsageCache();
    refreshInteractiveState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!sessionLifecycle.isCurrent()) return;
    invalidateUsageCache();
    refreshInteractiveState(ctx);
  });

  registerPreview(pi, effectContext);

  // The settings UI injects an always-true gate for its own router instance
  // (per-consumer gate injection): its h/j/k/l stay unconditional with or
  // without the vim toggle. Every other surface gates on the live config.
  // The layer is synchronous (Layer.succeed), so it yields directly here.
  const settingsRouter = yield* Effect.service(VimRouter).pipe(
    Effect.provide(VimRouter.make(() => true)),
  );

  registerSettingsCommand(
    pi,
    {
      getConfig: () => config,
      onConfigChanged: (newConfig) =>
        // The save performs real file I/O (async FileSystem node layer), so it
        // must run asynchronously; runSync would die on the async boundary.
        Effect.runPromiseWith(effectContext)(
          Effect.gen(function* () {
            {
              const wasEnabled = config.enabled;
              yield* conf.save(newConfig);
              config = newConfig;
              if (lastCtx && wasEnabled !== newConfig.enabled) {
                if (newConfig.enabled) {
                  applyUi(lastCtx);
                } else {
                  uninstallUi(lastCtx);
                }
              }
              requestFooterRender?.();
            }
          }),
        ),
    },
    settingsRouter,
  );
});

export default function (pi: ExtensionAPI) {
  const nodeLayer = NodeChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer)),
  );
  const gitExecLayer = GitExecutionService.layer.pipe(Layer.provide(nodeLayer));
  const gitLayer = Layer.provide(GitStatusService.layer, gitExecLayer);
  // TODO: remove Node homedir dep
  const previewLayer = PreviewService.make(homedir).pipe(
    Layer.provide(Layer.merge(NodePath.layer, NodeFileSystem.layer)),
  );
  const tuiLayer = TuiConfigService.layer.pipe(Layer.provide(NodeFileSystem.layer));

  const allLayers = Layer.mergeAll(
    tuiLayer,
    EditorTintService.layer,
    previewLayer,
    gitExecLayer,
    gitLayer,
  );

  const program = main(pi).pipe(Effect.provide(allLayers));

  Effect.runSync(program);
}
