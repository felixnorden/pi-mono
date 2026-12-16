---
"@ftrdotdev/pi-tui": minor
---

Open an inline editor on `Enter` or `Space` for numeric rows in the `/tui`
settings dialog. Typed values validate and clamp to each row's bounds, `Esc`
cancels, and `+`/`-` keep stepping. Move the keybinding hint below the list and
size the list to the terminal height, including wrapped tab-bar and hint lines,
so short terminals drop list rows instead of clipping the hint.
