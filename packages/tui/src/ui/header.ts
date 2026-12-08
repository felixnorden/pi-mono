import { VERSION, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Array as EffectArray, Context, Effect, Layer } from "effect";
import { makeBorderedBox } from "../components/bordered-box.ts";
import { defineComponent, type DisposableComponent } from "../components/define-component.ts";
import { renderLogo } from "./render-helpers.ts";
import { center } from "../utils.ts";
import type { ChromePort } from "../chrome/port.ts";

/**
 * Process-wide flag: the raw screen clear runs at most once per launch.
 * `Symbol.for` keeps the same key across extension module reloads, so a
 * `/reload` re-import does not reset it.
 */
const SCREEN_CLEARED_KEY = Symbol.for("@ftrdotdev/pi-tui/screen-cleared");

type ScreenClearedGlobal = typeof globalThis & { [SCREEN_CLEARED_KEY]?: boolean };

/** Test seam: forget that the screen was cleared, so a test can assert it. */
export function resetScreenClearMemory(): void {
  delete (globalThis as ScreenClearedGlobal)[SCREEN_CLEARED_KEY];
}

/**
 * Clear the visible screen and home the cursor, at most once per process.
 *
 * The write bypasses pi-tui, so it is only safe before the TUI has painted:
 * on the first regular-mode mount, when the screen still holds the shell
 * prompt. Every later mount (reload, new, fork, resume, settings toggle)
 * happens while pi-tui holds the previous lines and its cursor row; clearing
 * then desyncs the differential renderer and leaves regions such as an
 * extension widget blank until the next full repaint.
 */
function clearVisibleScreenOnce(): void {
  if (!process.stdout.isTTY) return;
  const globals = globalThis as ScreenClearedGlobal;
  if (globals[SCREEN_CLEARED_KEY] ?? false) return;
  globals[SCREEN_CLEARED_KEY] = true;
  process.stdout.write("\x1b[2J\x1b[H");
}

/**
 * Pi header widget (`setHeader`), framed in the house rounded box.
 *
 * The header is a deterministic brand box: the logo and the title inside the
 * shared frame, with `Pi vVERSION` in the border label. Model identity,
 * thinking level and cwd belong to the footer; the header declares only its
 * version fact, which `buildBoxFrame` omits when it cannot fit.
 *
 * Construction follows the house service pattern (preview.ts): the service
 * builds through a `Layer.effect` factory, its render is a named synchronous
 * total effect, and the closure component handed to pi runs the render effect
 * with `Effect.runSync` per invocation.
 */
export class HeaderRenderService extends Context.Service<
  HeaderRenderService,
  { readonly render: (width: number) => Effect.Effect<readonly string[]> }
>()("@ftrdotdev/pi-tui/ui/header/HeaderRenderService") {
  static layer(port: ChromePort): Layer.Layer<HeaderRenderService> {
    return Layer.effect(
      HeaderRenderService,
      Effect.gen(function* () {
        // Keep the factory generator-shaped; the layer shape is plan 2's seam.
        yield* Effect.void;
        // Named synchronous total step: the centered brand body, rendered at
        // `innerWidth` because the frame owns the two rail columns.
        const renderBody = (theme: Theme, innerWidth: number) =>
          Effect.sync(function () {
            const paint = (s: string) => theme.fg("accent", s);
            const bold = (s: string) => theme.bold(s);
            return [
              ...EffectArray.map(renderLogo(paint), (line) => center(line, innerWidth)),
              center(bold("Let's make some Pi(e)"), innerWidth),
            ];
          });

        const render = Effect.fn("HeaderRenderService.render")(function* (width: number) {
          const theme = port.facts.theme(); // per-render live read
          const paint = (s: string) => theme.fg("accent", s);

          if (width < 24) return [paint(`Pi v${VERSION}`)]; // short-circuit

          const innerWidth = width - 2;
          const bodyLines = yield* renderBody(theme, innerWidth);
          // The body component renders the precomputed centered lines;
          // makeBorderedBox pads them into the frame rails.
          const body = defineComponent({
            render: () => bodyLines,
            invalidate: () => {},
          });
          return makeBorderedBox(body, theme, {
            label: `${paint("Pi")} v${VERSION}`,
            paddingX: 0,
          }).render(width);
        });

        return HeaderRenderService.of({ render });
      }),
    );
  }
}

/**
 * Register the header widget with `ctx.ui.setHeader` and return a cleanup
 * that unregisters it. The mount factory builds the service layer
 * synchronously at mount, disposes the previous mount on re-mount, and hands
 * pi a closure component whose `render` runs the service's render effect
 * synchronously.
 */
export function installHeader(ctx: ExtensionContext, port: ChromePort): () => void {
  let header: DisposableComponent | undefined;
  ctx.ui.setHeader((tui) => {
    // Regular mode keeps the terminal's scrollback, so the first mount clears
    // the previous screen. Fullscreen owns the alternate screen, which is
    // already fresh; clearing there only flickers. The once guard keeps a
    // re-mount from desyncing pi-tui's differential renderer.
    if (tui.mode === "regular") clearVisibleScreenOnce();
    // Re-mount: dispose the previous instance before building the new one.
    if (header?.dispose !== undefined) header.dispose();
    // Build the service layer and run construction synchronously at mount.
    const svc = Context.get(
      Effect.runSync(
        Effect.context<HeaderRenderService>().pipe(Effect.provide(HeaderRenderService.layer(port))),
      ),
      HeaderRenderService,
    );
    header = defineComponent({
      render: (width: number) => Effect.runSync(svc.render(width)), // only sync run at the seam
      invalidate: () => {},
      dispose: () => {},
    });
    return header;
  });
  return () => {
    if (header?.dispose !== undefined) header.dispose();
    header = undefined;
    ctx.ui.setHeader(undefined);
  };
}
