import type { Models } from "@earendil-works/pi-ai/models";
import { Context, Layer } from "effect";
import type { HostDefaults } from "./orchestration/launch.ts";

/** The session's one model source; both reads come from here. */
export class ModelSourceService extends Context.Service<
  ModelSourceService,
  {
    readonly models: Models;
    /** Read at each launch, so a host change reaches the next child. */
    readonly host: () => HostDefaults;
  }
>()("@ftrdotdev/pi-delegates/domain/model-source/ModelSourceService") {}
/** `host` is a thunk: `models` freezes at open, the host stays live. */
export const ModelSourceServiceLayer = (
  models: Models,
  host: (() => HostDefaults) | undefined,
): Layer.Layer<ModelSourceService> =>
  Layer.sync(ModelSourceService, () => ({
    models,
    host:
      host ??
      (() => {
        throw new Error("No host model for this session.");
      }),
  }));
