import type { Storage } from "@earendil-works/pi-durable";

/** Wraps a Storage and lets a test fail the next commit, or the next call of any kind. */
export const failingStorage = (
  base: Storage,
): {
  readonly storage: Storage;
  readonly failNext: () => void;
  readonly failAnyNext: () => void;
} => {
  let fail = false;
  let failAny = false;
  const failure = () => Promise.reject(new Error("storage failed"));
  const storage = new Proxy(base, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (failAny) {
          failAny = false;
          return failure();
        }
        if (property === "commit" && fail) {
          fail = false;
          return failure();
        }
        return (value as (...call: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    storage,
    failNext: () => {
      fail = true;
    },
    failAnyNext: () => {
      failAny = true;
    },
  };
};
