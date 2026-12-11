/* oxlint-disable effecttsgo/prefer-effect-array -- a fake serves a plain script; the Effect-native form adds no coverage */
import { Effect, Result, Stream } from "effect";
import type {
  BootstrapFrame,
  ControlMessage,
  Refusal,
  SiblingLaunch,
} from "../src/transport/contract.ts";
import {
  FrameRefused,
  LinkClosed,
  type SessionEndpointFake as LinkEndpoint,
} from "../src/runtime/link.ts";

/** One server-side answer the fake serves from its script. */
export interface EndpointScript {
  readonly frame: BootstrapFrame;
  /** The control messages the endpoint holds; a subscribe serves those after `from`. */
  readonly messages?: readonly ControlMessage[];
  /** Refuse the identity instead of answering, to prove a stale child is refused. */
  readonly refuse?: boolean;
  /** The supervisor's answer to a sibling launch; absent refuses it as a non-workflow caller. */
  readonly launch?: (
    sibling: SiblingLaunch,
  ) => Effect.Effect<Result.Result<string, Refusal>, LinkClosed>;
}

export interface EndpointCall {
  readonly method: "connect" | "bootstrap" | "publish" | "launchRun" | "subscribe";
  readonly payload: unknown;
}

/**
 * A working in-memory substitute for the session endpoint, not a mock: it
 * answers from a script and records the conversation, because the link's
 * behaviour is a protocol conversation rather than a call count.
 */
export interface SessionEndpointFake extends LinkEndpoint {
  readonly calls: readonly EndpointCall[];
  readonly subscriptions: readonly number[];
  readonly closed: () => boolean;
}

export const fakeSessionEndpoint = (script: EndpointScript): SessionEndpointFake => {
  const calls: EndpointCall[] = [];
  const subscriptions: number[] = [];
  let closed = false;
  const socketPath = "fake";

  return {
    calls,
    subscriptions,
    closed: () => closed,
    close: () => {
      closed = true;
    },
    bootstrap: (identity) => {
      calls.push({ method: "connect", payload: identity });
      calls.push({ method: "bootstrap", payload: identity });
      return script.refuse === true
        ? Effect.fail(FrameRefused.make({ detail: "stale child" }))
        : Effect.succeed(Result.succeed(script.frame));
    },
    publish: (batch) => {
      calls.push({ method: "publish", payload: batch });
      return closed
        ? Effect.fail(LinkClosed.make({ socketPath }))
        : Effect.succeed(
            Result.succeed({ runId: batch.runId, applied: batch.records.at(-1)?.sequence ?? 0 }),
          );
    },
    launchRun: (sibling) => {
      calls.push({ method: "launchRun", payload: sibling });
      if (script.launch !== undefined) return script.launch(sibling);
      return closed
        ? Effect.fail(LinkClosed.make({ socketPath }))
        : Effect.succeed(Result.fail({ code: "not_workflow", detail: "not a workflow run" }));
    },
    control: (from) => {
      subscriptions.push(from);
      calls.push({ method: "subscribe", payload: from });
      if (closed) return Stream.fail(LinkClosed.make({ socketPath }));
      return Stream.fromIterable((script.messages ?? []).filter((message) => message.id > from));
    },
  };
};
