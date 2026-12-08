import { Array as EffectArray, Effect, Layer } from "effect";
import type { SessionRuntime } from "../src/runtime/session.ts";

export interface SnapshotRead {
  /** The document kind, for example `delegates.run`. */
  readonly kind: string;
  /** The family key, when the read names one. */
  readonly key?: string;
}

export interface CountingRuntime {
  readonly runtime: SessionRuntime;
  readonly reads: readonly SnapshotRead[];
  /** Reads of one kind, and of one key when given. */
  count(kind: string, key?: string): number;
}

type SnapshotToken = { readonly definition: { readonly kind: string } };

/** Wraps a runtime and records every snapshot read by token kind and key. */
export const countingRuntime = (runtime: SessionRuntime): CountingRuntime => {
  const reads: SnapshotRead[] = [];
  const proxy = new Proxy(runtime, {
    get(target, property) {
      if (property === "snapshot") {
        return (token: SnapshotToken, key?: string) => {
          reads.push(
            key === undefined
              ? { kind: token.definition.kind }
              : { kind: token.definition.kind, key },
          );
          return (target.snapshot as (doc: unknown, docKey?: string) => Promise<unknown>)(
            token,
            key,
          );
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    runtime: proxy,
    reads,
    count: (kind, key) =>
      EffectArray.filter(
        reads,
        (read) => read.kind === kind && (key === undefined || read.key === key),
      ).length,
  };
};

export interface CountingLayer {
  /** Constructions so far: a count, never a duration. */
  builds: number;
}

/** Wraps a layer and counts its construction. */
export const countingLayer = <A, E, R>(
  layer: Layer.Layer<A, E, R>,
  counter: CountingLayer,
): Layer.Layer<A, E, R> =>
  Layer.tap(layer, () =>
    Effect.sync(() => {
      counter.builds += 1;
    }),
  );
