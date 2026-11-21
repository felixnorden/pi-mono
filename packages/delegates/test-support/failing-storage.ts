import type { Storage } from "@earendil-works/pi-durable";

/** Wraps a Storage and lets a test fail the next commit. */
export const failingStorage = (
  base: Storage,
): { readonly storage: Storage; readonly failNext: () => void } => {
  let fail = false;
  const storage = new Proxy(base, {
    get(target, property, receiver) {
      if (property === "commit") {
        return (...args: Parameters<Storage["commit"]>) => {
          if (fail) {
            fail = false;
            return Promise.reject(new Error("storage failed"));
          }
          return target.commit(...args);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    storage,
    failNext: () => {
      fail = true;
    },
  };
};
