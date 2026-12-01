import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Layer } from "effect";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { ActivityService } from "./activity.ts";
import { GitExecutionService } from "./commands/git-execution.ts";
import { GitStatusService } from "./commands/git-status.ts";
import { TuiConfigService } from "./config.ts";
import { SessionLifecycleService } from "./session-lifecycle.ts";
import { createInitialState, type FooterState } from "./state.ts";
import { TurnTelemetryService } from "./telemetry.ts";
import { RuntimeInfoService } from "./runtime-service.ts";
import { UsageTotalsService } from "./usage-totals-service.ts";
import { EditorTintService } from "./ui/editor-tint.ts";
import { PreviewService } from "./ui/preview.ts";

/**
 * The one per-program composition point. `main` reads the live session state
 * and context through this host; every stateful service is provided around
 * `main` from the same layer graph, so two consumers of a tag share one
 * instance.
 */
export interface TuiSessionHost {
  readonly state: FooterState;
  ctx: ExtensionContext | undefined;
}

export const createTuiSessionHost = (): TuiSessionHost => ({
  state: createInitialState(),
  ctx: undefined,
});

/** Every service the tui extension provides. */
export type TuiServices =
  | TuiConfigService
  | EditorTintService
  | PreviewService
  | GitExecutionService
  | GitStatusService
  | SessionLifecycleService
  | ActivityService
  | TurnTelemetryService
  | UsageTotalsService
  | RuntimeInfoService;

/**
 * The two platform primitives with no Effect service in 4.1, read once at the
 * entry point (the `preview.ts` rule): the home directory for `~` expansion,
 * and a live environment read (`ConfigProvider.fromEnv()` snapshots at
 * construction, so it would not see a later change).
 */
export interface TuiPlatform {
  readonly homeDir: string;
  readonly getEnv: (name: string) => string | undefined;
}

/** One lifecycle instance per build; every layer that yields it shares this value (D4). */
const sessionLayer = SessionLifecycleService.layer;

export const makeTuiServices = (
  host: TuiSessionHost,
  platform: TuiPlatform,
): Layer.Layer<TuiServices> => {
  const nodeLayer = NodeChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodePath.layer, NodeFileSystem.layer)),
  );
  const gitExecLayer = GitExecutionService.layer().pipe(Layer.provide(nodeLayer));
  const gitLayer = Layer.provide(GitStatusService.layer, gitExecLayer);
  const previewLayer = PreviewService.layer(() => platform.homeDir).pipe(
    Layer.provide(Layer.merge(NodePath.layer, NodeFileSystem.layer)),
  );
  const configLayer = TuiConfigService.layer().pipe(Layer.provide(NodeFileSystem.layer));

  return Layer.mergeAll(
    configLayer,
    EditorTintService.layer,
    previewLayer,
    gitExecLayer,
    gitLayer,
    sessionLayer,
    ActivityService.layer(() => host.state),
    TurnTelemetryService.layer(),
    UsageTotalsService.layer(() => host.ctx?.sessionManager.getEntries() ?? []).pipe(
      Layer.provide(sessionLayer),
    ),
    RuntimeInfoService.layer(() => host.state, platform.getEnv).pipe(
      Layer.provide(sessionLayer),
      Layer.provide(Layer.mergeAll(nodeLayer, NodeFileSystem.layer, NodePath.layer)),
    ),
  );
};
