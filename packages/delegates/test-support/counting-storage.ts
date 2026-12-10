import type { Storage } from "@earendil-works/pi-durable";

/** A storage seam that counts its opens, so a test proves a store was never opened. */
export interface CountingStorage {
  /** How many times the seam's open ran. */
  readonly opens: () => number;
  /** The seam's open, as the layer would call it. */
  readonly open: () => Promise<Storage>;
}

/**
 * The counting double for the storage seam: `open` increments and delegates,
 * or throws when no store may open at all.
 */
export const countingStorage = (
  open: () => Promise<Storage> = () => Promise.reject(new Error("no store may open here")),
): CountingStorage => {
  let opens = 0;
  return {
    opens: () => opens,
    open: () => {
      opens += 1;
      return open();
    },
  };
};
