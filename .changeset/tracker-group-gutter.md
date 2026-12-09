---
"@ftrdotdev/pi-tracker": minor
---

Draw a group gutter in the widget and the `/tracker` items pane. A group's
first member carries `╭1`, its last `╰1`, and the members between `│1`; a row
outside every group keeps blank columns. The corners mark the true ends, so a
scrolled or truncated window still shows the bar, and a group split by unrelated
rows keeps one ordinal on every member. A done member keeps its bar, so a
half-finished group stays visible.

The number is the component ordinal: the same number the `list` action prints as
`‹1›` and a strict refusal names. A component with no group still takes a
number, so a gutter can skip from 1 to 3. The `list` action keeps its compact
tag, so no tool output changes, and a list with no group edge renders exactly as
before.
