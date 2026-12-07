// This module is the application entry point: it composes the TUI layers and
// provides them once here, which is the pattern the rule asks for.
/* oxlint-disable effecttsgo/strict-effect-provide */
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TuiConfig, DEFAULT_CONFIG, TuiConfigService } from "./config.ts";
import { installEditor } from "./ui/editor.ts";
import { installFooter } from "./ui/footer.ts";
import { installHeader } from "./ui/header.ts";
import { resolveGlyphs } from "./icons.ts";
import { type ChromePort } from "./chrome/port.ts";
import { makeChromePortBuilder, type TuiServiceHandles } from "./chrome/service-provider.ts";
import { GitStatus, GitStatusService } from "./commands/git-status.ts";
import { GitExecutionService } from "./commands/git-execution.ts";
import { RuntimeInfoService } from "./runtime-service.ts";
import { SessionLifecycleService } from "./session-lifecycle.ts";
import { PreviewService, registerPreview } from "./ui/preview.ts";
import { registerSettingsCommand } from "./ui/settings-command.ts";
import { composeNotifyLine, TurnTelemetryService } from "./telemetry.ts";
import { ActivityService, toTrackerEvent, type TrackerEventSource } from "./activity.ts";
import { getModelMeta } from "./state.ts";
import { UsageTotalsService } from "./usage-totals-service.ts";
import { createTuiSessionHost, makeTuiServices, type TuiSessionHost } from "./layers.ts";

import { Clock, DateTime, Effect } from "effect";

import { VimRouter } from "./vim/vim-router.ts";
import { EditorTintService } from "./ui/editor-tint.ts";

/** The wall clock in epoch millis, as the host callbacks stamp activity spans. */
const nowMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());

function isTuiContext(ctx: ExtensionContext): boolean {
  try {
    const mode = (ctx as ExtensionContext & { mode?: string }).mode;
    return ctx.hasUI && (mode === undefined || mode === "tui");
  } catch {
    return false;
  }
}

const main = Effect.fn("tui/main")(function* (pi: ExtensionAPI, host: TuiSessionHost) {
  const effectContext = yield* Effect.context<
    GitExecutionService | GitStatusService | PreviewService
  >();

  const lifecycle = yield* SessionLifecycleService;
  const activity = yield* ActivityService;
  const telemetry = yield* TurnTelemetryService;
  const usage = yield* UsageTotalsService;
  const runtime = yield* RuntimeInfoService;

  const conf = yield* TuiConfigService;
  const tint = yield* EditorTintService;

  // The one construction point (D11): resolve the handles here, then build the
  // builder. No module-level cell and no second layer build.
  const handles: TuiServiceHandles = { activity, usage, runtime };
  const buildPort = makeChromePortBuilder(host, handles);

  let config: TuiConfig = structuredClone(DEFAULT_CONFIG);
  let active = false;
  let requestFooterRender: (() => void) | undefined;
  let workingTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupHeader: (() => void) | undefined;
  let cleanupFooter: (() => void) | undefined;
  let cleanupEditor: (() => void) | undefined;
  /** The single mount provider every chrome surface reads (survives uninstall for the notify line). */
  let mountedPort: ChromePort | undefined;

  const getThinkingLevel = () => (lifecycle.isCurrent() ? pi.getThinkingLevel() : "off");

  const applyUi = (ctx: ExtensionContext) => {
    if (!isTuiContext(ctx)) return;
    if (!config.enabled) {
      uninstallUi(ctx);
      return;
    }
    if (!active) {
      const port = buildPort(ctx, {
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
    if (!lifecycle.isCurrent()) return;
    const generation = lifecycle.currentGeneration();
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
    if (!lifecycle.isCurrent(generation)) return;
    host.state.git = git;
    requestFooterRender?.();
  };

  const refreshRuntime = async (ctx: ExtensionContext) => {
    if (!lifecycle.isCurrent()) return;
    await Effect.runPromiseWith(effectContext)(runtime.refresh(ctx.cwd));
    requestFooterRender?.();
  };

  const refreshInteractiveState = (ctx: ExtensionContext, project = false) => {
    if (!lifecycle.isCurrent() || !ctx.hasUI) return;
    if (project) {
      void scheduleGitRefresh(ctx);
      void refreshRuntime(ctx);
    }
    requestFooterRender?.();
  };

  const startWorkingTimer = () => {
    stopWorkingTimer();
    const tick = () => {
      if (!lifecycle.isCurrent() || !active) return;
      requestFooterRender?.();
    };
    tick();
    // The footer timer renders whole seconds (`formatDuration`), so a 1s
    // cadence keeps the display exact and avoids 3 wasted full-layout
    // re-renders per second.
    // oxlint-disable-next-line effecttsgo/global-timers -- the footer spinner is a host interval that is `unref`'d, and a fiber would need a scope this entry does not hold
    workingTimer = setInterval(tick, 1000);
    workingTimer.unref?.();
  };

  const stopWorkingTimer = () => {
    if (workingTimer !== undefined) {
      clearInterval(workingTimer);
      workingTimer = undefined;
    }
  };

  pi.on("session_start", async (_event, ctx) =>
    Effect.runPromiseWith(effectContext)(
      Effect.gen(function* () {
        lifecycle.start();
        host.ctx = ctx;
        host.state.sessionStartEpoch = yield* Clock.currentTimeMillis;
        host.state.lastDoneIn = undefined;
        activity.reset();
        telemetry.reset();
        usage.reset();

        config = yield* conf.load.pipe(Effect.mapError((e) => ctx.ui.notify(e.message, "error")));

        applyUi(ctx);

        refreshInteractiveState(ctx, true);
      }),
    ),
  );

  pi.on("session_shutdown", async (_event, ctx) => {
    lifecycle.shutdown();
    stopWorkingTimer();
    // Session handoff resets the timer state machine: the next session
    // starts from a clean tracker (matches the session_start reset).
    activity.reset();
    telemetry.reset();
    host.state.lastDoneIn = undefined;
    if (active) {
      uninstallUi(ctx);
    }
    host.ctx = undefined;
  });

  pi.on("agent_start", (event, _ctx) => {
    telemetry.handle(event);
    if (!lifecycle.isCurrent()) return;
    activity.handle({ type: "run_start", now: nowMillis() });
    host.state.lastDoneIn = undefined;
    startWorkingTimer();
  });

  pi.on("agent_end", (_event, _ctx) => {
    if (!lifecycle.isCurrent()) return;
    stopWorkingTimer();
    // closeRun folds any span still open at run end (a prompt can outlive
    // the run, like the previous waitingAccum fold), so the frozen
    // breakdown never includes user-decision time. lastDoneIn keeps its
    // active-work semantics: total minus waits.
    const wasOpen = activity.tracker().isRunOpen();
    const frozen = activity.tracker().closeRun(nowMillis());
    if (wasOpen) host.state.lastDoneIn = frozen.total - frozen.wait;
    requestFooterRender?.();
  });

  // pi 0.84.4+ ui_prompt_* events: blocking ctx.ui prompts (select/confirm/
  // input/editor/custom) pause the agent, so their wall-clock spans must not
  // count toward the footer's working/done time. Nested spans are coalesced
  // by pi; the tracker ignores a wait_start that is already open defensively.
  pi.on("ui_prompt_start", (_event, _ctx) => {
    if (!lifecycle.isCurrent()) return;
    activity.handle({ type: "wait_start", now: nowMillis() });
    if (activity.tracker().isRunOpen()) requestFooterRender?.();
  });

  pi.on("ui_prompt_end", (_event, _ctx) => {
    if (!lifecycle.isCurrent()) return;
    activity.handle({ type: "wait_end", now: nowMillis() });
    requestFooterRender?.();
  });

  pi.on("turn_start", (event) => {
    telemetry.handle(event);
  });

  // Translate pi event fields into tracker descriptors at the boundary and
  // drop the no-op mappings (user/toolResult messages). The tracker never
  // sees pi types; only assistant message spans and tool executions charge
  // buckets. The tracker ignores events while no run is open, so a stray
  // event outside the current session is harmless.
  const track = (source: TrackerEventSource) => {
    const mapped = toTrackerEvent(source);
    if (mapped !== undefined) activity.handle(mapped);
  };

  pi.on("message_start", (event) => {
    telemetry.handle(event);
    track({ kind: "message_start", role: event.message.role, now: nowMillis() });
  });

  pi.on("message_update", (event) => {
    telemetry.handle(event);
  });

  pi.on("tool_execution_start", (event) => {
    telemetry.handle(event);
    track({ kind: "tool_execution_start", toolCallId: event.toolCallId, now: nowMillis() });
  });

  pi.on("turn_end", (event) => {
    telemetry.handle(event);
  });

  pi.on("agent_settled", (event, ctx) => {
    const measured = telemetry.handle(event);
    if (
      measured !== undefined &&
      config.enabled &&
      config.telemetry.enabled &&
      isTuiContext(ctx) &&
      mountedPort !== undefined
    ) {
      const message = composeNotifyLine(measured, {
        theme: ctx.ui.theme,
        config: config.telemetry,
        iconMode: mountedPort.facts.config().icons.mode,
        width: mountedPort.facts.notifyWidth(),
      });
      if (message !== "") ctx.ui.notify(message, "info");
    }
  });

  pi.on("model_select", (_event, ctx) => {
    refreshInteractiveState(ctx);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    refreshInteractiveState(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    telemetry.handle(event);
    track({ kind: "message_end", role: event.message.role, now: nowMillis() });
    if (!lifecycle.isCurrent()) return;
    usage.invalidate();
    refreshInteractiveState(ctx);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    track({ kind: "tool_execution_end", toolCallId: event.toolCallId, now: nowMillis() });
    refreshInteractiveState(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    if (!lifecycle.isCurrent()) return;
    usage.invalidate();
    refreshInteractiveState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!lifecycle.isCurrent()) return;
    usage.invalidate();
    refreshInteractiveState(ctx);
  });

  registerPreview(pi, effectContext);

  // The settings UI injects an always-true gate for its own router instance
  // (per-consumer gate injection): its h/j/k/l stay unconditional with or
  // without the vim toggle. Every other surface gates on the live config.
  // The layer is synchronous (Layer.succeed), so it yields directly here.
  const settingsRouter = yield* Effect.service(VimRouter).pipe(
    Effect.provide(VimRouter.layer(() => true)),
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
              if (host.ctx !== undefined && wasEnabled !== newConfig.enabled) {
                if (newConfig.enabled) {
                  applyUi(host.ctx);
                } else {
                  uninstallUi(host.ctx);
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
  const host = createTuiSessionHost();
  // The entry point injects the two primitives no Effect service covers (D19);
  // `getEnv` stays live because `process.env` changes.
  // oxlint-disable-next-line effecttsgo/process-env -- the live-env seam is injected here on purpose; a `Config` snapshot would go stale
  const platform = { homeDir: homedir(), getEnv: (name: string) => process.env[name] };
  Effect.runSync(main(pi, host).pipe(Effect.provide(makeTuiServices(host, platform))));
}
