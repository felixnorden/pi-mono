export interface StubTui {
  /** How many times the mounted component asked for a frame. */
  readonly renders: number;
  readonly requestRender: () => void;
}

/** A TUI double: the only method the inspector's surfaces call is `requestRender`. */
export const makeStubTui = (): StubTui => {
  let renders = 0;
  return {
    get renders() {
      return renders;
    },
    requestRender: () => {
      renders += 1;
    },
  };
};
