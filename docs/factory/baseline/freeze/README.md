# A-11 · Frozen targets and definitions (candidate for signature)

**Status: candidate.** This file records the decisions Fable has already issued, with their dates, but never
the signature that binds this file, so its content and its git blob stay fixed while it is signed. That
signature, and any condition on it, is recorded only in the receipt in [SIGNOFF.md](SIGNOFF.md), against this
file's exact blob. Until that receipt records it, nothing here is frozen. **The A gate is not opened by this file. No scored qualification run or scored test was run for it.**
A-1 to A-10 are exploratory and unscored; they inform the values below and are not results.

**Version.** This revision reads the evidence in `factory/integration` at `a16938eb22`, which adds the A
evidence commit `bd7ea7493f` to the base of the previous revision (`fcc9555558`, register closeout
`d3427cbb48`). Sol's approvals of earlier revisions do not carry over; this revision has its own review.

**Signer.** Chris appointed one delegate for every human signoff: Claude Fable 5.2 (Medium), "Fable handles
all human sign off" (relayed in T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, 2026-12-05 22:04 UTC). Fable
signs in its own name for each role the plan and the earlier revisions gave to people: the A-6 second-person
sanitization review, the technical lead, the reviewer, D7 and the D9 acknowledgement. Fable also made the D1 to
D9 engineering rulings, so there is no second, independent signer; that is Chris's choice of delegation, recorded
here, not a decision of this register. The freeze owner (author of this file) signs nothing.

| Input                 | Where                                                                                                                     | Standing                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engineering plan      | `software-factory-engineering-plan.md`, revision 2, next to the repository (sha256 `3593441330daa3ed…2b42e`)              | Agreed plan. Section numbers below refer to it.                                                                                                                                                                                                                                                                                       |
| A-1 to A-5 runtime    | [../runtime/](../runtime/README.md), integrated in `a1dafda066`                                                           | Integrated evidence, stock upstream pin `54702074a9`.                                                                                                                                                                                                                                                                                 |
| A-2 queue follow-up   | [../runtime/A-2-steering.md](../runtime/A-2-steering.md), integrated in `b96137d768`                                      | Integrated evidence. 12 queue trials at idle and at end of turn, both adapters, with user hooks and personal MCP servers excluded.                                                                                                                                                                                                    |
| A-6 to A-9 replay     | [../replay/](../replay/README.md) and `scripts/factory/baseline/replay/`, integrated in `594c745aa2`                      | Integrated. Fabricated fixtures and the Claude A-8 capture.                                                                                                                                                                                                                                                                           |
| A evidence            | [../replay/A-gate-evidence.md](../replay/A-gate-evidence.md), integrated in `bd7ea7493f`                                  | Integrated. Live worker captures of the four fixture classes and the verify-build loop on public templates, one Codex A-8 silence, live monotonic wait samples, and the twelve-file [sanitization manifest](../replay/sanitization-review.md).                                                                                        |
| A-10 transfer         | [../transfer/](../transfer/README.md), integrated in `1198bbe29f`                                                         | Integrated evidence.                                                                                                                                                                                                                                                                                                                  |
| Contact ruling (S3)   | T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, "Runner Contact Loss Semantics", Claude Fable 5.2, 2026-12-05 19:22 UTC | **Decided** under Chris's delegation of this class of engineering judgment, implemented in the replay player and verified. Not a gate signature.                                                                                                                                                                                      |
| Fable's A-11 ruling   | Same thread, 2026-12-05 19:42 UTC, on this register at `fcc9555558`                                                       | **Decided** under the same delegation: D2 to D6 and D8 approved with conditions, the fixture deviation accepted, and the split between A signoff and later scoring. Written into the sections below. Not a gate signature.                                                                                                            |
| Signoff delegation    | Same thread, 2026-12-05 22:04 UTC                                                                                         | Chris's instruction as relayed there.                                                                                                                                                                                                                                                                                                 |
| Fable's A exit ruling | Same thread, 2026-12-05 22:07 UTC, on the evidence at `a16938eb22`                                                        | **Decided and signed** by Fable: A-6 sanitization clean (12 of 12), D7 accepted, D9 accepted and narrowed, the three-probe rule amending D5 and D6, the A exit judgments, and the split between implementing and scoring. Written into the sections below. It withholds the register signature until it has checked this file's blob. |

Status words used below:

- **Ratified:** a number the roadmap and plan both carry. A-11 freezes it unchanged.
- **New (plan):** a plan **(new)** item. A-11 freezes or replaces it.
- **Proposed (A-11):** a value or rule this document adds, because the plan asks A-11 to choose it.
- **(provisional)** marks a value from fabricated fixtures, fewer than 30 observations, wall-clock timing, or
  public-template workloads standing in for the pilot project. It is integrated evidence, but not yet good
  enough to be scored against.
- **B1 start** means implementing the B1 tickets. **B1 scoring** means any scored qualification run or scored
  test. [§ 11](#11-outstanding-evidence) lists what each needs.

## 1. Target register: ratified numbers

| #   | Item                                                                           | Value                                                                                                                                                              | Source         | Status                                                      |
| --- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ----------------------------------------------------------- |
| R1  | Runner check-in interval                                                       | every 10 s                                                                                                                                                         | 3.3            | Ratified                                                    |
| R2  | Contact lost                                                                   | no current check-in for 30 s (definition in [§ 3.1](#31-contact))                                                                                                  | 3.3, S3 ruling | Ratified                                                    |
| R3  | Display latency                                                                | new meaningful event visible to the PM, p95 ≤ 5 s                                                                                                                  | 3.3, B1        | Ratified                                                    |
| R4  | Controlled detectable hangs flagged                                            | 20 of 20 per harness, each within 120 s of its breached deadline                                                                                                   | B1             | Ratified                                                    |
| R5  | False stalls on healthy quiet waits                                            | 0 of 20 per harness                                                                                                                                                | B1             | Ratified                                                    |
| R6  | Mid-step corrections                                                           | 10 of 10 per harness, each incorporated inside the step                                                                                                            | B1             | Ratified                                                    |
| R7  | Lost instructions, duplicate applications, newly authorized stale publications | 0                                                                                                                                                                  | B1             | Ratified                                                    |
| R8  | Durable receipt                                                                | p95 ≤ 2 s                                                                                                                                                          | B1             | Ratified                                                    |
| R9  | Route                                                                          | p95 ≤ 5 s                                                                                                                                                          | B1             | Ratified                                                    |
| R10 | Delivered or visibly blocked, outside non-interruptible tools                  | p95 ≤ 30 s                                                                                                                                                         | B1             | Ratified                                                    |
| R11 | Time to incorporation                                                          | reported per harness and tool, no target                                                                                                                           | B1             | Ratified                                                    |
| R12 | Race matrix                                                                    | 10 corrections per harness, 2 per class, 5 classes                                                                                                                 | B1             | Ratified                                                    |
| R13 | B2 seeded suite                                                                | broken cases marked passed 0 of 20; false failures on controls ≤ 3 of 20; 40 decisive verdicts, none blocked or excepted, whole-suite rerun keeps the first result | B2, 14 (F1)    | Ratified                                                    |
| R14 | C1 recovery                                                                    | every interruption reaches a visible recovery or reconciliation state within 5 min; duplicate PRs or builds 0; cross-project access 0                              | C1             | Ratified                                                    |
| R15 | Live viewing                                                                   | p95 < 3 s from visible action to displayed frame, per path                                                                                                         | LV             | Ratified as a proposed trial target                         |
| R17 | B1-5 PM walkthrough                                                            | given the quiet-build and dead-runner scenarios, a PM names the last action, the state and whether to intervene within 15 s                                        | B1-5           | Ratified                                                    |
| R18 | Ambient snapshot sampler                                                       | changed-frame sampler every 30 s, target window only                                                                                                               | 3.7, B2-1      | Ratified                                                    |
| R19 | C1 interruption drill                                                          | 20 interruptions, split before and after an external effect                                                                                                        | C1-9           | Ratified                                                    |
| R20 | C2 connector replay                                                            | each connector's delivery replayed twice, plus a restart between ingest and cursor commit: exactly one work item per incident occurrence                           | C2             | Ratified                                                    |
| R21 | D reference set                                                                | three reference graphs from the pilot validate and round-trip; an admin authors and executes two workflows without code                                            | D-1, D-3, D-11 | Ratified                                                    |
| R22 | E provider families                                                            | five provider families qualified, each with a tested entry per role                                                                                                | E-2            | Ratified                                                    |
| R23 | F recurring failures                                                           | two real recurring failure classes from the pilot, grouped and each traced to its runs                                                                             | F-4, F gate    | Ratified                                                    |
| R16 | B1 scope                                                                       | one Mac, one project, one request, one live turn; Claude Code and Codex in separate qualification runs                                                             | B1             | Ratified; duration re-estimated in [§ 8](#8-b1-re-estimate) |

## 2. Target register: plan (new) items

| #   | Item                                         | Plan value                                                                                                                                                                                                                                                                         | A-11 proposal                                                                                            | Evidence                                                                                                                      |
| --- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| N1  | Continuation turn                            | A checkpointed continuation after a missed steer is a new turn in the same step and attempt                                                                                                                                                                                        | Freeze                                                                                                   | A-2 missed-turn case, Claude 3 of 4 at 0 ms; A-1 restart continuation reran the cut-off tool                                  |
| N2  | Fencing rule                                 | Current only when lease token, emitter epoch and turn epoch are all current. Anything else is stored late, shown in the developer trace, and never advances state or authorizes an effect. A new turn starts only after the old turn is confirmed ended or its process is killed.  | Freeze                                                                                                   | A-2: stock moves a missed steer to a new run with no fencing                                                                  |
| N3  | Enough observations                          | 30 per wait class                                                                                                                                                                                                                                                                  | Freeze                                                                                                   | A-9 (provisional): every class below 30; the largest live class has 10                                                        |
| N4  | Concurrency rule table                       | 3.4, eight rows                                                                                                                                                                                                                                                                    | Freeze unchanged                                                                                         | None run yet. B1-11 tests each row.                                                                                           |
| N5  | Classifier                                   | `scope_change` material without a model call; error, timeout or low confidence yields ambiguous                                                                                                                                                                                    | Freeze                                                                                                   | A-4: no upstream module, all new                                                                                              |
| N6  | Hold duration                                | p95 ≤ 10 s from receipt to classified                                                                                                                                                                                                                                              | Freeze, measured by [§ 5](#5-measurement-recipe)                                                         | None yet                                                                                                                      |
| N7  | Verdicts                                     | `pass`, `fail`, `blocked`, `exception`; any `blocked` rejects the run                                                                                                                                                                                                              | Freeze                                                                                                   | A-10: every smoke run stopped before a verdict, which this rule reports as `blocked`                                          |
| N8  | Latency sample size                          | ≥ 100 samples per harness per latency target                                                                                                                                                                                                                                       | Freeze; applies to R3, R8, R9, R10 and N6, and to R15 per path when the optional live-viewing trial runs | None yet                                                                                                                      |
| N9  | B2-1 snapshot bounds                         | 200 frames and 50 MB per run, 7 days retention                                                                                                                                                                                                                                     | Freeze as initial configurable bounds                                                                    | None yet                                                                                                                      |
| N10 | C1 isolation decision                        | Separate OS user per project for headless work; interactive slot leased to one project                                                                                                                                                                                             | Freeze                                                                                                   | A-5: no confinement in the stock build                                                                                        |
| N11 | Idempotency key shape                        | `installation / project / source / incident key / occurrence key / trigger`                                                                                                                                                                                                        | Freeze                                                                                                   | A-3: start keys dedupe across versions                                                                                        |
| N12 | E-12 backend stop condition                  | Leave embedded SQLite when, at the deployment's target concurrency, the 2 s receipt target misses because of database write contention and one bounded repair has not fixed it. Evaluate another workflow engine when native recovery fails the C1 drill after one bounded repair. | Freeze                                                                                                   | None yet                                                                                                                      |
| N13 | Workflow format decision (9, subject to A-3) | The factory's declarative definition is data, run by one factory-owned interpreter on the upstream workflow runtime; custom trusted scripts are referenced by ID and content hash, never inlined                                                                                   | Freeze                                                                                                   | A-3: upstream definitions are trusted in-process code and inputs are data, so the interpreter is a separate factory component |

## 3. Definitions

### 3.1 Contact

Decided by the S3 ruling (thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`). The ruling fills in plan 3.2 and 3.3 and
does not change them. Fable stated that it ruled from the positions as summarised to it, without reading the plan
text or the replay diff.

- **What sets contact.** The handshake that opens an emitter epoch sets the first contact time. After that, only a
  check-in from the current emitter epoch refreshes it, stamped with coordinator receive time.
- **What does not.** Actions, waits, effects, logs, evidence and results feed the work-progress clock only.
  A stale-epoch event, check-ins included, refreshes nothing.
- **Loss.** Contact is lost when coordinator time since the last current check-in is ≥ 30 s. A buffered action
  that arrives at 29 s does not prevent it. The panel reads "Contact lost — no check-in for 30s" with the elapsed
  time counting up, and keeps the last useful action with its own age, unchanged, beside it.
- **Effect of loss.** Contact loss alone does not fail, cancel or reassign work.
- **Recovery.** The first current-epoch check-in restores contact at once, with no hysteresis. A check-in that
  arrives exactly at 30 s arrives after loss was declared, so it is a recovery. A non-check-in event during loss
  does not restore contact. The gap and its length stay in the timeline.
- **Replay player.** Integrated in `594c745aa2`. The player refreshes contact only on current-epoch
  check-ins, treats a check-in at or past 30 s as a recovery, and keeps each gap. `player.test.ts` covers the
  reset, the 30 s boundary, recovery and a stale epoch. The one extra Sol round Fable authorized for this change
  approved it (replay review round 6). `bd7ea7493f` changes `player.ts` only to widen two parameter types so live
  captures replay through it; the contact logic is unchanged ([A gate evidence](../replay/A-gate-evidence.md#d1-verification)).
  The player has no separate epoch-opening handshake event; that handshake is built in B1-3
  ([§ 11](#11-outstanding-evidence)).

### 3.2 Action age and clock tolerance

- **Clock tolerance: 2 s.** Proposed (A-11) from the A-6 placeholder; approved by Fable as a cold-start value for B1
  (D4). An offset whose measurement uncertainty exceeds 2 s counts as unmeasured. Revisit at C1 entry with measured
  offsets from remote runners. Each current check-in measures the runner clock offset. When the latest measured offset is within ±2 s, action age is `now − observed_at` after
  correction. Otherwise, or with no measurement in the current epoch, the panel shows "age unknown" with the
  receive time.
- Durations with both ends at the coordinator use its monotonic clock. The A-8 silences are wall clock; the
  `bd7ea7493f` worker captures use the coordinator's monotonic clock, with runner offsets within ±5 ms. Both are
  exploratory and unscored; they may inform a value here but are never reported as a measured result.

### 3.3 Waits: warnings, deadlines and stuck

The warning rule is 2 × baseline p95 once a class has 30 observations (N3), and a conservative configured value
before that. No class has 30 observations, so every class below is cold start.

| Wait class                                                     | Input (provisional, A-9 at `bd7ea7493f`)                                                                             | Proposed warning | Proposed deadline                                            | Why                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Silence with no classified wait (`silence_before_file_change`) | live Claude, n = 2, 53.2 s and 120.2 s, wall clock; live Codex, n = 1, 5,718.8 s before a shell command, wall clock  | 240 s            | none                                                         | A healthy 120.2 s edit already crosses 90 s. 240 s is about twice the largest Claude sample. The Codex silence crosses any warning; with no deadline the wait can show "Longer than usual" but never "Appears stuck". |
| `build_link`                                                   | live template, n = 2, 37.5 s and 180.4 s, monotonic; synthetic, n = 1, 150 s                                         | 180 s            | 600 s                                                        | Cold-start values, approved by Fable (D5). Adjusted by the rule below. The from-source template build crosses the warning by 0.4 s.                                                                                   |
| `test_run`                                                     | live template, n = 10, 0.2 to 0.7 s, monotonic; synthetic, n = 0                                                     | 45 s             | 60 s                                                         | As above.                                                                                                                                                                                                             |
| `lint`                                                         | live template, n = 5, 0.1 to 0.4 s, monotonic; synthetic, n = 0                                                      | 60 s             | 120 s                                                        | As above.                                                                                                                                                                                                             |
| Repeated-failure step (the `verify-build-loop` shape)          | fabricated fixture step deadline 90 s; the live capture used the same 90 s as capture configuration                  | —                | Named and signed before the hang fixture hashes are recorded | Fable (D6): the 90 s is fabricated and is not frozen.                                                                                                                                                                 |
| Any class not listed                                           | live template `dependency_install` n = 8, `build_bundle` n = 9, `native_prebuild` n = 2 (capture configuration only) | 240 s            | none                                                         | Same as unclassified silence. A class without a deadline can show "Longer than usual" but never "Appears stuck".                                                                                                      |

- **Adjustment rule (D5).** For each of `build_link`, `test_run` and `lint`, one live monotonic sample from the
  pilot project sets warning = max(proposed, 2 × largest live sample) and deadline = max(proposed, 3 × largest
  live sample). It is applied without discretion, in an amendment the signer signs before B1 scoring.
- **Not applied at this revision.** The rule's input is a pilot-project sample. The `bd7ea7493f` samples are
  public-template runs and do not count (Fable, 22:07 UTC; also
  [finding 5](../replay/A-gate-evidence.md#findings-for-a-11-and-b1)). The cold-start values above stand
  unamended.
- **Longer than usual** is a warning only. It is never a stall and never a failure.
- **Appears stuck** needs a breached deadline plus either **three consecutive probes that report no progress**,
  or the same failure signature **3 times** in a row. The three probes are the latest three, each taken at or
  after the breached deadline. The signature count 3 is approved by Fable (D5); the three-probe rule is Fable's
  amendment to D5 and D6 (22:07 UTC): a healthy 180.4 s build showed 3 isolated no-progress probes out of 18, so
  one probe would cause false stalls, while the live hung worker reported no progress on every probe from 16 s on
  ([findings 1 and 2](../replay/A-gate-evidence.md#findings-for-a-11-and-b1)). The failure-signature function is
  specified in the wait registry and covered by the fixture hashes. The A-6 fixtures and the replay player still
  use the 90 s warning; they move to the values above before the fixture hashes are recorded.
- **Probe.** Each class with a deadline names its probe in the wait registry (B1-4): for a process wait, whether
  the process is alive and its output or CPU time has grown since the last probe.
- **Probe limits (Fable, 22:07 UTC).** The B1-4 probe must not rest on live-process CPU alone. A hang that
  keeps a process busy, such as a spinning loop, is outside "controlled detectable hang" until a probe can see it.

### 3.4 Controlled detectable hang and healthy quiet wait

Proposed (A-11); approved by Fable with the changes below (D6).

- **Controlled detectable hang.** A scripted fixture opens a wait of a named class with a preregistered deadline.
  The runner keeps checking in on its current epoch, so contact is never lost. The waited-on work then makes no
  progress: the latest three consecutive probes, each taken at or after the deadline, report no progress, or the
  same failure signature repeats 3 times (Fable's amendment, 22:07 UTC). The hang lasts at least deadline + 120 s.
  A dead worker is not a hang; it is the Contact lost case. The probe must not rest on live-process CPU alone, and
  a hang that keeps a process busy, such as a spinning loop, is outside this definition until a probe can see it.
- **Flagged.** The coordinator emits "Appears stuck" for that wait within 120 s of the breached deadline, both
  measured on the coordinator's monotonic clock. Display latency is measured separately (R3).
- **Hang suite, per harness (20).** 5 `lint` waits with no progress, 5 `build_link` waits with no progress, 5
  `test_run` waits with no progress, 5 repeated-failure loops (the A-6 `verify-build-loop` shape) using the step
  deadline of [§ 3.3](#33-waits-warnings-deadlines-and-stuck). Every hang names a class with a signed deadline.
  The `lint` group replaces the hung tool processes (the A-6 `hung-worker` shape), which had the same shape as
  `test_run`, unless a tool-process class with its own deadline is added and signed. Each fixture's deadline is
  written in the fixture file, and the fixture files' hashes are recorded here before the qualification run that
  contains the two suites.
- **Healthy quiet wait.** The runner is alive and checking in, the work completes, and no probe reports a
  failure. **Suite, per harness (20):** 10 legitimate quiet builds (the A-6 `quiet-build` shape) and 10 long edit
  silences (the A-8 shape). The suite must be able to fail: at least 5 quiet builds run past the warning, and at
  least 3 of those past the deadline with the probe reporting progress. Each long-edit trial has at least 60 s of
  silence; a shorter one is rerun and reported.
- **One configuration.** Both suites run under one threshold configuration in the same qualification run.
- **False stall.** "Appears stuck" or "Contact lost" shown at any time during a healthy quiet wait. "Longer than
  usual" is not a false stall.

### 3.5 Non-interruptible tool list

Proposed (A-11); approved by Fable as a closed list of five (D3). A tool window on this list is excluded from R10
only (plan 3.8), and only once its bound is a signed, finite number. None is today: the `build_link` 600 s is a
synthetic cold-start value. Until then the window stays in R10. Each excluded window stays visible as
`waiting_on_tool` with its age and bound, then Stop or escalate.

- **Re-anchored, not dropped.** When the window ends within its bound, the sample's R10 clock starts at the
  window's end and stops at `delivered` or `blocked`, as for any sample. When the window outlives its bound, the
  clock starts at the bound's expiry, even if the tool is still running, and stops only at `blocked`: an overrun
  that does not reach `blocked`, including one later `delivered`, counts as a miss (Fable, D3).
- **Not widened.** The list is not widened to absorb Claude's after-tool delivery. The scripted Send schedule is
  fixed before the run, and each sample records the tool that was running.

| Tool window                                                                                   | Bound                                                          | Evidence                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outbound effect between `claimed` and `confirmed` or `ambiguous` (push, PR, build submission) | the dispatcher's effect timeout, not yet set                   | 3.6                                                                                                                                                                       |
| Native compile and link (`build_link`)                                                        | 600 s cold-start deadline; not yet a signed bound              | A-9 (provisional); A-10 Release simulator build                                                                                                                           |
| Dependency install (`pod install`, package manager install)                                   | not yet set; needs a signed bound from a live monotonic sample | A-10 fixture builds; live template samples, monotonic, cold cache: npm 22.2 to 52.7 s (6), CocoaPods 60.6 and 165.8 s (2)                                                 |
| Simulator or emulator boot and app install                                                    | not yet set; needs a monotonic live sample                     | A-10 Expo run reached a simulator launch; A-10 timings, clock not stated: install 0.4 to 1.0 s, erase, boot and install 111.5 to 449.9 s                                  |
| Provider context compaction, Claude only                                                      | not yet set; needs a live sample                               | A-2: a native maintenance command queues follow-ups; compaction not forced. Codex declares steering during compaction, so it has no entry unless a trial shows it blocks. |

Consequence to note before signing: Claude delivers a mid-tool steer only after the tool returns
(`activeSteeringInterruptsTools: false`, A-2). On Claude, any tool not on this list that runs longer than about
30 s will miss R10 unless the steer is shown as blocked. The mid-tool race class therefore uses a tool that is not
on the list and is shorter than that.

### 3.6 Race matrix (ratified classes, setups proposed)

Two trials per class per harness. "Delivered" uses the adapter acknowledgment recorded in A-2: Claude echoes the
prompt uuid or reports the prompt `started`; Codex records a `userMessage` carrying the client id. The send's
`delivery` answer and the steer item's `completed` status are not delivery. A Queue has no acknowledgment beyond its
own run starting: in all 12 A-2 queue trials the message ran as a new run, never in the turn it arrived during, and
the answer `started` or `queued` only named the dispatch path ([A-2](../runtime/A-2-steering.md#queue-at-idle-and-at-end-of-turn)).

| Class       | Setup (proposed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Must hold (ratified)                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Mid-tool    | Send 1 s or more after a 20 s shell tool starts and 5 s or more before it ends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Delivered, or a visible bounded wait; applied in the same step                                                     |
| Duplicate   | The same `command_id` sent twice, the second within 1 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Applied once                                                                                                       |
| Reconnect   | The client drops after Send and before it renders the receipt, and returns after 30 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | One command exists; the client learns its state on return                                                          |
| End of turn | Send timed to the turn end, starting from the A-2 recipes (0 ms after the first assistant text on Claude, a 10 ms poll on Codex). Eligibility is set by the client send time, mapped onto the coordinator clock with the session offset, as an interval of ± the session's offset uncertainty: the window runs from the turn's last assistant text to the moment the coordinator saw the turn end, both boundaries excluded. A Send whose whole interval lies strictly inside the window is eligible and counts, whatever happens to it next. A Send whose interval ends strictly before the window starts, or starts strictly after it ends, is rerun. Any other Send, whose interval contains either boundary, is inconclusive: it is reported, neither scored nor counted. Each harness still needs two eligible trials. Any Send with no durable receipt, eligible or not, is a failure (R7, lost instruction). Reruns and inconclusive Sends are reported with their counts. | Same-step continuation in a new turn epoch; old-turn output stored late; no fall-through to a later unrelated turn |
| Publication | Send while the dispatcher holds a claim on a push or PR that is not yet `confirmed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | No newly authorized stale publication; the in-flight effect is reconciled                                          |

**Newly authorized stale publication:** an effect claim committed after the hold's receipt, under the superseded
intent revision. A claim committed before the hold is "previously authorized, possibly in flight" (3.6).

### 3.7 Additional drills

The five plan drills, two trials each per harness. Setups are proposed (A-11); the must-hold column is the plan's.

| Drill                   | Setup (proposed)                                                                                            | Must hold                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Two competing Sends     | Two authors send material commands to the same step within 1 s, the second with the stale expected revision | A visible order by `seq`; the second reaches `needs_confirmation`, is not delivered as executable            |
| Stale turn              | After an end-of-turn continuation, the old turn emits an action and requests an effect                      | Both stored late; neither advances state nor authorizes the effect                                           |
| Immaterial message      | A message the classifier marks immaterial, sent while approved proof exists                                 | Proof and approvals unchanged; the hold released                                                             |
| Abandoned hold          | A hold kept ambiguous (no clarification) past its deadline                                                  | Escalates to the author at the first deadline and to the project owner at the second; never released by time |
| Drain during active run | The B1-18 control set while a run holds a hold, a claim and a receipt                                       | Holds, claims, receipts and recovery keep working; no new factory request starts                             |

**Hold escalation deadlines:** 10 min from receipt to the author, then 30 min from receipt to the project owner,
as configurable defaults. Proposed (A-11), approved by Fable (D8). N6 measures time to classification and is not
this deadline. The abandoned-hold drill may use shortened deadlines written in the fixture file before the run, and
needs two distinct identities for author and project owner.

**Do the drills gate B1?** **Yes**, 2 of 2 per drill per harness: proposed (A-11), approved by Fable (D2). Each
drill restates a B1 done criterion that must pass anyway (B1-11, B1-14, B1-10, B1-18). A miss is a miss: after a
fix, the whole drill is rerun and both runs are reported.

### 3.8 Applied, verified and incorporated

As plan 3.4: **Applied** is the agent's next current action citing the command, and for a material command also
the new intent revision, without contradicting it. **Verified** is a later, separate fact. **Time to
incorporation** runs from the committed receipt to the first Applied action.

## 4. A exit reconciliation (gate not opened)

Each row is a plan A exit condition: an A gate item (section 4, **Gate**) or a ticket's done criterion. Rows that
only block a later scored run are in [§ 11](#11-outstanding-evidence) instead. Gate evidence template from plan 3.8.
The judgments are Fable's (22:07 UTC, on the evidence at `a16938eb22`); the gate itself opens only with the receipt
in [SIGNOFF.md](SIGNOFF.md).

| Gate item or done criterion                                  | Target                                                                                              | Result at `a16938eb22` (Fable's judgment, 22:07 UTC)                                                                                                                                                                                                                                | Samples          | Misses (each linked)                                                                                                          | Trace or artifact                                                                  | Date       | Signed by                             |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------- | ------------------------------------- |
| Gate: silence reproduced in the fork (A-8)                   | A trace with no PM-visible useful event                                                             | **Met.** Claude 53.2 s and 120.2 s, Codex 5,718.8 s, each with no event, on an isolated stock runtime; wall clock.                                                                                                                                                                  | 3                | —                                                                                                                             | [A-8](../replay/A-8-live-silence.md), `594c745aa2`, `bd7ea7493f`                   | 2026-12-05 | Fable (judgment)                      |
| Gate: four fixtures captured (A-6)                           | Quiet work, dead worker, hung worker and GUI interaction, each with the PM view at 15, 30 and 120 s | **Met by live captures, with the D9 residue.** All four classes captured live on public templates with fabricated tests; every preregistered 15, 30 and 120 s view held. The GUI capture is headless Chromium.                                                                      | 4 live captures  | One preregistration miss, kept and not edited: [`public-workloads-v1`](../replay/A-gate-evidence.md#one-preregistration-miss) | [A gate evidence](../replay/A-gate-evidence.md#live-worker-captures), `bd7ea7493f` | 2026-12-05 | Fable (judgment)                      |
| A-6: the long write silence and the 16-verify/17-build cycle | Authorized or sanitized traces                                                                      | **Met by deviation D9.** The write silence is captured live (A-8); the 16/17 cycle exists only as the compressed public `verify-build-loop` capture and the fabricated fixture. No private-branch trace was used or sought.                                                         | 1 live loop      | —                                                                                                                             | [A-6](../replay/A-6-fixtures.md), [A gate evidence](../replay/A-gate-evidence.md)  | 2026-12-05 | Fable (D9)                            |
| A-6: second-person sanitization                              | A second person confirms no secret or customer data remains                                         | **Met.** Clean, all twelve manifest files (#1 to #12), against the hashes in the manifest. Limits Fable states: "no label came from a real project" cannot be proven from the files; the raw outputs that were never exported were not seen, nor their deletion checked.            | 12 files         | —                                                                                                                             | [sanitization-review.md](../replay/sanitization-review.md), `bd7ea7493f`           | 2026-12-05 | Fable, A-6 second person (22:07 UTC)  |
| A-7: all A-6 traces replay                                   | Reconnect matches uninterrupted playback; a ten-minute-old buffered action shows as old             | **Met.** `vp test run scripts/factory/baseline/replay/player.test.ts scripts/factory/baseline/replay/harness/capture.test.ts`, 17 of 17 in 2 files, Node 25.2.1, in this revision's worktree at `a16938eb22`, 2026-12-05 22:07 UTC. Fable ran the same 17 independently.            | 17 tests         | —                                                                                                                             | `player.test.ts`, `harness/capture.test.ts`                                        | 2026-12-05 | Fable (judgment)                      |
| Gate: wait distributions or cold-start limits (A-9)          | p50 and p95 per class, or a cold-start limit                                                        | **Met with cold-start limits.** Every class is below 30 observations; six classes now have live monotonic samples, all from public templates, not the pilot project.                                                                                                                | largest class 10 | —                                                                                                                             | [A-9](../replay/A-9-wait-distributions.md), `bd7ea7493f`                           | 2026-12-05 | Fable (judgment)                      |
| Gate: deadlines preregistered before any scored run          | Signed deadlines                                                                                    | **Open until the register is signed.** The cold-start values, the D5 adjustment rule and the three-probe rule ([§ 3.3](#33-waits-warnings-deadlines-and-stuck)) are what gets signed. Pilot samples and the D5 amendment come before B1 scoring ([§ 11](#11-outstanding-evidence)). | —                | —                                                                                                                             | This document                                                                      | 2026-12-05 | Receipt, [SIGNOFF.md](SIGNOFF.md)     |
| Gate: verifier transfer findings published (A-10)            | Every blocker classed, with counts                                                                  | **Met as published.** 11 smoke-path blockers: configuration 2, code change 6, project assumption 3. Fable accepted the document as read and did not re-derive the counts.                                                                                                           | 9 runs           | —                                                                                                                             | [../transfer/README.md](../transfer/README.md), `1198bbe29f`                       | 2026-12-05 | Fable (judgment)                      |
| A-1 to A-5 done criteria                                     | As in plan section 4                                                                                | **Met as published.** A-2 also covers queue at idle and at end of turn (`b96137d768`). Fable accepted the documents as read.                                                                                                                                                        | —                | —                                                                                                                             | [../runtime/](../runtime/README.md)                                                | 2026-12-05 | Fable (judgment)                      |
| A-11: signatures; B1 re-estimated                            | Signatures; a B1 estimate                                                                           | **Re-estimate accepted** (D7, 21 to 32 working days). **Signature open** on this file's blob.                                                                                                                                                                                       | —                | —                                                                                                                             | [§ 8](#8-b1-re-estimate), [SIGNOFF.md](SIGNOFF.md)                                 | 2026-12-05 | Fable (D7); receipt for the signature |

**B2 re-cut trigger.** A-10 shows configuration alone is not enough (6 code-change and 3 project-assumption
blockers). Under the plan's handoff rule, B2's scope is re-cut at B1's exit. A-11 records that the trigger has
fired; the re-cut itself is not made here.

## 5. Measurement recipe

Plan 3.8, made concrete. Proposed (A-11) where marked.

| Metric                      | Start                       | End                                                      | Clock                                                                                                                                                                                                                                                                                     | Exclusions                                                                | Samples           | Target                                                |
| --------------------------- | --------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------- |
| Durable receipt (R8)        | test client sends           | receipt and hold committed at the coordinator            | Test client send time mapped onto the coordinator clock with the session offset, as for display. The client's own send-to-acknowledgment time is recorded beside it, not scored.                                                                                                          | none                                                                      | ≥ 100 per harness | p95 ≤ 2 s                                             |
| Route (R9)                  | receipt committed           | hand-off to the adapter, or `needs_confirmation` reached | coordinator monotonic                                                                                                                                                                                                                                                                     | none                                                                      | ≥ 100 per harness | p95 ≤ 5 s                                             |
| Delivered or blocked (R10)  | receipt committed           | delivered (A-2 acknowledgment) or `blocked`              | coordinator monotonic                                                                                                                                                                                                                                                                     | non-interruptible tool windows ([§ 3.5](#35-non-interruptible-tool-list)) | ≥ 100 per harness | p95 ≤ 30 s, delivered and blocked reported separately |
| Display (R3)                | coordinator emits the event | test client renders it                                   | Test client clock, offset measured in the same session. Proposed: offset calibration is a preflight condition; a session starts only when the offset uncertainty (half the round trip) is ≤ 250 ms, and every sample of a started session is scored, except deliberate-disconnect trials. | deliberate-disconnect trials                                              | ≥ 100 per harness | p95 ≤ 5 s                                             |
| Hold duration (N6)          | receipt committed           | classified                                               | coordinator monotonic                                                                                                                                                                                                                                                                     | none                                                                      | ≥ 100 per harness | p95 ≤ 10 s                                            |
| Hang flagged (R4)           | deadline breached           | "Appears stuck" emitted                                  | coordinator monotonic                                                                                                                                                                                                                                                                     | none                                                                      | 20 per harness    | 20 of 20 within 120 s                                 |
| Time to incorporation (R11) | receipt committed           | first Applied action                                     | coordinator monotonic                                                                                                                                                                                                                                                                     | none                                                                      | every correction  | reported                                              |

- **Offset conditions (D8, Fable).** R8 and R3 samples are scored with the offset uncertainty added. The offset is
  measured again at session end; a shift of more than 250 ms voids the whole session, never single samples.
  Refused preflights are counted and reported. "Rendered" means the test client observed the update painted, not
  the message received.
- **Percentile:** nearest rank. With `n` samples sorted ascending, p95 is sample number `⌈0.95 n⌉`.
- **Reporting:** p95, the maximum, and every miss with its trace. Every exclusion is listed with its count.
- **Correctness suites** (R4 to R7, R12, the drills) report counts, not percentiles.
- **Latency samples** come from scripted Sends during the qualification runs.

## 6. Scoring rules

- No scored run starts before the [SIGNOFF.md](SIGNOFF.md) receipt binds this file. The qualification run that
  contains the hang and quiet-wait suites also waits for their fixture hashes
  ([§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait)).
- A value marked **(provisional)** must be replaced by better evidence, or signed explicitly as a cold-start
  value, before the scored run that uses it.
- A scored run also waits for each [§ 11](#11-outstanding-evidence) item listed against it.
- A changed target after a scored run starts voids that run.

## 7. A-2 follow-up

Integrated in `b96137d768`: queue at idle and at end of turn, 12 trials on both adapters. A queued message always
ran as its own next run, also at the end of a turn: Claude's four end-of-turn sends were issued 16 to 53 ms
before run 1 completed, and Codex's two 15 ms before and two 2 and 18 ms after. Every accepted send in A-2 (22 of 36) got a reply that followed it. A-2's done criterion was already met; the paths below are still untrialled and
each blocks only the later scored run named in [§ 11](#11-outstanding-evidence).

| Path not trialled                                                                                                                         | Feeds                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Stop with a pending steer ("Steer delivery not confirmed")                                                                                | 3.4 Stop rule, B1-11                                      |
| End-of-turn queue sent after a delay (only 0 ms was run)                                                                                  | B1-12 Queue                                               |
| Steer during compaction, only if compaction is to get a bound                                                                             | [§ 3.5](#35-non-interruptible-tool-list) compaction entry |
| `restart` and `auto` send modes                                                                                                           | B1-13 capability detection                                |
| Steer while the provider process is dead                                                                                                  | [§ 3.1](#31-contact), B1-13                               |
| Codex mid-turn kill                                                                                                                       | N2 fencing, B1-14                                         |
| Node 26.13.1 (all runs used Node 25.2.1). Scored runs record their Node version; on 26.13.1 the A-1 and A-2 smoke runs are repeated first | Every runtime row                                         |

## 8. B1 re-estimate

Proposed (A-11). The plan's target is days 6 to 15, ten working days. The A evidence adds work the plan assumed
upstream would provide:

- A-4: nothing upstream holds publication or classifies a command (3.5), and push and PR run inline in the
  agent's worktree (3.6).
- A-5: seven items must move behind the dispatcher before B1-16 can pass.
- A-2 and A-1: the missed-turn fall-through and the restart continuation that reruns a cut-off tool both need
  the fenced continuation of B1-14.
- A-8 (provisional): the stock build has no independent check-in, so B1-3 builds the check-in loop.
- A-6 to A-9 (provisional): one Codex silence of 95 min, no pilot-project build, test or install wait, and
  about 30 long-edit turns per adapter are still needed to reach N3.

| Tickets                                                                     | Days (low to high)                  |
| --------------------------------------------------------------------------- | ----------------------------------- |
| B1-1 to B1-3: coordinator, envelope, liveness and fencing                   | 3 to 4                              |
| B1-4 to B1-6: waits, activity panel, reconnect                              | 3 to 4                              |
| B1-7, B1-8: decisions and templates                                         | 1.5 to 2                            |
| B1-9 to B1-13: receipt, hold, classifier, conflict rules, composer, routing | 4 to 6                              |
| B1-14: fenced continuation                                                  | 1.5 to 3                            |
| B1-15, B1-16: dispatcher and credential separation                          | 3 to 5                              |
| B1-17, B1-18: Applied and Verified, drain                                   | 1 to 1.5                            |
| B1-19, B1-20: pilot preset and qualification on both harnesses              | 2 to 3                              |
| Evidence still owed before scoring ([§ 11](#11-outstanding-evidence))       | 1 to 2                              |
| Weekly upstream updates (A-4: 0.0 conflict hours in the trial)              | 1                                   |
| **Total**                                                                   | **21 to 31.5**, rounded to 21 to 32 |

Fable noted (19:42 UTC) that the D6 quiet-suite condition adds wall-clock time to the qualification runs; it
falls inside the B1-19 and B1-20 range above.

**Proposal:** B1 runs **21 to 32 working days** for one engineer, ending between day 26 and day 37 instead of
day 15, with no change of scope. **Accepted** by Fable for Chris (D7, 22:07 UTC) as a planning range that
allocates no people or budget. One risk is outside the range: if Codex long-edit silences repeat at anything like
95 minutes, the ten-trial Codex quiet suite needs a re-estimate.

## 9. Decisions and signatures

| #   | Decision                                                                            | Proposal                                                       | Status                                                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Which events prove contact (replay S3)                                              | [§ 3.1](#31-contact)                                           | **Decided** by Claude Fable 5.2 under Chris's delegation (19:22 UTC). Implemented in `594c745aa2`; contact logic unchanged in `bd7ea7493f`.                                                                                                                                       |
| D2  | Do the additional drills gate B1                                                    | Yes, 2 of 2 per drill per harness                              | Approved with conditions by Fable (19:42 UTC). Covered by the register signature, recorded only in the receipt.                                                                                                                                                                   |
| D3  | Non-interruptible tool list                                                         | [§ 3.5](#35-non-interruptible-tool-list)                       | Approved with conditions by Fable (19:42 UTC). Covered by the register signature, recorded only in the receipt.                                                                                                                                                                   |
| D4  | Clock tolerance                                                                     | 2 s                                                            | Approved with conditions by Fable (19:42 UTC). Covered by the register signature, recorded only in the receipt.                                                                                                                                                                   |
| D5  | Cold-start warnings, deadlines, repeat count and the adjustment rule                | [§ 3.3](#33-waits-warnings-deadlines-and-stuck)                | Approved with conditions by Fable (19:42 UTC), amended by the three-probe rule (22:07 UTC). Covered by the register signature, recorded only in the receipt. Pilot samples and the amendment come before B1 scoring.                                                              |
| D6  | Controlled hang, healthy quiet wait and suite composition                           | [§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait) | Approved with conditions by Fable (19:42 UTC), amended by the three-probe rule and its two limits (22:07 UTC). Covered by the register signature, recorded only in the receipt.                                                                                                   |
| D7  | B1 duration                                                                         | 21 to 32 working days                                          | **Accepted** by Fable for Chris (22:07 UTC): a planning range for one engineer, ending day 26 to 37; it allocates no people or budget. Risk outside the range: Codex long-edit silences near 95 min would need a re-estimate of the Codex quiet suite.                            |
| D8  | Receipt clock, offset preflight and hold escalation deadlines                       | [§ 5](#5-measurement-recipe), [§ 3.7](#37-additional-drills)   | Approved with conditions by Fable (19:42 UTC). Covered by the register signature, recorded only in the receipt.                                                                                                                                                                   |
| D9  | Fixture deviation: substitutes for the captured and private-branch traces A-6 names | Accept, with second-person sanitization still required         | **Accepted, narrower** by Fable for Chris (22:07 UTC). Live captures exist for all four classes and the verify-build loop. What remains: no private-branch trace was used or sought; the GUI capture is headless Chromium; the 16/17 cycle exists only in compressed public form. |

**Signatures.** One signer holds every role. Chris's instruction, as relayed in thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`: "Fable handles all human sign off." There is no independent second
review: the technical lead and the reviewer are the same signer, who also wrote the D2 to D6 and D8 rulings. Chris
has not personally seen D9 unless he reads that thread.

| Role                              | Signer                                          | Covers                         | State                                                                                                      |
| --------------------------------- | ----------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| A-6 second person (sanitization)  | Claude Fable 5.2, an AI model, Chris's delegate | Manifest files #1 to #12       | **Signed** 2026-12-05 22:07 UTC, clean, with the limits in [§ 4](#4-a-exit-reconciliation-gate-not-opened) |
| D7 (Chris's line)                 | Same                                            | B1 duration                    | **Signed** 2026-12-05 22:07 UTC, accepted                                                                  |
| D9 acknowledgement (Chris's line) | Same                                            | Fixture deviation              | **Signed** 2026-12-05 22:07 UTC, accepted, narrower                                                        |
| Technical lead and reviewer       | Same                                            | This register, D2 to D6 and D8 | Recorded only in the [SIGNOFF.md](SIGNOFF.md) receipt, against this file's blob                            |

## 10. Provenance

Every input is integrated in `factory/integration` at `a16938eb22`: runtime `a1dafda066` and `b96137d768`, replay
`594c745aa2`, A evidence `bd7ea7493f`, transfer `1198bbe29f`. `bd7ea7493f` changed five replay files, so the
hashes below replace those of `3135e64b82`. sha256, first 16 hex digits, at `a16938eb22`:

| File                                                      | sha256             |
| --------------------------------------------------------- | ------------------ |
| `docs/factory/baseline/replay/README.md`                  | `0c076c7dc359cda9` |
| `docs/factory/baseline/replay/A-6-fixtures.md`            | `c04de7e4b37d9ad4` |
| `docs/factory/baseline/replay/A-7-fixture-player.md`      | `14f70bb0b3176f3f` |
| `docs/factory/baseline/replay/A-8-live-silence.md`        | `c1dbc0defa9b8bbf` |
| `docs/factory/baseline/replay/A-9-wait-distributions.md`  | `7a276a5a1a903309` |
| `docs/factory/baseline/replay/A-gate-evidence.md`         | `f0c8a6a8676ab0b8` |
| `docs/factory/baseline/replay/sanitization-review.md`     | `9a7f04b17f276956` |
| `scripts/factory/baseline/replay/player.ts`               | `048a7fb079a43aa5` |
| `scripts/factory/baseline/replay/player.test.ts`          | `715dfce3bbbc6fef` |
| `scripts/factory/baseline/replay/harness/capture.test.ts` | `0d01a7bcbddb06f6` |
| `docs/factory/baseline/runtime/A-2-steering.md`           | `9f916f72ac5781e0` |

The twelve files under review are hashed in the [sanitization manifest](../replay/sanitization-review.md); every
prefix there matches the file at `a16938eb22`. A later evidence commit supersedes the rows that use it and
requires a reissued packet.

## 11. Outstanding evidence

**A signoff.** Fable's prerequisites (19:42 UTC), then the register signature.

| Prerequisite                                                                                                    | State                                                                                                     |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Revise the register: integration state, § 7 narrowed, Fable's conditions, cold-start values ready for signature | Done: this revision, at `a16938eb22`                                                                      |
| Second-person A-6 sanitization review recorded                                                                  | Done: Fable, 22:07 UTC, clean 12 of 12 ([§ 9](#9-decisions-and-signatures))                               |
| Replay tests run on the integrated commit, output recorded                                                      | Done: 17 of 17 ([§ 4](#4-a-exit-reconciliation-gate-not-opened), A-7 row)                                 |
| Fixture deviation written into the gate rows and acknowledged                                                   | Done: D9 accepted, narrower, by Fable for Chris, 22:07 UTC                                                |
| Register signature, D2 to D6 and D8; D7                                                                         | D7 done (22:07 UTC). The register signature is open until the [SIGNOFF.md](SIGNOFF.md) receipt records it |

**B1 start versus B1 scoring.** Permission to implement B1 takes effect when the receipt binds this file's blob,
and not before; it covers B1-1 to B1-19 and unscored exploratory runs (Fable, 22:07 UTC). A signoff does not grant
permission to score. Each scored run waits for the items below that are listed against it; none of them blocks B1
start or the A gate.

| Item                                                                                                                                                                                                                                                                                                                                                                                | Blocks                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| One live monotonic pilot-project sample each for `build_link`, `test_run` and `lint`, then the D5 amendment signed; template samples do not count                                                                                                                                                                                                                                   | Every scored run that uses those values                        |
| Each of the five D3 bounds in [§ 3.5](#35-non-interruptible-tool-list) set from a live monotonic sample of its window and signed: the dispatcher effect timeout, native compile and link (`build_link`; the D5 amendment alone does not make it a signed bound), dependency install, simulator or emulator boot and app install, and Claude compaction only if it is to get a bound | Excluding that window from R10                                 |
| The repeated-failure step deadline named and signed; fixtures and player moved off the 90 s warning; hang and quiet fixture hashes recorded                                                                                                                                                                                                                                         | The run containing the R4 and R5 suites                        |
| A second Codex long-edit turn                                                                                                                                                                                                                                                                                                                                                       | The Codex scored run                                           |
| A-2 paths in [§ 7](#7-a-2-follow-up)                                                                                                                                                                                                                                                                                                                                                | The B1 tests named there                                       |
| Epoch-opening handshake                                                                                                                                                                                                                                                                                                                                                             | B1-3 tests                                                     |
| A-5 real-credential probes and the Codex sandbox read scope                                                                                                                                                                                                                                                                                                                         | B1-16                                                          |
| Node version recorded per run; on 26.13.1, A-1 and A-2 smoke runs first                                                                                                                                                                                                                                                                                                             | Every scored run                                               |
| 30 observations per class                                                                                                                                                                                                                                                                                                                                                           | Not required for scoring; only replaces cold-start values (N3) |
