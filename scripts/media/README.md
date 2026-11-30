# README imagery

The images in `docs/images/` are captures of a real pi session, not mockups.
This directory holds the tools that turn a Rex terminal capture into a PNG, and
the notes to re-shoot the set after a UI change.

| File                             | Source                                                               |
| -------------------------------- | -------------------------------------------------------------------- |
| `docs/images/pi-tui.png`         | 110×26 session, whole screen: header, editor, footer                 |
| `docs/images/pi-tracker.png`     | 96×22 session, rows 10–22: widget, editor, footer                    |
| `docs/images/pi-inquiry.png`     | 96×34 session, rows 20–34: question prompt, footer                   |
| `docs/images/pi-delegates.png`   | 128×90 session, rows 40–50 and columns 27–102: the inspector overlay |
| `docs/images/demo.gif`           | 45 frames of the question prompt being answered, 10 fps              |
| `docs/images/architecture.svg`   | Hand-authored diagram                                                |
| `docs/images/social-preview.png` | `scripts/media/social-preview.html`, rendered at 2× and resized      |

`@ftrdotdev/pi-qrspi` has no panel on purpose: it ships prompts and skills, not
a rendered surface, so a capture would show a planning transcript and not a
widget. Revisit that if it grows a UI.

## Capture a shot

Rex owns the terminal, so the capture keeps the real colors and glyphs. A shot
needs a block with no owner: `resize` only applies to an unowned block. When a
Rex app displays the session it owns the block, so the size follows the app's
pane and a resize is ignored.

```sh
# once: a disposable session and a tab with a shell
rex new pi-readme-media -c "$PWD" --json
rex window new -s "$SESSION" hero -c "$PWD" --json

# size the terminal before pi starts
rex block call -s "$SESSION" -b "$BLOCK" resize '{"columns":96,"rows":34}'
rex block call -s "$SESSION" -b "$BLOCK" size   # owner must be null

# run the working-tree extensions, without the startup banner noise
rex send -s "$SESSION" -b "$BLOCK" \
  'export PI_OFFLINE=1; pi -ne -e packages/tui -e packages/tracker -e packages/inquiry -ns -np -nc --model opencode-go/deepseek-v4.1-flash --models opencode-go/deepseek-v4.1-flash --no-session'
rex send-key -s "$SESSION" -b "$BLOCK" enter
```

`PI_OFFLINE=1` stops the version and package update checks. `-ne` disables
discovery so the explicit `-e` paths are the only extensions. `-ns -np -nc`
drops skills, prompt templates and context files from the startup banner. The
`--models` flag replaces the model scope, which otherwise prints a warning for
a pattern that matches nothing.

For the delegates shots, load the gated example instead, which registers
`vault-scout` beside the presets, and run it from a scratch directory with a
`vault.txt`:

```sh
pi -ne -e packages/tui -e packages/delegates/examples/gated.ts -ns -np -nc \
  --session-dir .work/delegates-sessions --model opencode-go/deepseek-v4.1-flash
```

Drive a turn, then snapshot the screen:

```sh
rex send -s "$SESSION" -b "$BLOCK" '<prompt>' && rex send-key -s "$SESSION" -b "$BLOCK" enter
rex capture -s "$SESSION" -b "$BLOCK" --format=html --trim > capture.html
```

The prompts behind the current images:

- `pi-tracker` and `pi-inquiry`: `Plan the tracker widget fix in 3 steps with the tracker, then ask me which changeset bump to use. Keep each tracker description under 55 characters. Do not edit files.` then `Ask me one question now: which bump to use, three options, patch recommended.`
- pi-tui: no prompt; capture the launch screen.
- delegates: `Call delegate_launch exactly once with this request: {"kind":"fanout","lane":"gate-demo","agents":[…]}` from `packages/delegates/examples/README.md`, then `ctrl+space` for the overlay and `enter` to expand the fanout row.
- demo: capture while a `question` prompt is open, then answer it.

Kill the session when the shots are done: `rex kill "$SESSION"`.

## Render a capture

`render.ts` parses the capture into a grid of styled cells and builds one SVG,
then screenshots that SVG with headless Chrome at 2×. `cellsvg.ts` does the
work: box-drawing glyphs (`─ │ ╭ ╮ ╰ ╯`, plus the junctions) become exact line
geometry, so vertical rails join across rows with no anti-aliased seam, and
every column sits on the font's measured advance (0.5501 em), so text cannot
drift from its frame. Text stays text: each run of same-styled cells is a
`<text>` element pinned to its cell span with `textLength`.

```sh
bun scripts/media/render.ts --in capture.html --out docs/images/pi-tui.png \
  --cols 110 --rows 1:26
```

- `--cols` is the screen width in columns; it sets the card width.
- `--rows A:B` slices 1-based screen rows.
- `--columns A:B` slices 1-based screen columns, for a surface that does not
  span the screen (the delegates overlay).
- `--line-height` (default 1.25), `--font-size` (default 14), `--scale`
  (default 2) and `--background` cover the rest.
- `--bare` drops the card styling and renders the raw screen.
- `bun scripts/media/debug-svg.ts capture.html out.svg 96 12:34` writes the SVG
  alone, for inspecting paths. It reads the same card defaults as `render.ts`.
- A `--cols` that is not a positive whole number and a row range that starts
  below 1 both stop with a message instead of writing a card.

## Build the demo GIF

`record-demo.sh` records the pane to HTML frames while it answers an open
question prompt, then `frames.ts` renders the frames and `ffmpeg` assembles
them:

```sh
bash scripts/media/record-demo.sh "$SESSION" "$BLOCK" .work/media/frames 60
bun scripts/media/frames.ts --in .work/media/frames --out .work/media/png \
  --cols 128 --rows 68:90 --scale 1
ffmpeg -y -framerate 10 -i .work/media/png/%03d.png \
  -vf "split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" \
  -loop 0 docs/images/demo.gif
```

Flatten each frame onto `#24273a` before the GIF step, because GIF has no alpha.
Record at the size the pane will keep: a session the Rex app displays can be
resized by the app mid-recording, which changes the frame width. The committed
GIF is a 45-frame slice of a 60-frame recording: the question opens, the
selection moves, and the answer closes it.

## Social preview

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless \
  --force-device-scale-factor=2 --window-size=1280,640 \
  --screenshot=.work/social.png file://"$PWD"/scripts/media/social-preview.html
magick .work/social.png -resize 1280x640! -strip docs/images/social-preview.png
```

GitHub reads the social preview from repository settings, not from the tree.
Upload `docs/images/social-preview.png` under Settings → Social preview.
