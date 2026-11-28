---
"@ftrdotdev/pi-tui": patch
"@ftrdotdev/pi-tracker": patch
"@ftrdotdev/pi-inquiry": patch
"@ftrdotdev/pi-qrspi": patch
---

Ship `CHANGELOG.md` in the package tarballs.

- Pi reads a package changelog after an update and lists the new entries under
  "Extension Updates" on the next fresh launch. It reads the file from the
  installed package.
- The `files` whitelist in each `package.json` left the changelog out, so the
  published tarballs carried no release notes.
- The README release section now records the requirement.
