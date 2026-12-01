import type { Models } from "@earendil-works/pi-ai/models";
import { Context, Layer } from "effect";
import type { HostDefaults } from "./orchestration/launch.ts";

/** The models a session runs on, and the host model a scripted child fills in at each launch. */
export interface ModelSource {
  readonly models: Models;
  /** Read at each launch, so a host change reaches the next child. */
  readonly host: () => HostDefaults;
}

/** The session's one model source; both reads come from here. */
export class ModelSourceService extends Context.Service<ModelSourceService, ModelSource>()(
  "@ftrdotdev/pi-delegates/domain/model-source/ModelSourceService",
) {
  /** `host` is a thunk: `models` freezes at open, the host stays live. */
  static layer(
    models: Models,
    host: (() => HostDefaults) | undefined,
  ): Layer.Layer<ModelSourceService> {
    return Layer.sync(ModelSourceService, () => ({
      models,
      host:
        host ??
        (() => {
          throw new Error("No host model for this session.");
        }),
    }));
  }
}
