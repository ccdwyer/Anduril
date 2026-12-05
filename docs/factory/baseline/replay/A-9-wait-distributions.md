# A-9 · Wait distributions

Engineering plan ticket A-9. Code: [`waits.ts`](../../../../scripts/factory/baseline/replay/waits.ts), [`live.ts`](../../../../scripts/factory/baseline/replay/live.ts) and [`report.ts`](../../../../scripts/factory/baseline/replay/report.ts). Regenerate with `node scripts/factory/baseline/replay/report.ts`.

## Result

**Every wait class is below 30 observations, so every class runs on its cold-start limit.** No p50 or p95 can be published yet. Live and synthetic observations are summarized separately and never pooled.

| Provenance | Wait class                   | n   | p50        | p95        | min (s) | max (s) | Limit in use                                                 | Source                     |
| ---------- | ---------------------------- | --- | ---------- | ---------- | ------- | ------- | ------------------------------------------------------------ | -------------------------- |
| live       | `build_link`                 | 2   | cold start | cold start | 37.5    | 180.4   | Warn 180 s, deadline 600 s (register § 3.3, proposed)        | Worker captures, monotonic |
| live       | `test_run`                   | 10  | cold start | cold start | 0.2     | 0.7     | Warn 45 s, deadline 60 s (register § 3.3, proposed)          | Worker captures, monotonic |
| live       | `lint`                       | 5   | cold start | cold start | 0.1     | 0.4     | Warn 60 s, deadline 120 s (register § 3.3, proposed)         | Worker captures, monotonic |
| live       | `dependency_install`         | 8   | cold start | cold start | 22.2    | 165.8   | Warn 240 s, deadline 900 s (capture configuration only)      | Worker captures, monotonic |
| live       | `build_bundle`               | 9   | cold start | cold start | 0.3     | 1.2     | Warn 240 s, deadline 900 s (capture configuration only)      | Worker captures, monotonic |
| live       | `native_prebuild`            | 2   | cold start | cold start | 8.5     | 9.0     | Warn 240 s, deadline 900 s (capture configuration only)      | Worker captures, monotonic |
| live       | `silence_before_file_change` | 2   | cold start | cold start | 53.2    | 120.2   | Warn at 90 s as unclassified silence (**new**). No deadline. | A-8 Claude, wall clock     |
| synthetic  | `build_link`                 | 1   | cold start | cold start | 150.0   | 150.0   | Warn 180 s, deadline 600 s                                   | A-6 fixture configuration  |
| synthetic  | `test_run`                   | 0   | cold start | cold start | —       | —       | Warn 45 s, deadline 60 s                                     | A-6 fixture configuration  |
| synthetic  | `lint`                       | 0   | cold start | cold start | —       | —       | Warn 60 s, deadline 120 s                                    | A-6 fixture configuration  |

Not in the table, because the computed class covers file-change items only:

- **The Codex A-8 silence, 5,718.8 s,** before a shell command that wrote the file. It is n = 1, wall clock. See [A-8](A-8-live-silence.md#codex).
- **Simulator boot and app install,** reused from A-10 and not measured here. App install took 0.4 to 1.0 s, and erase, boot and install together took 111.5 to 449.9 s. The manifests do not state their clock. See [A gate evidence](A-gate-evidence.md#reused-integrated-evidence).

What the live rows contain:

- `build_link` is the Expo template's Release simulator build: 37.5 s with prebuilt React Native and 180.4 s built from source.
- `test_run` holds 5 passing runs and 5 failing runs of fabricated tests. The hung run is a hang the runner stopped, not a sample, so it is left out.
- `dependency_install` holds 6 cold npm installs and 2 cold CocoaPods installs, each in a fresh empty home.
- The template's test, lint and web build waits are under 1.3 s. They show the classes wired end to end. They are not the pilot-project samples register § 3.3 requires before the deadlines are signed.

**Method.** A duration is coordinator receive time of the close minus that of the open. For worker captures that clock is monotonic (`performance.now()`). For A-8, a live duration runs from the last event before a file change to the file change's first running update, skipping the node update that announces it. Those A-8 values are differences of the server's wall-clock `occurred_at` and stay exploratory. Percentiles are nearest-rank and are reported only at n ≥ 30.

## What this means for thresholds

- The from-source build, 180.4 s, crosses the proposed 180 s `build_link` warning by 0.4 s. "Longer than usual" is a warning, not a stall, but the warning sits at about the healthy length of a from-source build.
- The unclassified-silence warning: the 120.2 s Claude silence crosses the (new) 90 s warning, and the Codex silence crosses any value. The register's proposed 240 s would still warn on Codex.
- A deadline needs a probe or a repeated failure signature to show "Appears stuck". The worker captures add probes. One healthy build had 3 no-progress probes out of 18, so a single latest probe is a weak basis: see [finding 1](A-gate-evidence.md#findings-for-a-11-and-b1).
- 30 observations per class needs pilot-project waits, not template waits, and about 30 long-edit turns per adapter.

## Missing

- 30 observations in any class.
- Pilot-project build, test and lint samples (register § 3.3).
- A monotonic simulator boot and install sample.
- Monotonic timing for the A-8 silences, and more than one Codex silence.
- The private-branch traces the plan names as the source for these distributions.
