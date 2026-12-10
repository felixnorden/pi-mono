import { Array as EffectArray, Context, Effect, Layer, Result, Schema } from "effect";
import { available } from "../domain/orchestration/admission.ts";
import { isTerminalLifecycle, type RunLifecycle } from "../control/schema.ts";
import { ControlPlane } from "../control/plane.ts";
import { ClockService } from "./clock.ts";

/**
 * The supervisor's read half of admission: how many run slots are taken, per
 * lane and across the session, counted from the plane. It never starts or
 * stops a child; the router asks it before a claim.
 */

export interface AdmissionCaps {
  readonly laneCap: number;
  readonly sessionCeiling: number;
  /** How long until the router may re-check; the refusal carries the instant. */
  readonly pollMs: number;
}

export interface AdmissionRoom {
  readonly laneLive: number;
  readonly sessionLive: number;
}

export class AdmissionRefused extends Schema.TaggedError<
  AdmissionRefused,
  { readonly message: string; readonly retryAt: number }
>()("AdmissionRefused", { message: Schema.String, retryAt: Schema.Finite }) {}

const liveOf = (
  counts: readonly {
    readonly lane: string;
    readonly status: RunLifecycle;
    readonly count: number;
  }[],
  lane: string | undefined,
): number =>
  EffectArray.reduce(
    EffectArray.filter(
      counts,
      (count) => !isTerminalLifecycle(count.status) && (lane === undefined || count.lane === lane),
    ),
    0,
    (total, count) => total + count.count,
  );

export class AdmissionService extends Context.Service<
  AdmissionService,
  {
    readonly check: (lane: string) => Effect.Effect<Result.Result<AdmissionRoom, AdmissionRefused>>;
    readonly caps: () => AdmissionCaps;
  }
>()("@ftrdotdev/pi-delegates/runtime/admission-service/AdmissionService") {
  static layer(
    caps: AdmissionCaps,
  ): Layer.Layer<AdmissionService, never, ControlPlane | ClockService> {
    return Layer.effect(
      AdmissionService,
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const now = yield* ClockService;

        const check = Effect.fn("AdmissionService.check")(function* (lane: string) {
          const counts = yield* plane.laneCounts().pipe(Effect.orDie);
          const laneLive = liveOf(counts, lane);
          const sessionLive = liveOf(counts, undefined);
          const room = available(caps.laneCap, laneLive, caps.sessionCeiling, sessionLive);
          if (room <= 0) {
            return Result.fail(
              AdmissionRefused.make({
                message: `Lane "${lane}" is at its capacity: ${laneLive} of ${caps.laneCap} live, ${sessionLive} of ${caps.sessionCeiling} in the session.`,
                retryAt: now() + caps.pollMs,
              }),
            );
          }
          return Result.succeed({ laneLive, sessionLive });
        });

        return AdmissionService.of({ check, caps: () => caps });
      }),
    );
  }

  /** A scripted answer for a router test: the read half is the router's double. */
  static layerTest(
    answer: (lane: string) => Result.Result<AdmissionRoom, AdmissionRefused>,
    caps: AdmissionCaps = { laneCap: 3, sessionCeiling: 9, pollMs: 1_000 },
  ): Layer.Layer<AdmissionService> {
    return Layer.succeed(
      AdmissionService,
      AdmissionService.of({
        check: Effect.fn("AdmissionService.checkTest")((lane: string) =>
          Effect.succeed(answer(lane)),
        ),
        caps: () => caps,
      }),
    );
  }
}
