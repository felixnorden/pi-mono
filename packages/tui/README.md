# pi-tui

House TUI components and the pi interface extension, built on the
[pi coding agent](https://pi.dev) and Effect.

Package: `@ftrdotdev/pi-tui` · [MIT](LICENSE)

![A pi session with the house header: a bordered box with the pi logo and the line Let's make some Pi(e), above the bordered editor and the two-line footer](https://raw.githubusercontent.com/felixnorden/pi-mono/main/docs/images/pi-tui.png)

The house chrome in a live session: the logo header, the bordered editor, and
the footer that reports cwd, git state, runtime, context use, model and cost.

## What it is

`pi-tui` has two sides:

1. **Components** — composable, theme-aware UI pieces that other `@ftrdotdev`
   packages and pi extensions import as code: `makeBorderedBox` for themed
   boxes, `defineComponent` for closure-based components, and a pure
   box-frame model that does string/geometry arithmetic without pi or effect
   imports (available at `@ftrdotdev/pi-tui/box-frame`).

2. **The interface extension** — a pi extension that installs the session
   chrome: header, footer (git status, runtime info, thinking level, usage,
   cost), editor autocomplete, the `/settings` command, preview, and turn
   telemetry. It registers through the `pi` field in `package.json` and loads
   `src/index.ts`; it is deliberately not re-exported from the component
   barrel, so importing a component never drags in the extension's side
   effects.

## Installation

Install the extension from npm:

```bash
pi install npm:@ftrdotdev/pi-tui
```

To use only the components without the extension, depend on it from your own
package:

```bash
bun add @ftrdotdev/pi-tui
npm i @ftrdotdev/pi-tui
```

```ts
import { makeBorderedBox, type BorderedBoxOptions } from "@ftrdotdev/pi-tui";
import { buildBoxFrame, type BoxFrameOptions } from "@ftrdotdev/pi-tui/box-frame";
```

## Component model

Components handed to pi (`setWidget`, `ui.custom`, `setFooter`,
`setHeader`, `setEditorComponent`, entry renderers) must be plain objects
built from closures: pi-tui invokes `render`/`invalidate` as methods of the
wrapper object it was given, so an unbound class method would lose `this`.
`makeBorderedBox` and `defineComponent` build closure components that carry
no `this` and survive any hand-off.

## The `/settings` command

`/settings` opens the TUI settings UI and writes `tui.json` in the pi agent
directory. The **Compaction** tab is shown only when the tracker extension is
loaded. It carries nine rows: the on/off switch, the classifier choice,
`Needs-context probability`, `Minimum answer confidence`, `Compaction minimum
(tokens)`, `Compaction minimum (window fraction)`, `Context warning (tokens)`,
`Context warning (window fraction)` and `Max items judged`. Every numeric
row opens an inline editor on `Enter` or `Space`: type a value and press
`Enter` to save, or `Esc` to cancel. Invalid text stays in the editor with a
warning. `+`/`-` still step the selected row: 10,000 tokens, 0.05 of the
window, or 1 for `Max items judged`. Values clamp on save: the token rows to
10,000–1,000,000 and 10,000–2,000,000, the fraction rows to 0.05–0.95, and
`Max items judged` to 1–20. The tracker reads the same keys;
`packages/tracker/README.md` holds the full table.

The keybinding hint is rendered below the list at the bottom of the dialog.
On short terminals the list shrinks and scrolls, dropping list rows before the
hint, so the hint stays visible whenever the dialog chrome fits.

## Development

| Command             | Purpose                                      |
| ------------------- | -------------------------------------------- |
| `bun test`          | Run the test suite (vitest + @effect/vitest) |
| `bun test:watch`    | Run the test suite in watch mode             |
| `bunx tsc --noEmit` | Type check                                   |
| `bun lint`          | Lint with oxlint                             |
