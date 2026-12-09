import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type {
  AnyModel,
  Api,
  AssistantImages,
  AssistantMessage,
  AssistantMessageEventStream,
  AuthOperationOptions,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  Context,
  ImageApi,
  ImageModel,
  ImagesContext,
  Model,
  ModelType,
  ModelTypeMap,
  ModelsApiStreamOptions,
  ModelsClassifierOptions,
  ModelsImagesOptions,
  ModelsRefreshOptions,
  ModelsRefreshResult,
  ModelsSimpleStreamOptions,
  Provider,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { Array as EffectArray, Context as EffectContext, Effect, Schema } from "effect";

/**
 * The facade subset this adapter may read. A `Pick`, so `tsc` fails when the
 * facade moves.
 */
export type HostModelSource = Pick<
  ModelRegistry,
  | "getProvider"
  | "getAll"
  | "getAvailable"
  | "find"
  | "getModelsOfType"
  | "getModelOfType"
  | "getAvailableOfType"
  | "getProviderAuthStatus"
  | "getProviderAuth"
  | "isUsingOAuth"
  | "refresh"
  | "stream"
  | "streamSimple"
  | "complete"
  | "classify"
  | "generateImages"
>;

/**
 * The facade's members that the durable `Models` contract needs and the
 * ModelRegistry cannot serve. Every one rejects or throws; none is emulated.
 *
 * | `Models` member | ModelRegistry 1.8.0 |
 * | --- | --- |
 * | `getProviders` | no provider enumeration |
 * | `login` | owned by Pi's `/login` |
 * | `logout` | owned by Pi's `/logout` |
 * | `streamDeferred` | no deferred transport |
 * | `fetchDeferred` | no deferred transport |
 * | `cancelDeferred` | no deferred transport |
 */
export const UnsupportedCapability = Schema.Union([
  Schema.Literal("providerSignIn"),
  Schema.Literal("providerSignOut"),
  Schema.Literal("deferredStream"),
  Schema.Literal("deferredFetch"),
  Schema.Literal("deferredCancel"),
  Schema.Literal("providerEnumeration"),
]);
export type UnsupportedCapability = typeof UnsupportedCapability.Type;

export class UnsupportedModelCapability extends Schema.TaggedError<
  UnsupportedModelCapability,
  { readonly brand: unique symbol }
>()("UnsupportedModelCapability", { capability: UnsupportedCapability, message: Schema.String }) {}

const unsupported = (
  capability: UnsupportedCapability,
  provider: string | undefined,
): UnsupportedModelCapability =>
  UnsupportedModelCapability.make({
    capability,
    message:
      `The host's model registry cannot serve ${capability}` +
      (provider === undefined ? "." : ` for provider ${provider}.`),
  });

const MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

/** Every catalogue model, optionally for one provider. */
const modelsOf = (host: HostModelSource, provider?: string): readonly Model<Api>[] => {
  const models = host.getAll();
  return provider === undefined
    ? models
    : EffectArray.filter(models, (model) => model.provider === provider);
};

/** The three calls the facade makes for one provider list, in model-type order. */
const availableOf = (
  host: HostModelSource,
  providerId?: string,
  options?: AuthOperationOptions,
): Promise<readonly (readonly ModelTypeMap[ModelType][])[]> =>
  Promise.all(
    EffectArray.map(MODEL_TYPES, (type) => host.getAvailableOfType(type, providerId, options)),
  );

const checkAuthOf = (
  host: HostModelSource,
  providerId: string,
): { readonly source?: string; readonly type: "api_key" | "oauth" } | undefined => {
  const status = host.getProviderAuthStatus(providerId);
  if (!status.configured) return undefined;
  const model = modelsOf(host, providerId)[0];
  const type = model !== undefined && host.isUsingOAuth(model) ? "oauth" : "api_key";
  return status.source === undefined ? { type } : { type, source: status.source };
};

const getAvailableOf = (
  host: HostModelSource,
  providerId?: string,
  options?: AuthOperationOptions,
): Promise<readonly Model<Api>[]> =>
  availableOf(host, providerId, options).then((available) =>
    EffectArray.filter(
      available.flat() as readonly Model<Api>[],
      (model) => providerId === undefined || model.provider === providerId,
    ),
  );

const getAllAvailableOf = (
  host: HostModelSource,
  providerId?: string,
  options?: AuthOperationOptions,
): Promise<readonly AnyModel[]> =>
  availableOf(host, providerId, options).then(
    (available) => available.flat() as readonly AnyModel[],
  );

/**
 * The host facade's three async reads, as one Effect service. `E = never`: a
 * facade rejection is a defect, so it stays the host's own error value.
 */
export class ModelsService extends EffectContext.Service<
  ModelsService,
  {
    readonly checkAuth: (
      providerId: string,
      options?: AuthOperationOptions,
    ) => Effect.Effect<
      { readonly source?: string; readonly type: "api_key" | "oauth" } | undefined
    >;
    readonly getAvailable: (
      providerId?: string,
      options?: AuthOperationOptions,
    ) => Effect.Effect<readonly Model<Api>[]>;
    readonly getAllAvailable: (
      providerId?: string,
      options?: AuthOperationOptions,
    ) => Effect.Effect<readonly AnyModel[]>;
  }
>()("@ftrdotdev/pi-delegates/runtime/models/ModelsService") {
  /** For `HostModelAdapter`, which promise-land code constructs with the host it was given. */
  static make(host: HostModelSource): ModelsService["Service"] {
    return ModelsService.of({
      checkAuth: Effect.fn("ModelsService.checkAuth")((providerId: string) =>
        Effect.sync(() => checkAuthOf(host, providerId)),
      ),
      getAvailable: Effect.fn("ModelsService.getAvailable")(
        (providerId?: string, options?: AuthOperationOptions) =>
          Effect.promise(() => getAvailableOf(host, providerId, options)),
      ),
      getAllAvailable: Effect.fn("ModelsService.getAllAvailable")(
        (providerId?: string, options?: AuthOperationOptions) =>
          Effect.promise(() => getAllAvailableOf(host, providerId, options)),
      ),
    });
  }
}

/**
 * Presents the host session's `ModelRegistry` as the durable runtime's
 * `Models`. Catalogue and auth reads pass through; six capabilities the facade
 * cannot serve reject with a typed error naming the capability and provider.
 */
export class HostModelAdapter implements Models {
  private readonly models: ModelsService["Service"];

  constructor(private readonly host: HostModelSource) {
    this.models = ModelsService.make(host);
  }

  getProviders(): readonly Provider[] {
    throw unsupported("providerEnumeration", undefined);
  }

  getProvider(id: string): Provider | undefined {
    return this.host.getProvider(id);
  }

  getModels(provider?: string): readonly Model<Api>[] {
    return modelsOf(this.host, provider);
  }

  getModel(provider: string, id: string): Model<Api> | undefined {
    return this.host.find(provider, id);
  }

  getModelsOfType<TType extends ModelType>(
    type: TType,
    provider?: string,
  ): readonly ModelTypeMap[TType][] {
    return this.host.getModelsOfType(type, provider);
  }

  getModelOfType<TType extends ModelType>(
    type: TType,
    provider: string,
    id: string,
  ): ModelTypeMap[TType] | undefined {
    return this.host.getModelOfType(type, provider, id);
  }

  getAllModels(provider?: string): readonly AnyModel[] {
    return EffectArray.flatMap(MODEL_TYPES, (type) => this.host.getModelsOfType(type, provider));
  }

  refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
    return this.host.refresh(options);
  }

  checkAuth(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<{ readonly source?: string; readonly type: "api_key" | "oauth" } | undefined> {
    return Effect.runPromise(this.models.checkAuth(providerId, options));
  }

  getAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly Model<Api>[]> {
    return Effect.runPromise(this.models.getAvailable(providerId, options));
  }

  getAvailableOfType<TType extends ModelType>(
    type: TType,
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly ModelTypeMap[TType][]> {
    return this.host.getAvailableOfType(type, providerId, options);
  }

  getAllAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly AnyModel[]> {
    return Effect.runPromise(this.models.getAllAvailable(providerId, options));
  }

  readonly getAuth: Models["getAuth"] = (modelOrProvider: string | AnyModel) => {
    const provider =
      typeof modelOrProvider === "string" ? modelOrProvider : modelOrProvider.provider;
    return this.host.getProviderAuth(provider);
  };

  login(): Promise<never> {
    return Promise.reject(unsupported("providerSignIn", undefined));
  }

  logout(providerId: string): Promise<never> {
    return Promise.reject(unsupported("providerSignOut", providerId));
  }

  stream<TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ): AssistantMessageEventStream {
    return this.host.stream(model, context, options);
  }

  complete<TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ): Promise<AssistantMessage> {
    return this.host.complete(model, context, options);
  }

  streamSimple(
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): AssistantMessageEventStream {
    return this.host.streamSimple(model, context, options);
  }

  completeSimple(
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage> {
    return this.streamSimple(model, context, options).result();
  }

  streamDeferred(): AssistantMessageEventStream {
    throw unsupported("deferredStream", undefined);
  }

  fetchDeferred(model: Model<Api>): Promise<never> {
    return Promise.reject(unsupported("deferredFetch", model.provider));
  }

  cancelDeferred(model: Model<Api>): Promise<never> {
    return Promise.reject(unsupported("deferredCancel", model.provider));
  }

  generateImages(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ModelsImagesOptions,
  ): Promise<AssistantImages> {
    return this.host.generateImages(model, context, options);
  }

  classify(
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ModelsClassifierOptions,
  ): Promise<ClassifierResult> {
    return this.host.classify(model, context, options);
  }
}
