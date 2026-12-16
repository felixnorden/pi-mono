---
"@ftrdotdev/pi-delegates": patch
---

Pass skill metadata to delegated children through the bootstrap frame instead of
importing `@earendil-works/pi-coding-agent` from a child process. Pi suppresses
peer installation and supplies that package only inside its extension loader, so
a spawned child could not resolve `domain/skills.ts` and exited before handshake.
The host scans skills with Pi's `loadSkills` and gives the supervisor the
metadata; the child receives only its run's declared skills. The consumer must
supply that metadata (`SupervisorConfig.skills`/`SessionConfig.skills`), and the
README and operations guide say so. A child that exits before boot, or a spawn
that fails, now fails the claimed row immediately instead of leaving it queued;
a pre-boot exit also runs the normal terminal reactions so a group member fails
and a waiting workflow parent settles.
