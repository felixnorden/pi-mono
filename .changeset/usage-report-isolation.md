---
"@ftrdotdev/pi-delegates": patch
---

Keep the usage start scan running after one run's ledger read or marker commit
fails, and log the failing run id. A bad document no longer hides every later
terminal run from the same scan.
