import type { Models } from "@earendil-works/pi-ai/models";
import { Array as EffectArray, Effect, Record as EffectRecord, Redacted } from "effect";
import type { ProviderConfiguration } from "../transport/contract.ts";
import { ProviderUnavailable } from "./router.ts";

/**
 * The host's one credential read: a model's resolved auth, as the frame carries
 * it. The value lives in memory only; a frame is never written to a store or a
 * log, and `apiKey` is `Redacted` so it never stringifies.
 */
export const providerFor =
  (models: Models) =>
  (model: {
    readonly provider: string;
    readonly modelId: string;
  }): Effect.Effect<ProviderConfiguration, ProviderUnavailable> =>
    Effect.gen(function* () {
      const resolved = models.getModel(model.provider, model.modelId);
      if (resolved === undefined) {
        return yield* ProviderUnavailable.make({
          message: `Model "${model.provider}/${model.modelId}" is not in the host catalogue.`,
        });
      }
      const auth = yield* Effect.tryPromise({
        try: () => models.getAuth(resolved),
        catch: () =>
          ProviderUnavailable.make({
            message: `The host could not read the credential for "${model.provider}".`,
          }),
      });
      const apiKey = auth?.auth.apiKey;
      if (apiKey === undefined) {
        return yield* ProviderUnavailable.make({
          message: `Provider "${model.provider}" has no configured credential.`,
        });
      }
      const baseUrl = auth?.auth.baseUrl;
      const headers = auth?.auth.headers;
      const carriedHeaders =
        headers === undefined
          ? undefined
          : EffectRecord.fromEntries(
              EffectArray.filter(
                EffectRecord.toEntries(headers),
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            );
      return {
        provider: model.provider,
        model: model.modelId,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(carriedHeaders === undefined ? {} : { headers: carriedHeaders }),
        apiKey: Redacted.make(apiKey),
      };
    });

/** A graph with no model source: every claim that needs a credential refuses. */
export const providerUnavailable: (model: {
  readonly provider: string;
  readonly modelId: string;
}) => Effect.Effect<ProviderConfiguration, ProviderUnavailable> = (model) =>
  ProviderUnavailable.make({
    message: `Model "${model.provider}/${model.modelId}" has no host source.`,
  });

/** A graph with no model source: any call through it is a defect, never a silent pass. */
export const unavailableModels: Models = new Proxy({} as Models, {
  get: () => () => {
    throw new Error("The supervisor has no model source.");
  },
});
