import { Context, Layer } from "effect";

export class SessionLifecycle {
  private current = 0;
  private shutDown = false;

  start(): void {
    this.current++;
    this.shutDown = false;
  }

  shutdown(): void {
    this.shutDown = true;
  }

  isCurrent(generation?: number): boolean {
    if (this.shutDown) return false;
    if (generation === undefined) return true;
    return generation === this.current;
  }

  currentGeneration(): number {
    return this.current;
  }
}

/**
 * The session generation counter resolved from the layer graph. The pure
 * `SessionLifecycle` class stays the state machine; the service only moves
 * acquisition and lifetime into the environment, so two layer builds cannot
 * see each other's generation.
 */
export class SessionLifecycleService extends Context.Service<
  SessionLifecycleService,
  Pick<SessionLifecycle, "start" | "shutdown" | "isCurrent" | "currentGeneration">
>()("@ftrdotdev/pi-tui/session-lifecycle/SessionLifecycleService") {
  static readonly layer: Layer.Layer<SessionLifecycleService> = Layer.sync(
    SessionLifecycleService,
    () => SessionLifecycleService.of(new SessionLifecycle()),
  );

  /** Test layer: same construction, one fresh counter per build. */
  static readonly layerTest: Layer.Layer<SessionLifecycleService> = SessionLifecycleService.layer;
}
