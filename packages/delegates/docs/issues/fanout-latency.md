# Fanout runs take seconds to tens of seconds to settle

Status: open, pre-existing on `main`. Found while migrating the Effect
diagnostics to `oxlint` (commit `fae9a7f`). Needs a delegates feature branch.

## Summary

Two concurrent fanouts of six children each, where every child finishes in
15 ms, take between 1 s and 30 s of wall clock to return. The same case
sometimes consumes its whole `waitMs` budget of 30 s. A slow run looks like a
hang, and any test around it needs a 40 s wall.

## Impact

- `packages/delegates/src/domain/orchestration/fanout.test.ts`, case "the
  session ceiling throttles two concurrent fanouts": 20 s wall fails on a slow
  run with a bare Vitest timeout. The wall is now 40 s, above the code's own
  `waitMs` budget, so a stall fails on the launch result instead.
- Two of eight measured runs returned at exactly 30012 ms, which is the
  `waitMs: 30_000` deadline. A launch that reaches the deadline reports a
  running run, not a finished one, so a person sees the fanout still working.
- `bun run test` inherits the variance: the case is the slowest in the package
  and dominates the delegates suite time.

## Reproduction

```sh
npx vitest run --project delegates \
  src/domain/orchestration/fanout.test.ts
```

Watch the duration Vitest prints for "the session ceiling throttles two
concurrent fanouts". It is stable per run and varies 1.1 s to 30 s across runs.

## Measurements

Same machine, same case, `stubHostSource({ delayMs: 15 })`, twelve children
total.

| Build                     | Durations (ms)                                       |
| ------------------------- | ---------------------------------------------------- |
| `main` at `305cdb7`       | 15109, 3084, 18118, 1123                             |
| working tree of `fae9a7f` | 27137, 3067, 17106, 30012, 17110, 3071, 30012, 12108 |

The variance is not a regression: the four `main` runs show the same spread.
The lint migration did not change the timing, and no fanout, admission or wait
code changed its logic.

## What the code does today

- A child that cannot be admitted commits `status: "sleeping"` with
  `until: now + pollMs` (`fanout.ts:209-213`, `run-records.ts:228-236`). The
  production host sets `pollMs: 1000` (`runtime/session.ts:225`, `:377`).
- `launch` waits for the run up to `waitMs` through `run-wait.ts`. Its deadline
  racer fires at `waitMs`; its gate racer polls every `GATE_POLL_MS` (50 ms).
- The fanout itself polls in the `admit` phase and returns to `settle` only
  once every child task exists (`fanout.ts:196-213`).

## Suspects, in order

1. **Wake-up for a sleeping task.** Nothing in the fanout code wakes a task at
   `until`. If the harness wakes sleeping tasks on its own resume tick rather
   than at `until`, each admission round costs a real second or more instead of
   the intended `pollMs`.
2. **Lost wake-up in `settle`.** `runtime.outcomes` is awaited once all children
   exist. If a child finishes between the "all admitted" check and that call,
   the fanout may wait for the next poll instead of seeing the finished child.
   The 12 s, 17 s and 27 s runs are multiples of the 1 s poll, which fits
   repeated missed polls better than one long step.
3. **Real timers in tests.** The case injects no clock, so every poll and every
   deadline is real time. A fake clock would make the case deterministic, and
   would also show whether the production path is slow or only the test.

## Acceptance

- The case finishes in under 2 s on every run, or it uses an injected clock so
  the duration no longer depends on the machine.
- Ten consecutive runs of the case stay under that bound.
- A launch of two concurrent fanouts returns `answered` and never at the
  `waitMs` deadline.

## Also worth fixing here

The case has no assertion on the launch results. It only checks
`source.maxConcurrent <= 8`. Assert that both launches returned `answered`, so a
deadline return fails the case instead of passing silently.
