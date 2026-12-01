# A failed run keeps its reason and drops the provider text

Status: open. Small, no schema change, fits any release. Needs a delegates
feature branch.

## Summary

A child that dies records why in the durable store, as `RunFailure.reason` plus
a `detail` that carries the provider text. The reason reaches the caller. The
detail reaches nobody:

- `delegate_status` prints the reason and stops there. `diagnosticOf`
  (`src/domain/view.ts:184-192`) returns `state.outcome.error.message`, or
  `state.outcome.reason` for an orphaned run, or `result.diagnostic`. No branch
  reads the failure detail.
- `renderStatusText` (`src/extension/tools.ts:245-272`) and
  `runStatusLine` (`src/presentation/wording.ts:91-99`) format that string
  as `failed (model_error)`, so every `model_error` looks alike.
- The session log has no code for a run failure. `src/runtime/log.ts` writers
  cover MCP, the inspector, requests, revocation, the wait and the version
  check. A run that ends `model_error`, `turn_limit` or `faulted` writes
  nothing.
- The Pi session file holds no copy either, because the failure is a durable
  document, not a conversation entry.

So the only reader of the detail is the SQLite store, which the package README
tells every agent not to open.

## Evidence

One burndown session in a large worktree, twelve delegated children:

- One child ended `failed (model_error)`. `delegate_status` said no more, the
  parent's `delegate_launch` answer said no more, and `delegates.log` held three
  entries for the session, all `wait.timeout`. The cause was a provider
  throttle, `429: {"type":"rate_limit_error","message":"Rate limit exceeded.
  Please try again later."}`, and it was readable only through
  `sqlite3 -readonly` against `submissions.record.detail`.
- Ten children ended `turn_limit`. The detail field is where the budget lives
  (`"40 turns"`, later `"120 turns"`), which is the one number a parent needs to
  size a relaunch, and no surface printed it. The turn-budget note asks for the
  resolved `maxTurns` on the same line, from the other direction.

The two failures need opposite responses. A `429` means relaunch now, and do
not fan out four children at once. A `turn_limit` at 120 means relaunch with a
narrower task, and read the tree first. A `no_model` means fix the config. One
word cannot carry that choice, so the parent guessed in all three cases.

## Proposal

1. **Carry the detail on the view.** Add `detail: string | null` to `RunView`
   and `ChildView`, filled from the failure record. `delegate_status` prints it
   after the reason on the same line:
   `^ child 2 r#1:child:2 builder failed (model_error): 429: rate limit exceeded`.
   Truncate to the log's existing 200 characters, and elide the middle rather
   than the end, because provider text puts the status first.
2. **Log the failure once.** One `run.failed` line per run, `level: "error"`,
   with `runId`, the reason and the same truncated detail. The roadmap's
   "A wider failure log" bullet already promises a stable `code` and a
   200-character `detail`; this fills that promise for the case that matters
   most. One line per run, not per retry, so a retry storm cannot fill the log.
3. **Name the retryable reasons in the skill.** A `Failures` section in
   `skills/pi-delegates/SKILL.md` that says which reasons want a relaunch
   (`model_error` with a 429, `interrupted`), which want a narrower scope
   (`turn_limit`), and which want a fix first (`no_model`). This is the same
   table that `docs/issues/turn-budget.md` needs for `turn_limit`, so write it
   once, in the skill, and let both notes point at it.

Items 1 and 2 are independent and each is a few lines. Item 3 depends on 1,
because the skill can only teach what the tool answer shows.

## Open questions

1. Does a fanout's tool answer carry every child's detail? Four children with a
   200-character detail each is 800 characters of context the parent did not
   ask for. A cheaper shape: the reason on every child line, the detail only
   for the children that failed, and `delegate_status` expanded for the rest.
2. Is the retry the package's job at all? `TODO.md` lists "Handle 429 with up
   to 5 retries before failing" and "delegate continuation on failure". A retry
   that the host performs needs the detail only to decide; a retry the package
   performs needs the detail to classify. Writing the detail on the run is
   useful either way, so this note does not wait on that decision.
3. Should `detail` be redacted at the sink instead of the source? Provider
   errors can quote the request. Version 1 logs no request text for this
   reason, and a provider body is the one exception that arrives after the
   fact.

## Acceptance

- A stub host that answers `429` leaves a run whose `delegate_status` line
  carries the body after the reason, and whose session log holds one
  `run.failed` line with the same text.
- A `turn_limit` run shows its budget (`120 turns`) on the child line.
- The parent's `delegate_launch` answer for a fanout names the reason for a
  failed child without repeating the detail the status already shows.
- No branch of `diagnosticOf` changes its current output for a run that did not
  fail.
