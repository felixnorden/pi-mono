---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
---

Write the README screenshots as Markdown images instead of raw HTML `<img>`
tags. The published pages keep the same absolute `raw.githubusercontent.com`
URLs, but npm's README renderer handles Markdown images, and the HTML form left
the screenshots off the package page.
