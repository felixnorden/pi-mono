import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type {
  CreateModelsOptions,
  Models,
  MutableModels,
  Provider,
} from "@earendil-works/pi-ai/models";
import { Array as EffectArray, Redacted, Result, Schema } from "effect";
import type { ProviderConfiguration } from "../transport/contract.ts";

/**
 * The child's model layer: pi-ai's built-in provider catalogue, with the one
 * credential the frame carries. The catalogue supplies the metadata the frame
 * deliberately omits; an unknown provider or model refuses at boot with a named
 * value, before the child opens its store.
 */

export class ChildModelUnavailable extends Schema.TaggedError<
  ChildModelUnavailable,
  { readonly message: string }
>()("ChildModelUnavailable", { message: Schema.String }) {}

type CredentialStore = NonNullable<CreateModelsOptions["credentials"]>;

/** One provider's credential, read from the frame and from nowhere else. */
const credentialsFor = (provider: ProviderConfiguration): CredentialStore => ({
  read: (providerId) =>
    Promise.resolve(
      providerId === provider.provider
        ? { type: "api_key" as const, key: Redacted.value(provider.apiKey) }
        : undefined,
    ),
  list: () => Promise.resolve([]),
  modify: () => Promise.resolve(undefined),
  delete: () => Promise.resolve(),
});

/**
 * The catalogue with the endpoint the host resolved: a gateway or a private
 * deployment names a `baseUrl` and headers in the frame, and the built-in
 * catalogue would otherwise call the provider's public endpoint with the key.
 * The provider is re-registered with its models overlaid, because a model carries
 * the `baseUrl` a request uses. A frame without either leaves the catalogue as is.
 */
const withFrameEndpoint = (models: MutableModels, frame: ProviderConfiguration): void => {
  const baseUrl = frame.baseUrl;
  const headers = frame.headers;
  if (baseUrl === undefined && headers === undefined) return;
  const catalogue = models.getProvider(frame.provider);
  if (catalogue === undefined) return;
  type CatalogueModel = ReturnType<Provider["getModels"]>[number];
  const overlay = (model: CatalogueModel): CatalogueModel => ({
    ...model,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(headers === undefined ? {} : { headers: { ...model.headers, ...headers } }),
  });
  const overlaid: Provider = {
    ...catalogue,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(headers === undefined ? {} : { headers: { ...catalogue.headers, ...headers } }),
    // Chat models carry the endpoint a request uses. Any other model type keeps the
    // catalogue's own entry: a child asks for one chat model and nothing else.
    getModels: () => EffectArray.map(catalogue.getModels(), overlay),
  };
  models.setProvider(overlaid);
};

/** The child's `Models`, or a named refusal when the built-in catalogue lacks the model. */
export const childModels = (
  provider: ProviderConfiguration,
): Result.Result<Models, ChildModelUnavailable> => {
  const models = builtinModels({ credentials: credentialsFor(provider) });
  const model = models.getModel(provider.provider, provider.model);
  if (model === undefined) {
    return Result.fail(
      ChildModelUnavailable.make({
        message: `Model "${provider.provider}/${provider.model}" is not in the built-in provider catalogue.`,
      }),
    );
  }
  // After the catalogue answers, the frame's endpoint lands on the model it named.
  withFrameEndpoint(models, provider);
  return Result.succeed(models);
};
