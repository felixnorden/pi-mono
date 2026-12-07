import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Layer, ManagedRuntime } from "effect";
import { ClassifierGateway } from "./compaction/classifier.ts";
import { CompletionObserver } from "./compaction/completion.ts";
import { FootprintRecorder } from "./compaction/footprint.ts";
import { Nudger } from "./compaction/nudge.ts";
import type { FileProbe } from "./compaction/observations.ts";
import { SmartCompactionSettingsService } from "./compaction/settings.ts";
import { SettleDecider } from "./compaction/settle.ts";
import { TrackerPersistence } from "./core/persistence.ts";
import { TrackerStore } from "./core/store.ts";
import { VimSettingsService } from "./presentation/vim-settings.ts";

/** Custom-entry type used to persist the tracker state in the session. */
export const CUSTOM_TYPE = "tracker/state";

/** The boundary inputs the tracker bridge supplies (append, config path, probe). */
export interface TrackerRuntimeDeps {
  readonly appendEntry: (type: string, data: unknown) => void;
  readonly configPath: string;
  readonly probe: FileProbe;
  /**
   * Replaces the settle decision layer. The bridge test supplies a stub that
   * returns one decision kind, so delivery can be checked without a model.
   */
  readonly decider?: Layer.Layer<SettleDecider, never, never> | undefined;
}

/** Every decision service, composed once from the bridge's boundary inputs. */
const decisionServices = (deps: TrackerRuntimeDeps) =>
  Layer.mergeAll(
    CompletionObserver.layer,
    ClassifierGateway.layer,
    FootprintRecorder.layer(deps.probe),
    Nudger.layer,
    SmartCompactionSettingsService.layer(deps.configPath),
    VimSettingsService.layer(deps.configPath),
  );

/**
 * The tracker package's one composition point: the store, the decision services
 * and the injected persistence append, built lazily on first use.
 */
export const makeTrackerRuntime = (deps: TrackerRuntimeDeps) =>
  ManagedRuntime.make(
    (deps.decider ?? SettleDecider.layer(deps.probe)).pipe(
      Layer.provideMerge(Layer.mergeAll(TrackerStore.layer, decisionServices(deps))),
      Layer.provideMerge(
        TrackerPersistence.layer((encoded) => deps.appendEntry(CUSTOM_TYPE, encoded)),
      ),
      Layer.provide(NodeFileSystem.layer),
    ),
  );
