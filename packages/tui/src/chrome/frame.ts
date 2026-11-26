// The frame planner: one call yields the fact decisions for the fitted
// surfaces, so the quiet laws are asserted over the same data the renderers
// consume instead of over pixels. The header is exempt: `buildBoxFrame` owns
// its one fact's fit rule, and the frozen header table is its guard.
import type { Decision } from "./budget.ts";
import type { SurfaceId } from "./facts.ts";
import type { ChromePort } from "./port.ts";
import type { TurnTelemetry } from "../telemetry.ts";
import { planNotify } from "../telemetry.ts";
import { resolveGlyphs } from "../icons.ts";
import { planFooter } from "../ui/footer.ts";
import { planBorder, type BorderState } from "../ui/editor.ts";

export interface FramePlan {
  readonly surface: SurfaceId;
  readonly decisions: readonly Decision[];
}

/**
 * Plan the frame's fact decisions at `width`.
 *
 * `measurements` is the turn-scoped telemetry the caller owns (undefined
 * between turns); `border` is the editor-owned border state. Neither is read
 * from module state, so the planner stays pure over its inputs.
 */
export function planFrame(
  port: ChromePort,
  width: number,
  measurements: TurnTelemetry | undefined,
  border: BorderState,
): readonly FramePlan[] {
  const config = port.facts.config();
  const glyphs = resolveGlyphs(config.icons.mode);
  return [
    { surface: "footer", decisions: planFooter(port, width) },
    {
      surface: "notify",
      decisions:
        measurements === undefined || !config.telemetry.enabled
          ? []
          : planNotify(measurements, config.telemetry, width, glyphs, port.facts.theme()),
    },
    { surface: "border", decisions: planBorder(border, width) },
  ];
}
