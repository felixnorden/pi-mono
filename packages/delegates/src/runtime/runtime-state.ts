/** Where one session stands: the harness reports into it, and the surfaces read it. */
export type RuntimeState =
  | { readonly kind: "opening" }
  | { readonly kind: "ready" }
  | { readonly kind: "failing"; readonly reason: string }
  | { readonly kind: "closed"; readonly reason?: string };

/** The one mutable state and its listeners: the session's whole lifecycle surface. */
export interface RuntimeStateMachine {
  readonly state: () => RuntimeState;
  readonly setState: (state: RuntimeState) => void;
  /** Registers a listener; the returned function detaches it. */
  readonly onState: (listener: (state: RuntimeState) => void) => () => void;
}

/**
 * A state value and its listener set, with no harness and no layer: a session
 * starts `opening`, the harness moves it, and presentation subscribes.
 */
export const makeRuntimeState = (): RuntimeStateMachine => {
  let state: RuntimeState = { kind: "opening" };
  const listeners = new Set<(state: RuntimeState) => void>();
  return {
    state: () => state,
    setState: (next) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
