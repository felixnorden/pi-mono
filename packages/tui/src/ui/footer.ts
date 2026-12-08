import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Array as EffectArray, Context, Effect, Layer } from "effect";
import { resolveGlyphs } from "../icons.ts";
import { effortColor, formatCwd, isNonEmptyString, providerColor, truncatePath } from "../utils.ts";
import type { ModelMeta, UsageTotals } from "../state.ts";
import { defineComponent } from "../components/define-component.ts";
import { DECLARATIONS, narrowCap } from "../chrome/declarations.ts";
import { composeLine, fitSurface, type Decision } from "../chrome/budget.ts";
import type { ChromePort } from "../chrome/port.ts";
import {
  renderContextBar,
  renderCostSegment,
  renderExtensionStatusLines,
  renderGitBranchSegment,
  renderGitCommitSegment,
  renderGitStatusSegment,
  renderRuntimeSegment,
  renderTimerSegment,
  renderTokenCountsSegment,
} from "./render-helpers.ts";

/**
 * Live hooks the extension injects into the footer so the widget can
 * request re-renders and git refreshes without owning their scheduling.
 */
export interface FooterHooks {
  setRequestRender: (fn: (() => void) | undefined) => void;
  scheduleGitRefresh: () => void;
}

/** The fit options every footer planner passes to the budget engine. */
const fitOptions = (theme: Theme, width: number) => {
  const cap = narrowCap(width);
  return {
    measure: visibleWidth,
    ...(cap === undefined ? {} : { maxPerLine: cap }),
    truncate: (text: string, grant: number, ellipsis: string) =>
      truncateToWidth(text, grant, theme.fg("dim", ellipsis)),
  };
};

/** The composite model block: glyph, provider and model, joined by dim dots. */
function renderModelIdentity(
  theme: Theme,
  meta: ModelMeta,
  glyphs: ReturnType<typeof resolveGlyphs>,
): string {
  const provider =
    meta.provider !== "" && meta.provider !== "Unknown"
      ? ` ${theme.fg(providerColor(meta.provider), meta.provider)}`
      : "";
  return `${theme.fg("mdLink", glyphs.model)}${provider}${theme.fg("dim", " · ")}${theme.fg("text", meta.model)}`;
}

/**
 * Line 1's fact decisions: cwd, git and the timer on the left, the context
 * occupancy bar on the right, fitted by declared priority and degradation.
 */
export function planFooterLine1(port: ChromePort, width: number): readonly Decision[] {
  const theme = port.facts.theme();
  const config = port.facts.config();
  const segments = config.footerSegments;
  const glyphs = resolveGlyphs(config.icons.mode);
  const resolved: { id: string; text: string }[] = [];
  const push = (id: string, text: string) => {
    if (text !== "") resolved.push({ id, text });
  };

  if (segments.cwd) {
    const maxCwd = Math.min(30, Math.max(10, Math.floor(width * 0.4)));
    push(
      "cwd",
      `${theme.fg("mdLink", glyphs.cwd)} ${theme.fg("accent", truncatePath(formatCwd(port.facts.cwd()), maxCwd))}`,
    );
  }
  const git = port.facts.git();
  push("gitBranch", renderGitBranchSegment(theme, git, glyphs, segments));
  push("gitCommit", renderGitCommitSegment(theme, git, segments));
  push("gitStatus", renderGitStatusSegment(theme, git, glyphs, segments));
  const timer = renderTimerSegment(
    theme,
    port.facts.activity(),
    port.facts.lastDoneIn(),
    glyphs,
    port.facts.now(),
  );
  if (timer !== undefined) {
    push("workTimer", timer.total);
    push("workSplit", timer.split);
  }
  if (segments.runtime) {
    push("runtime", renderRuntimeSegment(theme, port.facts.runtime(), config.icons.mode));
  }
  if (segments.context) {
    push("contextOccupancy", renderContextBar(theme, port.facts.contextUsage(), glyphs));
  }

  return fitSurface(
    EffectArray.filter(DECLARATIONS.footer, (declaration) => declaration.line === 1),
    resolved,
    width,
    fitOptions(theme, width),
  );
}

/**
 * Line 2's fact decisions: the model identity block on the left, token totals
 * and cost on the right. The thinking level is a separate declared fact, so it
 * yields before the model identity.
 */
export function planFooterLine2(port: ChromePort, width: number): readonly Decision[] {
  const theme = port.facts.theme();
  const config = port.facts.config();
  const segments = config.footerSegments;
  const glyphs = resolveGlyphs(config.icons.mode);
  const meta = port.facts.model();
  const totals: UsageTotals = port.facts.usage();
  const resolved: { id: string; text: string }[] = [
    { id: "modelIdentity", text: renderModelIdentity(theme, meta, glyphs) },
    {
      id: "thinking",
      text:
        isNonEmptyString(meta.effort) && meta.effort !== "off"
          ? theme.fg(effortColor(meta.effort), `${glyphs.thinking} ${meta.effort}`)
          : "",
    },
    { id: "tokenCounts", text: renderTokenCountsSegment(theme, totals, glyphs, segments) },
    { id: "cost", text: renderCostSegment(theme, totals, glyphs, segments) },
  ];

  return fitSurface(
    EffectArray.filter(DECLARATIONS.footer, (declaration) => declaration.line === 2),
    resolved,
    width,
    fitOptions(theme, width),
  );
}

/** Every fitted footer decision (lines 1 and 2), for the frame planner. */
export function planFooter(port: ChromePort, width: number): readonly Decision[] {
  return [...planFooterLine1(port, width), ...planFooterLine2(port, width)];
}

/**
 * The footer render pipeline as an Effect service (house pattern, preview.ts):
 * a `Layer.effect` factory capturing the port and the injected live getters,
 * named synchronous total steps for each line, and a single public `render`
 * member. Live inputs are re-read on every run; nothing is snapshotted at
 * service build.
 */
export class FooterRenderService extends Context.Service<
  FooterRenderService,
  { readonly render: (width: number) => Effect.Effect<string[]> }
>()("@ftrdotdev/pi-tui/ui/footer/FooterRenderService") {
  static layer(port: ChromePort): Layer.Layer<FooterRenderService> {
    return Layer.effect(
      FooterRenderService,
      Effect.sync(function () {
        // Named synchronous total step: wrapped extension status lines.
        const renderExtensionLines = (
          theme: Theme,
          extensionStatuses: ReadonlyMap<string, string>,
          glyphs: ReturnType<typeof resolveGlyphs>,
          width: number,
        ) =>
          Effect.sync(function () {
            return renderExtensionStatusLines(theme, extensionStatuses, glyphs, width);
          });

        const render = Effect.fn("FooterRenderService.render")(function* (
          width: number,
        ): Effect.fn.Return<string[]> {
          if (width <= 0) return [""]; // guard, keeps the seam safe on tiny widths

          const theme = port.facts.theme(); // per-render live read (single theme source)
          const config = port.facts.config();
          const segments = config.footerSegments;
          const glyphs = resolveGlyphs(config.icons.mode);

          const line1 = composeLine(planFooterLine1(port, width), width, (s) => theme.fg("dim", s));
          const line2 = composeLine(planFooterLine2(port, width), width, (s) => theme.fg("dim", s));
          const mainLines = [line1, line2];
          if (!segments.extensionStatuses) return mainLines;
          const ext = yield* renderExtensionLines(
            theme,
            port.facts.extensionStatuses(),
            glyphs,
            width,
          );
          return [...mainLines, ...ext];
        });

        return FooterRenderService.of({ render });
      }),
    );
  }
}

/**
 * Register the footer widget with `ctx.ui.setFooter` and return a cleanup
 * that unregisters it. The mount factory keeps the plain mount-time side
 * effects (request-render hook + branch-change subscription), builds the
 * service layer synchronously at mount, and hands pi a closure component
 * whose `render` runs the service's render effect synchronously and whose
 * `dispose` clears the subscription and the hook.
 */
export function installFooter(
  ctx: ExtensionContext,
  port: ChromePort,
  hooks: FooterHooks,
): () => void {
  ctx.ui.setFooter((_tui, _theme, footerData) => {
    hooks.setRequestRender(() => _tui.requestRender());
    const unsubBranch = footerData.onBranchChange(() => {
      hooks.scheduleGitRefresh();
      _tui.requestRender();
    });

    // The mount supplies the live extension statuses; every other fact comes
    // from the shared port.
    const svc = Context.get(
      Effect.runSync(
        Effect.context<FooterRenderService>().pipe(
          Effect.provide(
            FooterRenderService.layer({
              facts: {
                ...port.facts,
                extensionStatuses: () => footerData.getExtensionStatuses(),
              },
            }),
          ),
        ),
      ),
      FooterRenderService,
    );

    return defineComponent({
      dispose() {
        unsubBranch();
        hooks.setRequestRender(undefined);
      },
      invalidate() {},
      render(width: number): string[] {
        return Effect.runSync(svc.render(width)); // only sync run at the seam
      },
    });
  });

  return () => {
    ctx.ui.setFooter(undefined);
  };
}
