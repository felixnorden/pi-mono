---
"@ftrdotdev/pi-inquiry": minor
---

Report blocked program status while the `question` tool waits for an answer.

The tool now passes `blocked: { kind: "question", message }` to
`ctx.ui.custom()`. Terminals and dashboards that support the Program Status
Protocol (OSC 7501) show pi as blocked instead of working. The message is
fixed text: `Answer the question` for one question and `Answer N questions`
for several. It never contains the question prompt or other model output.

Requires pi 1.5.0 or newer, the first release with the `blocked` option.
