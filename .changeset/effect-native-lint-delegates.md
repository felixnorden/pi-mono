---
"@ftrdotdev/pi-delegates": patch
"@ftrdotdev/pi-qrspi": patch
---

Enable the `effectNative` lint preset and hold every remaining warning at zero.
No runtime change: the diff is the Oxlint config, one file-header disable per
module that imports no Effect module, and a guard test that fails when such a
header outlives its reason.
