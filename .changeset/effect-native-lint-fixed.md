---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
---

Enable the `effectNative` lint preset and hold every remaining warning at zero.
No runtime change: the diff is the Oxlint config and one file-header disable per
module that imports no Effect module.
