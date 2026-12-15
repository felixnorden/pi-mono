import { Context, Duration, Effect, Layer, Option, Ref, Result, Schema, Stream } from "effect";
import { RpcClient, RpcClientError, RpcSerialization } from "effect/rpc";
import {
  SessionRpc,
  type BootstrapFrame,
  type ControlMessage,
  type PublishAck,
  type PublishBatch,
  type Refusal,
  type ResumeControls,
  type SiblingLaunch,
  type SpawnIdentity,
} from "../transport/contract.ts";
import { SocketLayer } from "../transport/socket.ts";
import type { SpawnInvocation } from "./spawner.ts";

/**
 * The child's side of the one wire: one connection to the session socket that
 * opens with its spawn identity and receives the spawn frame in answer,
 * publishes upward and subscribes downward. Every transport failure is the
 * link's own typed value; nothing here retries a call the caller can see.
 */

/** The connection is gone, or a call passed its deadline. */
export class LinkClosed extends Schema.TaggedError<LinkClosed, { readonly brand: unique symbol }>()(
  "LinkClosed",
  { socketPath: Schema.String },
) {}

/** The supervisor refused the spawn identity: a stale or foreign child. */
export class FrameRefused extends Schema.TaggedError<
  FrameRefused,
  { readonly brand: unique symbol }
>()("FrameRefused", { detail: Schema.String }) {}

/** A sibling launch as the workflow asks for it: the link adds its own run id and token. */
export type SiblingRequest = Omit<SiblingLaunch, "runId" | "token">;

/** The transport a link is built on; the production one is the RPC client, the test one a fake. */
export interface LinkOps {
  readonly bootstrap: (
    identity: SpawnIdentity,
  ) => Effect.Effect<Result.Result<BootstrapFrame, Refusal>, LinkFailure>;
  readonly publish: (
    batch: PublishBatch,
  ) => Effect.Effect<Result.Result<PublishAck, Refusal>, LinkFailure>;
  readonly launchRun: (
    sibling: SiblingLaunch,
  ) => Effect.Effect<Result.Result<string, Refusal>, LinkFailure>;
  readonly control: (payload: ResumeControls) => Stream.Stream<ControlMessage, LinkFailure>;
  /** Abandon the connection after a deadline; the child exits through its guardian. */
  readonly abandon: Effect.Effect<void>;
}

/** Every transport failure the link maps onto its own two values. */
type LinkFailure = LinkClosed | FrameRefused | RpcClientError.RpcClientError;

/** The invocation's identity as the one payload the child sends. */
export const identityOf = (invocation: SpawnInvocation): SpawnIdentity => ({
  version: 1,
  runId: invocation.runId,
  sessionId: invocation.sessionId,
  token: invocation.token,
  cwd: invocation.cwd,
  storePath: invocation.storePath,
  lockPath: invocation.lockPath,
});

const make = Effect.fnUntraced(function* (
  ops: LinkOps,
  socketPath: string,
  handshakeTimeoutMs: number,
  seeded?: SpawnIdentity,
) {
  const identity = yield* Ref.make<Option.Option<SpawnIdentity>>(
    seeded === undefined ? Option.none() : Option.some(seeded),
  );
  const closed = (): LinkClosed => LinkClosed.make({ socketPath });

  const bootstrap = Effect.fn("ChildLink.bootstrap")(function* (invocation: SpawnInvocation) {
    const spawn = identityOf(invocation);
    yield* Ref.set(identity, Option.some(spawn));
    return yield* ops.bootstrap(spawn).pipe(
      Effect.mapError((cause) => (Schema.is(FrameRefused)(cause) ? cause : closed())),
      Effect.flatMap((outcome) =>
        Result.isFailure(outcome)
          ? Effect.fail(FrameRefused.make({ detail: outcome.failure.detail }))
          : Effect.succeed(outcome.success),
      ),
      Effect.timeoutOption(Duration.millis(handshakeTimeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: Effect.fnUntraced(function* () {
            yield* ops.abandon;
            return yield* closed();
          }),
          onSome: Effect.succeed,
        }),
      ),
    );
  });

  const publish = Effect.fn("ChildLink.publish")(function* (batch: PublishBatch) {
    const outcome = yield* ops.publish(batch).pipe(Effect.mapError(() => closed()));
    if (Result.isFailure(outcome)) return yield* closed();
    return outcome.success;
  });

  // The identity is the link's own: the caller names what it wants, never its token.
  const launchRun = Effect.fn("ChildLink.launchRun")(function* (sibling: SiblingRequest) {
    const spawn = yield* Ref.get(identity);
    if (Option.isNone(spawn)) return yield* closed();
    return yield* ops
      .launchRun({ ...sibling, runId: spawn.value.runId, token: spawn.value.token })
      .pipe(Effect.mapError(() => closed()));
  });

  const subscribe = (from: number): Stream.Stream<ControlMessage, LinkClosed> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const spawn = yield* Ref.get(identity);
        return Option.match(spawn, {
          onNone: () => Stream.fail(closed()),
          onSome: (value) =>
            ops
              .control({ runId: value.runId, token: value.token, from })
              .pipe(Stream.mapError(() => closed())),
        });
      }),
    );

  return { bootstrap, publish, launchRun, subscribe };
});

/** The supervisor's side of the wire, as the test fake implements it. */
export interface SessionEndpointFake {
  readonly bootstrap: (
    identity: SpawnIdentity,
  ) => Effect.Effect<Result.Result<BootstrapFrame, Refusal>, FrameRefused>;
  readonly publish: (
    batch: PublishBatch,
  ) => Effect.Effect<Result.Result<PublishAck, Refusal>, LinkClosed>;
  readonly launchRun: (
    sibling: SiblingLaunch,
  ) => Effect.Effect<Result.Result<string, Refusal>, LinkClosed>;
  readonly control: (from: number) => Stream.Stream<ControlMessage, LinkClosed>;
  readonly close: () => void;
}

/** The one client value, so the RPC client is built once per layer. */
// oxlint-disable-next-line @ftrdotdev/effect-conventions/inline-service-shape -- RpcClient.FromGroup derives the RPC surface; spelling it out would drift from SessionRpc
class LinkClient extends Context.Service<
  LinkClient,
  RpcClient.FromGroup<typeof SessionRpc, RpcClientError.RpcClientError>
>()("@ftrdotdev/pi-delegates/runtime/link/LinkClient") {}

export class ChildLink extends Context.Service<
  ChildLink,
  {
    readonly bootstrap: (
      invocation: SpawnInvocation,
    ) => Effect.Effect<BootstrapFrame, LinkClosed | FrameRefused>;
    readonly publish: (batch: PublishBatch) => Effect.Effect<PublishAck, LinkClosed>;
    readonly launchRun: (
      sibling: SiblingRequest,
    ) => Effect.Effect<Result.Result<string, Refusal>, LinkClosed>;
    readonly subscribe: (from: number) => Stream.Stream<ControlMessage, LinkClosed>;
  }
>()("@ftrdotdev/pi-delegates/runtime/link/ChildLink") {
  /** The production link: an RPC client over the one session socket. */

  /** The link's behaviour over a fake endpoint, which answers from a script. */
}
export const ChildLinkLayer = (
  socketPath: string,
  handshakeTimeoutMs = 5_000,
): Layer.Layer<ChildLink> => {
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provideMerge(
      Layer.mergeAll(SocketLayer(socketPath), RpcSerialization.layerSchemaBinary()),
    ),
  );
  // oxlint-disable-next-line effecttsgo/missed-pipeable-opportunity -- the RPC client is built from a scoped effect and provided as a layer, not from a pipeable call
  const client = Layer.unwrap(
    RpcClient.make(SessionRpc).pipe(Effect.map((built) => Layer.succeed(LinkClient, built))),
  ).pipe(Layer.provide(protocol));
  return Layer.effect(
    ChildLink,
    Effect.gen(function* () {
      const built = yield* LinkClient;
      const service = yield* make(
        {
          bootstrap: built.bootstrap,
          publish: built.publish,
          launchRun: built.launchRun,
          control: built.control,
          abandon: Effect.void,
        },
        socketPath,
        handshakeTimeoutMs,
      );
      return ChildLink.of(service);
    }),
  ).pipe(Layer.provide(client), Layer.orDie);
};
export const ChildLinkTestLayer = (
  endpoint: SessionEndpointFake,
  options: {
    readonly socketPath?: string;
    readonly handshakeTimeoutMs?: number;
    /** The identity a bootstrap would have recorded, for a graph that launches without booting. */
    readonly identity?: SpawnIdentity;
  } = {},
): Layer.Layer<ChildLink> =>
  Layer.effect(
    ChildLink,
    Effect.gen(function* () {
      const service = yield* make(
        {
          bootstrap: endpoint.bootstrap,
          publish: endpoint.publish,
          launchRun: endpoint.launchRun,
          control: (payload) => endpoint.control(payload.from),
          abandon: Effect.sync(() => endpoint.close()),
        },
        options.socketPath ?? "test",
        options.handshakeTimeoutMs ?? 5_000,
        options.identity,
      );
      return ChildLink.of(service);
    }),
  );
