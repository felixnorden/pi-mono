import { Duration, Effect, Stream } from "effect";
import type { ChildLink, LinkClosed } from "../runtime/link.ts";
import type { ControlMessage } from "../transport/contract.ts";

/** How long a closed link waits before it resumes from the applied cursor. */
export const RESUME_DELAY_MS = 250;

/**
 * The child's link guardian: consume the control stream, advance the applied
 * cursor as each message lands, and re-subscribe from that cursor when the
 * connection drops. A supervisor restart therefore resumes the child's tail
 * instead of losing it.
 */
export const guard = (
  link: ChildLink["Service"],
  from: number,
  onMessage: (message: ControlMessage) => Effect.Effect<void, LinkClosed>,
): Effect.Effect<never> =>
  Effect.gen(function* () {
    let cursor = from;
    while (true) {
      yield* link.subscribe(cursor).pipe(
        Stream.runForEach((message) =>
          Effect.gen(function* () {
            yield* onMessage(message);
            cursor = message.id;
          }),
        ),
        Effect.ignore,
      );
      yield* Effect.sleep(Duration.millis(RESUME_DELAY_MS));
    }
  });
