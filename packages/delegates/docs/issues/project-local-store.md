# The delegate store lives in the Pi sessions directory, not in the project it describes

Status: open. Wanted for any session where a person inspects a project and its
delegated work side by side. Needs a delegates feature branch.

## Summary

A store sits beside the Pi session file:

```ts
// src/runtime/session.ts:142
export const storePathFor = (identity: SessionIdentity): string =>
  join(identity.sessionDir, `delegates-${identity.sessionId}.sqlite`);
```

`sessionDir` is `~/.config/pi/agent/sessions/<project-slug>/` on this machine,
so the run records, child conversations, gates and documents for a checkout land
under a hashed slug in the agent directory. `SessionIdentity` already carries
`cwd` (`src/runtime/session.ts:49-54`), so the project path is available at the
moment the store is opened.

The sibling package leaves its data inside the project: `.pi/subagents/` holds
`artifacts/` and `missions/`. MCP config already reads project `.pi/mcp.json`
when the project is trusted. The store is the odd one out.

## Impact

- A person cannot find the state of a run from the checkout it changed.
  `delegate_status` answers while Pi is open; a settled run's evidence sits in
  an agent-directory slug that no one types by hand.
- The repository root `.gitignore` still carries
  `delegates-*.sqlite` — "delegate stores left by local runs in the repo root"
  — which records that stores have landed in repos before, unmanaged.
- Cleaning a project does not clean its delegate state, and vice versa. Nothing
  ties a store's lifetime to the branch that produced it, so a worktree per
  feature leaves stores behind in the agent directory with no owner.
- "Store retention and cleanup" in the roadmap is harder to design while stores
  are scattered by session id only, in a directory the project cannot reach.

## Proposal

- **Path.** `<cwd>/.pi/delegates/`, one file per session:
  `<cwd>/.pi/delegates/<sessionId>.sqlite`. A project can run several Pi
  sessions at once, so a single `store.sqlite` would collide.
- **Trust.** Reuse the `.pi/mcp.json` gate: a project-local store is only opened
  when the project is trusted, otherwise fall back to the agent directory. A
  store holds prompts and tool output, so an untrusted checkout must not be able
  to read another session's.
- **Existing stores.** On open, if the new path is absent and
  `storePathFor(identity)` exists, open the old one and log one diagnostic
  naming both paths. Moving a live session's file under a running process is
  worse than leaving it behind.
- **Ignore file.** Consumer repos must ignore `.pi/delegates/`. Document it in
  the README next to `.pi/delegates.json` and add the same line to this repo's
  `.gitignore`, replacing the root-level `delegates-*.sqlite` entry.
- **Neighbours.** The failure log (`delegates.log`) and the bounded MCP results
  that "are saved under the session directory" should follow the store, so one
  folder answers "what did this project's delegates do".

## Open questions

1. Does the store belong to the project or to the session? Per-session files in
   a per-project directory answer both, but a worktree per feature still leaves
   one file per session.
2. What happens when the same project is opened by two Pi processes? The
   existing rule holds — one writer, read-only open otherwise — but two
   different sessions now share a directory, so the rule needs to be stated per
   file, not per directory.
3. Should `.pi/delegates/` be created on demand only, so a read-only checkout
   stays untouched?

## Acceptance

- A launch in a trusted project writes
  `<cwd>/.pi/delegates/<sessionId>.sqlite`, and `delegate_status` reads the
  store the session actually opened.
- A session whose store is only at the old path still opens it, with one
  diagnostic naming the old and new location.
- An untrusted project falls back to the agent directory and says so.
- The README, `OPERATIONS.md` and the skill's `Limits` section name the new
  path. The skill keeps the rule that only the owning Pi process writes.
