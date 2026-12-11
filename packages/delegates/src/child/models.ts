import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { CreateModelsOptions, Models } from "@earendil-works/pi-ai/models";
import { Redacted, Result, Schema } from "effect";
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
  return Result.succeed(models);
};
