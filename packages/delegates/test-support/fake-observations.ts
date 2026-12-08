/* oxlint-disable effecttsgo/async-function -- imports no Effect module, so the Effect-native form is unavailable */
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  JsonObject,
  SessionDocFamilyToken,
  SessionDocToken,
  TaskGraph,
} from "@earendil-works/pi-durable";
import type { RunActivity } from "../src/presentation/activity.ts";
import type { Detach, DocEndKind, DocSink, ObservationSeam } from "../src/runtime/observe.ts";

interface Attachment {
  readonly advance: (value: unknown) => void;
  readonly end: (kind: DocEndKind, reason?: string) => void;
  readonly activity?: (activity: RunActivity) => void;
}

export interface FakeObservations extends ObservationSeam {
  /** Every successful attach, in order. */
  readonly attaches: string[];
  /** Every detach the owner asked for, in order; each address at most once per attach. */
  readonly detaches: string[];
  /** Addresses the double refused, in order. */
  readonly refusals: string[];
  /** Every failed attach, in order. */
  readonly failures: { readonly address: string; readonly error: Error }[];
  readonly attached: () => string[];
  /** Push one document change at an attached address. */
  readonly push: (address: string, value?: unknown) => void;
  /** Push one activity arrival at an attached `live:` address. */
  readonly pushActivity: (address: string, activity: RunActivity) => void;
  /** End one attached address once. */
  readonly end: (address: string, kind: DocEndKind, reason?: string) => void;
  readonly refuseOnce: (address: string) => void;
  readonly failOnce: (address: string, error: Error) => void;
}

/**
 * The observation seam as a recording double: it holds one sink per address,
 * lets a test push a document or an activity, end an address, and refuses or
 * fails one attach. Nothing here touches a harness.
 */
export const fakeObservations = (
  options: {
    readonly onDetach?: (address: string) => void;
  } = {},
): FakeObservations => {
  const attachments = new Map<string, Attachment>();
  const attaches: string[] = [];
  const detaches: string[] = [];
  const refusals: string[] = [];
  const failures: { address: string; error: Error }[] = [];
  const refused = new Set<string>();
  const failing = new Map<string, Error>();

  const attach = (address: string, attachment: Attachment): Detach | undefined => {
    const error = failing.get(address);
    if (error !== undefined) {
      failing.delete(address);
      failures.push({ address, error });
      throw error;
    }
    if (refused.delete(address)) {
      refusals.push(address);
      return undefined;
    }
    attachments.set(address, attachment);
    attaches.push(address);
    return () => {
      if (!attachments.delete(address)) return;
      detaches.push(address);
      options.onDetach?.(address);
    };
  };

  const sinkAt = (address: string): Attachment | undefined => attachments.get(address);

  const seam: ObservationSeam = {
    async observeSessionDoc<T extends JsonObject>(
      address: string,
      _token: SessionDocToken<T>,
      sink: DocSink<T>,
    ) {
      return attach(address, {
        advance: (value) => sink.advance(value as Readonly<T>),
        end: (kind, reason) => sink.end(kind, reason),
      });
    },
    async observeFamilyDoc<T extends JsonObject, I extends JsonValue>(
      address: string,
      _token: SessionDocFamilyToken<T, I>,
      _key: string,
      sink: DocSink<T>,
    ) {
      return attach(address, {
        advance: (value) => sink.advance(value as Readonly<T>),
        end: (kind, reason) => sink.end(kind, reason),
      });
    },
    async observeTaskGraph(address: string, sink: DocSink<TaskGraph>) {
      const detach = attach(address, {
        advance: (value) => sink.advance(value as Readonly<TaskGraph>),
        end: (kind, reason) => sink.end(kind, reason),
      });
      if (detach === undefined) throw new Error(`the fake refused ${address}`);
      return detach;
    },
    async watchActivity(
      address: string,
      _conversationId: number,
      onActivity: (activity: RunActivity) => void,
      onEnd?: (kind: DocEndKind, reason?: string) => void,
    ) {
      const detach = attach(address, {
        advance: () => {},
        end: (kind, reason) => onEnd?.(kind, reason),
        activity: onActivity,
      });
      if (detach === undefined) throw new Error(`the fake refused ${address}`);
      return detach;
    },
  };

  return Object.assign(seam, {
    attaches,
    detaches,
    refusals,
    failures,
    attached: () => [...attachments.keys()],
    push: (address: string, value?: unknown) => {
      sinkAt(address)?.advance(value);
    },
    pushActivity: (address: string, activity: RunActivity) => {
      sinkAt(address)?.activity?.(activity);
    },
    end: (address: string, kind: DocEndKind, reason?: string) => {
      sinkAt(address)?.end(kind, reason);
    },
    refuseOnce: (address: string) => {
      refused.add(address);
    },
    failOnce: (address: string, error: Error) => {
      failing.set(address, error);
    },
  });
};
