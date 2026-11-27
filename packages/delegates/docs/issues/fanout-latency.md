# Fanout runs take seconds to tens of seconds to settle

Status: open, pre-existing on `main`. Found while migrating the Effect
diagnostics to `oxlint` (commit `fae9a7f`). Needs a delegates feature branch.

## Summary

Two concurrent fanouts of six children each, where every child finishes in
15 ms, take between 1 s and 30 s of wall clock to return. The time goes to
admission rounds of `pollMs: 1000`, not to model work. A slow run looks like a
hang, and any test around it needs a 40 s wall.

## Impact

- `packages/delegates/src/domain/orchestration/fanout.test.ts`, case "the
  session ceiling throttles two concurrent fanouts": a 20 s wall failed on a
  slow run with a bare Vitest timeout. The wall is now 40 s, above the code's
  own `waitMs` budget, so a stall fails on the launch result instead.
- Two of eight measured runs returned at exactly 30012 ms, the `waitMs`
  deadline. A launch that reaches the deadline reports a running run, so a
  person sees the fanout still working.
- `bun run test` inherits the variance: this case is the slowest in the package
  and dominates the delegates suite time.

## Reproduction

```sh
npx vitest run --project delegates \
  src/domain/orchestration/fanout.test.ts
```

Watch the duration Vitest prints for "the session ceiling throttles two
concurrent fanouts". It varies 1.1 s to 30 s across runs.

## Durations

Same machine, same case, `stubHostSource({ delayMs: 15 })`, twelve children
total.

| Build                     | Durations (ms)                                       |
| ------------------------- | ---------------------------------------------------- |
| `main` at `305cdb7`       | 15109, 3084, 18118, 1123                             |
| working tree of `fae9a7f` | 27137, 3067, 17106, 30012, 17110, 3071, 30012, 12108 |

The variance is not a regression: the four `main` runs show the same spread,
and no fanout, admission or wait code changed its logic.

## The children are not stuck

A probe wrapped the stub model source and recorded every generation, its start
time, and every `setTimeout` of 200 ms or more. Eight runs of the case:

| Total (ms) | Generation wave starts (ms) | Generations |
| ---------- | --------------------------- | ----------- |
| 2112       | 1049, 2081                  | 12          |
| 2057       | 1031, 2035                  | 12          |
| 3062       | 1020, 2025, 3033            | 12          |
| 5141       | 1021, 4090, 5113            | 12          |
| 7113       | 5085, 6089, 7087            | 12          |
| 13080      | 1013, 8032, 12059, 13060    | 12          |
| 4072       | 2027, 3026, 4046            | 12          |
| 5080       | 2029, 4047, 5053            | 12          |

Every run makes exactly twelve generations, one per child, and every wave is a
multiple of ~1000 ms. No child retries its generation, and no generation takes
more than its 15 ms delay.

The model is a stub, so no AI request exists to get stuck on: `stubHostSource`
returns plain functions, `stubModel.baseUrl` is `https://stub.invalid`, and
`stream`/`streamSimple` read no network. The case also sends no tool calls, so
a child cannot wait on a tool.

## Where the time goes

The `setTimeout` trace of one 2 s run:

```
[8, 30000] [11, 30000]              the two launches' waitMs deadlines
[22, 999]                           first admission sleep
[1041, 999] [1047, 1000] [1069, 979] [1072, 977] [1074, 976]
                                    one sleep per child that could not be admitted
[2080, 1000] [2104, 977] [2108, 974]
```

A slow run arms the same ~1000 ms timers at 1 s spacing for its whole length,
for example 1034, 2037, 3040, 4042, 5048 before its first generation at 5085.

So the wall is (admission rounds) × `pollMs`, and:

- A child whose admission gate refuses sleeps `pollMs` and re-checks only on
  the next poll (`run-records.ts:228-236`, `fanout.ts:209-213`).
- The production host hardcodes `pollMs: 1000` (`runtime/session.ts:225`, and
  `:377` for the read-only runtime). A test cannot lower it.
- Nothing wakes a refused child when a slot frees; a child that settles frees a
  slot that the next poll discovers.

One 600 000 ms timer also appears per run. That is pi-durable's
`DEFAULT_CONTEXT_RETENTION_MS` (`dist/harness/agent.js:35`), not this package's
`launchWaitMs: 600_000`. It does not affect the timing.

## Open questions

1. **Why does the first round sleep at all?** Twelve children meet a ceiling of
   8, so the first round should admit 8. The probe sees waves of 4 and an
   admission sleep armed 22 ms after the launch.
2. **Why does one round take 7 s?** One run waited from 1013 ms to 8032 ms with
   no generation between, though the harness arms its timer at `until - now`
   (`pi-durable/dist/harness/scheduler.js:#armTimer`). A missed or late wake-up
   would explain the 12 s, 17 s and 27 s runs.
3. **Should admission be signal-driven?** A settling child could wake its
   parent, and the poll could stay as a backstop. That change removes the
   `pollMs` multiplier from every wave.

## Acceptance

- The case finishes in under 2 s on every run, or it uses an injected clock so
  the duration no longer depends on the machine.
- Ten consecutive runs of the case stay under that bound.
- A launch of two concurrent fanouts returns `answered` and never at the
  `waitMs` deadline.

## Fixes to make alongside

- Make `pollMs` injectable, so a test sets it to 10 ms.
- Assert both launch results in the case. It currently checks only
  `source.maxConcurrent <= 8`, so a deadline return passes silently.
