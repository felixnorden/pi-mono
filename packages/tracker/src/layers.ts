import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Layer, ManagedRuntime } from "effect";
import { ClassifierGatewayLayer } from "./compaction/classifier.ts";
import { CompletionObserverLayer } from "./compaction/completion.ts";
import { FootprintRecorderLayer } from "./compaction/footprint.ts";
import { NudgerLayer } from "./compaction/nudge.ts";
import type { FileProbe } from "./compaction/observations.ts";
import { SmartCompactionSettingsServiceLayer } from "./compaction/settings.ts";
import { SettleDecider, SettleDeciderLayer } from "./compaction/settle.ts";
import { TrackerPersistenceLayer } from "./core/persistence.ts";
import { TrackerStoreLayer } from "./core/store.ts";
import { VimSettingsServiceLayer } from "./presentation/vim-settings.ts";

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
const DecisionServicesLayer = (deps: TrackerRuntimeDeps) =>
  Layer.mergeAll(
    CompletionObserverLayer,
    ClassifierGatewayLayer,
    FootprintRecorderLayer(deps.probe),
    NudgerLayer,
    SmartCompactionSettingsServiceLayer(deps.configPath),
    VimSettingsServiceLayer(deps.configPath),
  );

/**
 * The tracker package's one composition point: the store, the decision services
 * and the injected persistence append, built lazily on first use.
 */
export const makeTrackerRuntime = (deps: TrackerRuntimeDeps) =>
  ManagedRuntime.make(
    (deps.decider ?? SettleDeciderLayer(deps.probe)).pipe(
      Layer.provideMerge(Layer.mergeAll(TrackerStoreLayer, DecisionServicesLayer(deps))),
      Layer.provideMerge(
        TrackerPersistenceLayer((encoded) => deps.appendEntry(CUSTOM_TYPE, encoded)),
      ),
      Layer.provide(NodeFileSystem.layer),
    ),
  );
