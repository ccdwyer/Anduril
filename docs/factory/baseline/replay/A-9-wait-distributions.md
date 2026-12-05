# A-9 · Wait distributions

Engineering plan ticket A-9. Code: [`waits.ts`](../../../../scripts/factory/baseline/replay/waits.ts) and [`live.ts`](../../../../scripts/factory/baseline/replay/live.ts). Regenerate with `node scripts/factory/baseline/replay/report.ts`.

## Result

**Every wait class is below 30 observations, so every class runs on its cold-start limit.** No p50 or p95 can be published yet. Live and synthetic observations are summarized separately and never pooled. Every limit below is **(new)** and is for A-11 to freeze or replace.

| Provenance | Wait class                   | n   | p50        | p95        | min (s) | max (s) | Cold-start limit                                   |
| ---------- | ---------------------------- | --- | ---------- | ---------- | ------- | ------- | -------------------------------------------------- |
| live       | `silence_before_file_change` | 2   | cold start | cold start | 53.2    | 120.2   | Warn at 90 s as unclassified silence. No deadline. |
| synthetic  | `build_link`                 | 1   | cold start | cold start | 150.0   | 150.0   | Warn at 180 s, deadline 600 s                      |
| synthetic  | `test_run`                   | 0   | cold start | cold start | —       | —       | Warn at 45 s, deadline 60 s                        |
| synthetic  | `lint`                       | 0   | cold start | cold start | —       | —       | Warn at 60 s, deadline 120 s                       |

Synthetic rows are fixture configuration, not measurements. `test_run` never closes in its fixture, and `lint` closes before it opens, so neither yields a duration.

Method: a synthetic duration is coordinator receive time of the close minus that of the open. A live duration runs from the last event before a file change to the file change's first running update, skipping the node update that announces it. Percentiles are nearest-rank and are reported only at n ≥ 30.

**Clock caveat.** The live durations are differences of the server's wall-clock `occurred_at` timestamps, not the monotonic clock plan section 3.8 requires. They are exploratory values. Monotonic timing of live waits is missing evidence.

## What this means for thresholds

- The live class uses the **(new)** 90 s warning for silence with no classified wait, in [`player.ts`](../../../../scripts/factory/baseline/replay/player.ts). The second live silence, 120.2 s, already exceeds it, so once a runner check-in exists, a healthy long edit with that value shows "Longer than usual" before it finishes. That is the intended wording for elapsed time, not a stall, but A-11 should know a healthy edit crosses it.
- No class here should get a deadline from these numbers. A deadline that flags "Appears stuck" also needs a probe or a repeated failure signature, and these traces have neither.
- Reaching 30 observations per class needs, per adapter: about 30 long-edit turns for the live class, and real builds, tests and link steps from the pilot repos. The wait classes the B1 panel names (build link, test run, simulator install) have **no live observation at all**, because A-8 ran no build.

## Missing

- Live observations for build, test, install and GUI waits.
- Any Codex observation.
- Monotonic timing for live waits.
- The private-branch traces the plan names as the source for these distributions.
