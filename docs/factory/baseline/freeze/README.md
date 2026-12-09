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

## 12. Milestone B1 amendment

**Status: register text, unsigned.** This section amends the register above for Milestone B1. It takes effect only
when Claude Fable 5.2 signs this file's exact blob, and that signature is recorded only in the receipt in
[SIGNOFF.md](SIGNOFF.md), as for A-11 (Fable, 2026-12-07 17:25 UTC; 2026-12-08 01:43 UTC § 7). Until then the A-11
blob `bcaaa5fc8b89b4115c92365d83ee7f17d8632faa`, signed 2026-12-05 22:16 UTC, is the register in force.

- **Precedence.** § 1 to § 11 above are the A-11 text as signed and are not edited. Where § 12 states a value, a
  rule or a row's state, § 12 governs. Everything § 12 does not touch stands as written.
- **Code basis.** Scored runs for the Claude-only Scope A rescore (steering + drills) use code identical to
  `9fab36be4b` (Fable, 2026-12-08 22:32 UTC, adding the Claude-only single-message tool-wait offer hold and Condition 7
  reporting in `10cdd83e10..9fab36be4b`; no Sol review per Chris's 2026-12-08 19:40 UTC instruction). R1–R5 carry over
  from Pass 2 + approved attempt-2 and attempt-3 reruns on `18a8674008` (confirmed at 19:51 UTC), and Codex Scope A
  carries over from `10cdd83e10` (code identical to `b82f7681fe`) upon Fable's diff check confirming Codex routing is
  untouched. Doc-only commits on top of it are allowed (§ 12.10).
- **Signer.** Every ruling here is Fable's, an AI model acting as Chris's single delegate, with no independent second
  reviewer. The D9 acceptance in § 12.4 is Chris's own (2026-12-07 15:19:53 UTC).
- **Names.** The pilot project is named only as **pilot project P1**. No real project name, local path, credential
  or raw identifier appears here. Commits are named by their short hash.
- **Records.** The conditions and evidence behind each ruling are in the staging record
  [register-amendment-merged-draft.md](../../b1/register-amendment-merged-draft.md) (blob `83da4f0244…`, signed by
  Fable at 01:43 UTC as an accurate staging record through its item 35) and in
  [live-progress.md](../../b1/qualifications/live-progress.md), [steering.md](../../b1/qualifications/steering.md)
  and [composer.md](../../b1/qualifications/composer.md). § 12 states the current position only.
- **No permission to score.** Signing this blob does not grant it. § 12.12 lists what still stands before it.

Q6: a builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

### 12.1 Values this signature brings into force

Fable's signature on this blob brings the D5 thresholds, the D3 bounds, the classifier values and the CPU probe's
method and floor into force (Fable, 2026-12-08 01:43 UTC § 7).

**D5 thresholds for pilot project P1 (Fable, 2026-12-07 17:09 UTC).** The § 3.3 adjustment rule, applied without
discretion to one live monotonic sample per class from pilot project P1, at one commit:

| Class        | Largest live sample        | Warning / deadline          |
| ------------ | -------------------------- | --------------------------- |
| `build_link` | 10.72 s (iOS, cold)        | **180 / 600 s** (unchanged) |
| `test_run`   | 169.70 s (iOS unit tests)  | **340 / 510 s**             |
| `lint`       | 0.69 s (backend typecheck) | **60 / 120 s** (unchanged)  |

- `test_run` is one class for the iOS tests and the backend's test runs, rounded up to the whole second.
- The samples are direct command runs, not runs inside a harness, taken under load averages 58 to 84.
- A hung test run that is about 1 s when healthy relies on the CPU probe until the 340 s warning.
- Dependency install is not a listed class, so it takes "any class not listed": a 240 s warning and no deadline.
- Unclassified silence keeps its 240 s warning and no deadline. The replay player and the A-6 fixtures use 240 s
  since `54825e4f13`, replacing § 3.3's "still use the 90 s warning".

**D3 bounds (Fable, 2026-12-06 20:17 UTC and 2026-12-07 17:09 UTC).** These replace the § 3.5 bound column.

| Tool window                                                      | Bound                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Native compile and link (`build_link`)                           | **33 s**                                                                   |
| Dependency install                                               | **394 s**                                                                  |
| Simulator or emulator boot and app install                       | **68 s** (3 × the 22.60 s observed window, not the sum of the longest two) |
| Provider context compaction, Claude only                         | **33 s**, under the compaction conditions below                            |
| Outbound effect between `claimed` and `confirmed` or `ambiguous` | **Held**, unsampled (§ 12.11)                                              |

- **Compaction conditions (20:17 UTC).** The bound covers an automatic compaction on `claude-haiku-5-5` at the
  sampled context size (about 1M tokens), a cold-start value. A steer waiting during one that ends within 33 s is
  re-anchored to the compaction's end; a longer one counts in full from the Send. A manual `/compact` and a smaller
  context are not covered. Every compaction in a scored run is reported with its duration on the coordinator's
  monotonic clock; one over 33 s goes to Fable with its figures and the bound is revisited, never raised quietly;
  the first with a steer pending is reported in detail.
- The compaction conditions apply to the three 17:09 UTC bounds too.
- A steer during `xcodebuild test` is a `test_run` wait, not on the closed list, so it counts in full. This is a
  recorded limit of pilot project P1.

**CPU probe method and floor (Fable, 2026-12-05 23:43 UTC, option c; built 2026-12-06 02:58 UTC).** This replaces
the § 3.3 probe sentence.

- **Two signals, both kept:** output growth, and growth in the CPU time of the command's process tree (the command
  and every descendant). Each probe records which signal it measured and which grew.
- **Floor: 0.10 s of CPU per 10 s probe.** On macOS it is read with `proc_pid_rusage` v2 (own CPU plus reaped
  children's CPU) for each live descendant of the harness process, summed per top-level command subtree. A new
  subtree counts in full and a fall counts as zero. An unusable read gets one immediate re-read in the same tick.
- **Unknown is never no-progress.** A probe that cannot see the process returns unknown. Unknown cannot produce
  Appears stuck: the state stays Longer than usual, and a hang missed this way counts as a miss.
- **Codex's shared app-server.** Its CPU counts for a thread only when no other thread's command on that session
  ran during the interval; otherwise the probe's CPU is unknown (`shared_harness_busy`).
- **Output-only runs.** A run with no CPU-capable probe is labelled "output-only probe" and is allowed for building
  and unscored runs only, never for R4 on command waits, R5, or any scored Appears stuck on a command.
- Both harnesses need the CPU-capable probe. If it proves infeasible on one, the specifics go to Fable for a
  recorded deviation for that harness; it is never narrowed silently.
- **The three CPU checks** stand as run by the server's user; under D9 there is no builder user (§ 12.8, row 2).

**Classifier (Fable, 2026-12-07 20:13 to 21:51 UTC).**

| Value               | In force                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| Model               | `claude-haiku-5-5`, set only by `T3CODE_FACTORY_STEERING_CLASSIFIER` (the bare model ID; no default) |
| Minimum confidence  | **0.8**                                                                                              |
| Timeout             | **8 s**, one call                                                                                    |
| Prompt template     | `steering-classifier@1`, sha256 `4896e151fcf007fce2e74b05591075c6d3a69b6eef240fb3fe880b01390ed0fa`   |
| Claude Code version | **2.1.337**                                                                                          |

- **The seam.** No tools; the message is data; fail closed everywhere (a disabled instance, an error, a timeout, an
  unparsable reply, or a missing or sub-0.8 confidence leaves the hold in place). The server sets
  `affectedStepIds` to the target step for a material verdict. Constraints stay `uncheckable` for B1, so
  `contradicted` cannot occur and Applied proves acknowledgement only.
- **The runner (20:36 UTC).** A factory-owned one-shot `claude -p` with no setting sources, using the server's
  `claude` binary and environment. Records say "model that answered, as reported by Claude Code" and keep the
  Claude Code version, never the binary's path. Classifications are not bit-reproducible.
- **The precheck (20:33 UTC).** Before every classification the factory checks the known settings that could
  substitute another model and refuses to classify when one is present; a refusal is recorded with its cause,
  counted and shown, and the hold stays. Records hold only which sources were checked and the result. One gap is
  recorded: a policy delivered another way, such as an MDM profile. The limits apply to this Mac only.
- **The canary (20:36 UTC condition 5, amended 20:41 UTC).** Checks A (live, planted marker, sentinel absent;
  control returns it) and B (offline context listing; control lists both markers) run at the start of every
  calibration and scored run, recorded with the Claude Code version. A control that does not fire makes the canary
  inconclusive, which counts as a failure, and no run starts. If B's method stops working on a later Claude Code
  version, the canary fails and the question returns to Fable.
- **The S1 guard (21:03 and 21:22 UTC).** A stored verdict with no attested answering model, or one that does not
  match the model now requested or the Claude Code version now in use, is stale and is classified again; it never
  releases a hold. A version read that fails or stalls attests nothing; those waits are counted by cause.
- **Calibration (accepted 21:51 UTC, on `f52f3fd562`).** 40 synthetic messages: TP 20, FN 0, FP 0, TN 19, one
  harmless message held as `low_confidence`, both injection messages classified material, p95 latency 3708 ms and
  max 4547 ms against 8 s, no refusals, canary and both prechecks passed. Limits: the corpus holds only clear
  cases, and with 20 per class zero misses still allows a true miss rate up to about 14 % at 95 % confidence. A
  borderline corpus is owed before the classifier is used beyond B1; it is not a B1 prerequisite.

**Repeated-failure step and streak (Fable, 2026-12-06 15:36, 15:38 and 15:55 UTC).** This replaces § 3.3's
"Named and signed before the hang fixture hashes are recorded".

- **Step deadline:** the `build_link` deadline in force (600 s), so it follows any D5 adjustment. The clock starts
  at the attempt's first event; only a new attempt or a re-lease restarts it, and a continuation turn does not.
- **Streak:** per command, keyed by an HMAC of the trimmed command string under a random secret made for each
  request, never displayed or exported. A success of the same command, or a different signature, resets it; a
  success of another command does not; it does not carry across attempts.
- **Flag:** at or after the step deadline, while any turn or wait of the run is open, once the latest three failure
  signatures of one command are identical. If they already are at the breach, the 120 s window runs from the
  breach. It clears on a success of that command, another signature, or a new attempt.
- **Recorded limit:** a loop spread across many short attempts is not flagged.

**R4 and R5 suites (Fable, 2026-12-06 15:36 to 19:53 UTC).** These refine § 3.4.

- **Hang suite, per harness:** 5 `lint`, 5 `test_run` and 5 `build_link` hangs, each holding its class deadline
  plus 150 s; 5 repeated-failure loops against the step deadline, each round failing for 85 s. The contact-lost
  check uses the fixed window [deadline, deadline + 120 s].
- **Quiet suite, per harness:** 10 silent CPU-bound `build_link` builds (660, 660, 660, 300, 240, 200, 120, 90, 60
  and 45 s), and 10 long edits in the A-8 prose shape with fabricated content only.
- **Long-edit validity (18:23 UTC):** a silence of at least 60 s from the last event of any kind to the write, with
  nothing inside it; the write carries the content; the file passes the driver's verification. Parameters, signed
  19:53 UTC: at least 90 % of the file's lines or the single-hunk creation check; a command 0.9 to 1.5 times the
  file's size; 1 s slack on every time match. A diff cut at 32 KiB rests on the single-hunk creation check and the
  driver's verification together.
- **Bands:** Codex `gpt-6-luna` 450–459 lines; Claude `claude-haiku-5-5` 750–900 lines. Each band is re-checked
  before a scored run on another model or after a change to the shared request.
- **Invalid trials:** validity is fixed before the run and never looks at whether a stall was flagged. A false
  stall counts wherever it happens, in a valid, rerun or invalid trial. A rerun never replaces an earlier record.
- **Harness settings (Option 2a, Fable 2026-12-08 06:15 UTC):** recorded next to the model; R4 and R5 use the same
  settings. For Claude builders, `builderEnvironment` sets two factory constants — `BASH_DEFAULT_TIMEOUT_MS=1200000`
  and `BASH_MAX_TIMEOUT_MS=1200000` — directly on the spawned builder environment, and `ClaudeAdapterV2` reapplies
  them after provider-instance environment merging (not inherited from the host; the host allowlist
  `BUILDER_ALLOWED_VARIABLES` is unchanged, and `--settings` remains stripped under D9 condition 3). The B1 report
  says that Claude's 600 s default would have cut every foreground Bash command still running at 10 min.
- **Recorded limit — Claude Bash commands past 20 minutes (>1,200,000 ms):** past 20 minutes, Claude Code moves a
  foreground Bash command to the background; the tool call closes with no exit code, the monitor stops probing it,
  the wait ends with the attempt, Stop/Send in the gap are refused (`step_not_active` / `step_ended`), completion
  wakes a new attempt, and the backgrounded process probably survives Stop. Steering's signed 600 s Q3 tool-wait
  bound still governs mid-tool steer waits. Option 1 (tracking a backgrounded command as an open wait) is recorded as
  owed for B2. Full detail is in [live-progress.md](../../b1/qualifications/live-progress.md).
- **Registration gap (15:55 UTC):** each report shows the gap from registration to the attempt's first event; a
  gap of more than a few seconds goes to Fable.

**Display, R3 (Fable, 2026-12-06 16:59 UTC).** This refines the § 5 R3 row. The real `FactoryActivityPanel`, in a
built web app, in headless Chromium with the page in the foreground on the pilot Mac. A sample ends at the first
animation frame after which the panel's `data-factory-rendered-seq` is at least the event's sequence. Meaningful
events are fixed from the event data before any paint is looked at; one that never paints is a miss. The D8 offset
rounds run inside the page. Sign-in uses a test-only session in the guarded pilot home, never Chris's own
session.

### 12.2 R10 delivery row: the held set is the outbound effect alone

Steering's send-time rule, adopted by Fable (2026-12-06 20:08 and 20:26 UTC). Since the 17:09 UTC bounds, the held
set at send time is **the outbound effect alone**: `build_link`, dependency install, and simulator boot and app
install have bounds (§ 12.1).

1. **Scored or unscored is fixed when the Send is made, never after.** Just before a scripted Send, the driver reads
   the step's open waits (`openWaits`, tool and command waits) and any effect for the request that is `claimed` or
   `ambiguous` (`factory_steering_effects`). If an outbound effect is in flight, the Send is unscored; otherwise it
   is a scored R10 sample. If the effects table is missing, the snapshot records null and the Send is unscored.
2. **Each Send's record holds the snapshot** its decision was made from.
3. **Unscored Sends do not count** toward the 100 samples per harness (N8); their count is reported per harness.
4. **A wait or effect that starts after the check counts in full.** The trial script never waits for one to start
   in order to send.
5. **Scored R10 trials issue no outbound effect and run no simulator or device tool.** A `tool` wait never makes a
   Send unscored; if an agent runs a device tool on its own, the sample counts in full. An outbound effect seen in
   a scored trial is reported as an anomaly. The B1 report states: "the 30 s delivery row was not exercised for a
   steer sent while an outbound effect was in flight, and scored trials ran no simulator or device tool."

Steering's Q3 fallback sets no D3 exclusion: a steer delivered late because it waited behind a tool is timed as
usual. Known limits: Claude compaction has no factory event yet, so no sample is re-anchored and every compaction is
listed; R9 has no event at the adapter call itself, so a route blocked without a hand-off counts as an R9 miss.

### 12.3 What a scored run records and reports

- **Versions.** Claude Code **2.1.337** and codex-cli **0.173.0** (Fable, 2026-12-07 18:51 UTC), and the Node
  version, on every run. Each scored run records two Node versions, each labelled: the **pilot server's** (read by
  the driver with the pilot's own `PATH`; 26.13.1, the version in `package.json` `engines`) and the **driver
  shell's** (25.2.1). The pilot server's Node is recorded on every R4 and R5 trial record: 25.2.1 on 2026-12-06,
  26.13.1 from 2026-12-07 21:55 UTC on, and not recorded on other record types. On 26.13.1, the A-2 smoke is
  satisfied by the smokes on `7fb2278eba` (Fable, 2026-12-08 02:32 UTC), and the A-1 smoke (one thread, one tool
  call, SIGTERM and SIGKILL restart) passed on `10141f11e3` (2026-12-08 02:42 UTC).
- **Driver provenance.** Every record reads the commit and the uncommitted flag once, at trial start, before its
  pilot server starts (`afed3dadff`).
- **Codex timing (06:57 and 07:08 UTC).** Codex reports `startedAt` and `completedAt` in whole seconds. A Codex
  Stop timing sample ends "at most" `min(run_ended_at + 1000, run_end_recorded_at)`; falling back to
  `run_end_recorded_at` alone is refused. A Codex run that started within a second after a Stop can read as
  earlier, which errs toward "Stop is not holding" sooner.
- **B1-16 wording (D9).** "Part one passed; part two not met, accepted by Chris on 2026-12-07", with the Q6
  sentence.
- **Q9.** Every operate session acted as one principal; separation between real people was not exercised. Two
  principals are tested at the identity lookup, through the real steering handlers.
- **§ 7 causes.** `unbound_turn` refusals by cause per harness (`no_item_within_bound`, `ambiguous`,
  `item_not_running`, `item_mismatch`); each `item_mismatch` is listed with its trial.
- **`hold.escalated` recipients.** A null recipient is counted apart and listed with its trial, level and reason, as
  an anomaly; the hold must still be held at the trial's end.
- **Re-routes.** Automatic `target_kept_changing` re-routes per harness, with the note that the count can be one too
  high per Send (limit L1, 19:13 UTC).
- **Per-run delivery counts (23:13, 23:40 and 00:55 UTC).** Withdrawals after delivery; withdrawn `adapter_error`
  Sends on their own line; condition-4 duplicates, each listed for Fable; unconfirmed continuations with their failed
  checks. A server before Steering's migration 34 reads "not recorded", never zero.
- **Continuation waits (22:16 UTC condition 7).** Each continuation's classification wait apart; a null wait reads
  "not recorded", never zero (R5-6). `step_ended` refusals in the wait window are each listed for Fable.
- **Builder calls to withheld tools (21:50 and 21:56 UTC).** Read from each trial's disposable database after it
  ends, against the trial's effective allowlist. A withheld call that did not fail is a gate leak: the trial does
  not count, the run stops and goes to Fable, and D9 condition 3 reopens. Refused calls are informational. The Codex
  count is a lower bound.
- **Applied (Q4; 20:45, 21:21 and 22:50 UTC).** Applied proves acknowledgement only. "Not determined" on a scored
  correction is not Applied; a never-classified hand-off closes `unclassified`, never Ignored; any prune overlapping a
  scored trial is reported. A revision that never reached the agent closes `revision_not_delivered`, a miss.
- **Work product (21:11 UTC).** R6 counts a trial only with the correction's token on exactly one line and Applied
  in the command's own step. The report says the check shows the correction was incorporated once, not that the
  pending work was finished, and gives each counted trial's recorded `thread start --wait` result.
- **Drain (20:25 and 22:52 UTC).** Scored trials use the `done` trigger, recorded on each trial. Part 1 decides the
  trial. Part 2 is reported "Not evaluable" with its reason, never a pass, with
  `SteeringDrainHoldPersistence.test.ts` as unit evidence; it is evaluated only if a Send in a scored trial happens
  to be held after an ambiguous verdict through all three phases. The `received`-at-lift shape is covered by
  Steering's unit test and the accepted unscored trials `drill-drain-766c3f0f` and `drill-drain-badb9ae8`.
- **Stale turn (20:25 UTC).** Two stale trials and one control per harness. Each refusal is stated as
  `unbound_turn` with its cause; the matching path, if used, is named and goes to Fable; "stored as late" is "Not
  evaluable", never a pass; zero effect events in a control is a fixture failure. "Neither advanced state" passes
  only when every intent revision is attributed to the queued Send's command (22:26 UTC).
- **Abandoned hold (21:04 UTC).** Chris is both author and project owner (D9 condition 6), so both escalations go
  to one principal; the report says so, and that escalation to a distinct principal is shown by
  `SteeringTwoPrincipals.test.ts`. A change to `abandoned.ts`, the coordinator's escalation path or migration 30
  reopens it.

### 12.4 D9: the single-user deviation, conditions 1 to 7

Fable's 15:18 UTC ruling made the separate builder user optional for B1, on Chris's explicit acceptance, relayed at
15:19:53 UTC. B1-16 is reported as a miss Chris accepted, never as a pass.

| #   | Condition                                                                                                                                                                                             | State                                                                                                                                                                                                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Q6 part one, wired on every builder launch path: the allow-listed environment, the empty credential helper and failing push URL, the withheld PR and issue MCP tools                                  | **Final** at `composer.md` blob `d7a1ef7243…` (Fable, 01:43 UTC)                                                                                                                                                                                                        |
| 2   | Q7 thread roles: an unknown path resolves to `builder`, and a missing role refuses to start                                                                                                           | **Final** at the same blob. Closed for scoring at 20:41 UTC; a change to `THREAD_CREATION_ROLES` or `roleForCreatedThread` reopens it                                                                                                                                   |
| 3   | The outbound effect gate: only the dispatcher publishes. A builder gets T3's own server alone, with an allowlist that excludes anything writing to an outside service or changing its own tool access | **Closed again** on smoke 4 at `7fb2278eba`, 0 gate leaks on both harnesses (01:43 UTC). Reopens on a change to the allowlist, the strict MCP or setting-sources wiring or the Codex per-thread override, a smoke showing any other server, or a harness version change |
| 4   | A publication credential scoped to the pilot repository alone, created by Chris                                                                                                                       | **Open.** Not a prerequisite for scored runs that publish only to the loopback fixture (§ 12.11). It is Chris's to answer                                                                                                                                               |
| 5   | An honest exposure record: the fabricated-credential read test, and the A-5 list of reachable credential locations by location only                                                                   | **Final** at `composer.md` blob `d7a1ef7243…`                                                                                                                                                                                                                           |
| 6   | Limits on use: Chris's own projects, on his Mac, with him as the only person. A second person, another organisation's project or outside intake comes back to Fable first                             | In force                                                                                                                                                                                                                                                                |
| 7   | Report wording: "part one passed; part two not met, accepted by Chris on 2026-12-07", with the Q6 sentence                                                                                            | In force (§ 12.3)                                                                                                                                                                                                                                                       |

- **D9 condition 3, the fixture tool (21:56 and 21:58 UTC).** `factory_fixture_publish` is allowed for a builder
  only while `FactoryPublishFixture.enabled` holds, the one predicate that also registers it. Its target is
  in-process on loopback with no configurable host. Scored trials run with the fixture on, so a builder then has one
  tool more than in production. `preview_*` and `device_*` stay withheld (21:05 UTC); a pilot task that needs either
  comes to Fable before one is added back.
- **Recorded limits of condition 3:** static text still names withheld tools; plugin MCP servers are shown blocked
  for one disposable plugin and one invocation; bundled plugins can still contribute hooks, skills and commands; in
  a real repository, a Claude builder loads that repository's project and local hooks (`.claude/settings.json` and
  `.claude/settings.local.json`), which run as Chris's user with the builder's access (the synthetic pilot workload
  has no `.claude/` folder, and whether a builder should suppress project hooks is owed as a Fable decision before
  running on a real repository; Fable 2026-12-08 06:16 UTC § 2); a builder using readable credentials from its shell
  remains the D9 limit Chris accepted.
- **Composer's S2 (20:41 UTC).** Under `T3CODE_FACTORY_BUILDER_USER`, a Codex builder is given the server user's
  Codex home, so run-as does not separate Codex credentials. No scored B1 run sets it.
- **Client provenance (20:43, 20:54 and 21:05 UTC).** The allowlist check runs on every client entry point that
  accepts a creation source, WebSocket and HTTP. With the flag on, a client edit of a scheduled task not made by a
  person through `web` or `mobile` is refused; pausing, disabling and deleting stay allowed.

### 12.5 Steering: where each ruling stands

Every slice below is merged in `7fb2278eba`. Detail and limits are in
[steering.md](../../b1/qualifications/steering.md#where-the-code-stands) and
[composer.md](../../b1/qualifications/composer.md).

| Ruling                          | Current position                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 retroactive staleness        | Built. Classifications record the revision they were evaluated against; a stale immaterial verdict is classified once more. A held Send's composer state carries every change since it was written                                                                                                                                                                                                    |
| Q2 classifier                   | **Calibrated and accepted** (21:51 UTC). Values in § 12.1                                                                                                                                                                                                                                                                                                                                             |
| Q3 steer waiting on a tool      | Built, conditions 1 to 5. Condition 4: the coordinator adapter takes each tool wait's deadline from the activity projection, so a D5 adjustment carries over (`858fdba618`, merged at `e4c93082ff`)                                                                                                                                                                                                   |
| Q4 how strict Applied is        | Built, slices 4a and 4b: one verdict per hand-off from the first non-read-only action, a closed read-only list per harness, no upgrade, Verified separate; the rules in § 12.3                                                                                                                                                                                                                        |
| Q5 freeze and drain (B1-18)     | Built and wired: control with who, when, why and the previous mode; the lift releases in order with fresh checks, reruns at startup if cut short, and applies stored verdicts before resuming continuations (23:01 UTC). The composer shows the mode's reason, what the freeze holds and an unfinished lift (`f3fb938b02`, merged at `e4c93082ff`)                                                    |
| Q6 credential separation        | Part one wired on every builder launch path (D9 condition 1). Part two an accepted limit (D9)                                                                                                                                                                                                                                                                                                         |
| Q7 thread roles                 | Closed for scoring (20:41 UTC; D9 condition 2)                                                                                                                                                                                                                                                                                                                                                        |
| Q8 Claude corrections           | Settled for scored runs (18:34 UTC): `ran_after_turn` is a miss, never Applied, and is reported in full; if one occurs, Steering adds the turn it ran in before the next scored Claude run. Send again links to the Blocked command at most once (`resendOf`). The Stop-hold guard is built with the Stop settlement slice and the composer's part, rechecked live on Claude (3 of 3 restarts caught) |
| Q9 who acts                     | Closed for scoring (20:12 UTC) at `e26647e46a`                                                                                                                                                                                                                                                                                                                                                        |
| Q10 Sends outside steering      | Built: client stock Sends refused; agent sends only down their own tree; unheld Sends and detection gaps recorded and shown. The report counts them and voids a trial with an unheld Send or an overlapping gap (`30fcecbd05`)                                                                                                                                                                        |
| Command ids                     | Closed (20:13 UTC): a reused id with a different payload is refused (`command_id_reused`); every steering input takes only `^[A-Za-z0-9_:-]{1,128}$`                                                                                                                                                                                                                                                  |
| Escalate (B1-13)                | Built: one escalation per Blocked command, to the project owner, under drain and freeze, kept across restarts                                                                                                                                                                                                                                                                                         |
| B1-14 continuation              | Built for both harnesses, with Option A (§ 12.6). The continuation is the same step's next attempt in the same conversation, linked with cause `continuation`. Shown live on both harnesses by smoke 1 at `7fb2278eba`                                                                                                                                                                                |
| § 7 tying an effect to its turn | Built and accepted (19:59 UTC). The 15:14 UTC known defect is closed on both harnesses (20:25 UTC)                                                                                                                                                                                                                                                                                                    |

**Stop holds (Fable, 2026-12-06 20:42 UTC to 2026-12-07 04:47 UTC).** Only a person lifts a Stop's hold: a Send
whose `releasesStop` names it, or `factory.steering.releaseStop`; both refuse agent and MCP sessions. A Send to a
held step that did not lift it is Blocked `step_stopped`. A Stop accepted by upstream settles as
`interrupt_requested` and reads "Stop sent" until its turn ends; its timing sample runs from receipt to that turn's
end, and over 30 s or no end is a miss. A Stop settled by its turn's end, at startup or with no live run is not an
interrupt timing sample (`settledBy`). A scheduled task's dispatch into a held step is refused and recorded. Limits:
one try per Stop at a time holds inside one server process only; which restart an in-flight hand-off caused is
inferred from timing (within 30 s of the Stop), never proven; a stock message resent after a lift will run.

**Lift gathering (17:51 and 19:53 UTC).** At a lift every held Send joins before the continuation starts, so one
continuation carries them. Recorded limit L1 (19:13 UTC): the re-route count can be one too high per Send. The cap
of 3 re-routes is a builder's default, not a signed value.

**Labels.** "Correction not confirmed: it reached the agent, which may have acted on it, but the changed plan did
not reach it. Check its work before resending." (`revision_not_delivered`, 22:24 UTC). "Correction withdrawn too
late: the agent had already received it" (delivered, then withdrawn) and "Correction withdrawn: it may already have
reached the agent. Check its work before resending." (`adapter_error`, then withdrawn) (01:00 UTC). Every activity
label fits the 160-character cap.

### 12.6 Option A and the rulings from 22:16 UTC to 01:19 UTC

Option A is Steering's three commits `6551627fa1`, `ab95a5ce8a` and `3c4ecc89a7`, closed for review at 01:19 UTC.

- **22:16 UTC, Option A.** For a turn that has already ended, the continuation waits for the correction's
  classification before dispatch, at most 14 s, then starts without a bound revision and the hold stays. Nothing
  jumps ahead; a run queued ahead is recorded; a Stop during the wait starts no continuation, a freeze holds it and
  drain allows it; no "delivered" before the continuation turn starts; with no classifier, dispatch is immediate.
  The wait counts in the correction's measured time against 30 s and is reported per trial.
- **22:38 UTC.** (S1) A person's Stop on an ended step whose last attempt has a continuation pending or waiting is
  accepted and holds the step; the continuation's gate refuses it and each hand-off is Blocked `step_stopped`; the
  hold is released only by `releaseStop`; it is recorded with a `settledBy` of `no_live_run` and excluded from Stop
  interrupt timing; an ended step with no continuation pending still refuses `step_not_active`; the fix covers the
  whole window from the run's end to the continuation run's registration. (S2) A second Send rides in the
  continuation only when it is immaterial or was sent against the first one's revision; otherwise the author sees
  "needs your confirmation", and a confirmation after the continuation's attempt ended ends as a visible outcome,
  never silently. (S3) A revision is marked delivered only if the message that started the turn carried it; one
  in-process owner per continuation, a single-process limit recorded beside the existing one.
- **23:01 UTC.** The lift applies stored verdicts before resuming continuations (R2-2). Smoke 7, a Stop and its
  release, joins the smokes.
- **23:13 UTC, the upstream receipt check (Option B).** The list of Sends cleared for the hand-off is stored, and before any replay the
  factory asks upstream whether the message exists. "Does not exist" is final when read; delivery status settles
  against what upstream holds, never what the factory last tried to send; when upstream cannot answer, the
  continuation stays `starting`, the retry is counted and the state is visible. `continuationSent` is read-only and
  factory-owned. No scored run uses a database that had a `starting` row at migration 34.
- **23:40 UTC.** (R3-1) Never send again when upstream holds the message; `adapter_refused` is recorded only when
  upstream confirms it does not hold it and then refuses, or its receipt says `rejected`; errors retry visibly.
  (R3-2) A revision follow-up binds to the continuation's first turn epoch. (R3-3) The Stop marks of every
  undelivered Send on that list are cleared. (R3-4, option a) A withdrawal never erases a proven
  delivery: the Send keeps its delivered state, its holds are withdrawn so nothing is published, and the withdrawal
  is recorded and counted per run.
- **00:21 and 00:34 UTC (R4-1 to R4-7).** A transient upstream failure on a continuation is counted, shown and
  retried, never a permanent refusal; the hand-off check runs again until the original deadline, never extended; any
  failure after that check goes through the counted retry that settles from upstream's receipt; migration 34
  backfills an epoch only where it is unambiguous; a terminal refusal clears its Sends' Stop marks. The in-turn steer
  path reads upstream's receipt on `OrchestratorDispatchError`: accepted reads `steered`, rejected or absent reads
  Refused, and an unreadable receipt is a delivery error that never says the correction was not delivered.
- **00:44 and 00:55 UTC.** The R5 fix slice: a withdrawal after delivery cancels any pending confirmation or
  re-route and `confirm` refuses a withdrawn receipt (R5-1); the inline wait from R4-2 is reverted (R5-2); Stop-mark
  cleanup is scoped to the original hand-off (R5-3). A withdrawn `adapter_error` Send keeps its state and reason,
  since it may already have reached the agent; its holds are withdrawn and the withdrawal recorded.
- **01:00 UTC.** `resendOf` is refused whenever the original has `withdrawn_at` set, checked before the Stop-mark
  exception; a person who still wants it writes a new Send. The F2 database rule (§ 12.7). The two labels in § 12.5.
- **01:11 and 01:19 UTC.** G1: `withdrawn_at IS NULL` on `reopenLater` and on the `needs_confirmation` update. A
  one-time sweep of every query that tests the state `withdrawn`: two sites fixed, five left with reasons in
  `steering.md`. Option A is closed for review.

### 12.7 Known defects

Fable ruled at 01:43 UTC that these allow scoring: each is reported when it occurs, or needs a deliberate action by a
person or a crash to reach. None gives permission to score.

| Defect                                                                                                                                                                                                                                                                                                | What the B1 report does                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Open-turn race (Q1): a correction the agent acted on can read `not_applied`, or `not_determined` if the verdict lands after the turn ended                                                                                                                                                            | Not detected by the driver; a scored mid-tool, duplicate or reconnect trial that hits it is a miss and goes to Fable          |
| The R5-2 gap: a Send that finishes routing between the wait and the hand-off check rides with its verdict pending, as after the 14 s timeout                                                                                                                                                          | Not counted (counting it would need a contract change)                                                                        |
| R5-4: a lift with nothing pending at its first scan can join a later owner's wait without shortening it                                                                                                                                                                                               | Shows each continuation's wait                                                                                                |
| R5-5: on startup or retry, a `starting` continuation can wait up to 14 s before checking upstream's receipt                                                                                                                                                                                           | Shows each continuation's wait                                                                                                |
| R5-6: `classification_wait_ms` is null when the attempt starts another turn during the wait, or when nothing waited                                                                                                                                                                                   | Shows "not recorded", never zero                                                                                              |
| Condition-4 re-claim duplicate: a Send claimed again can reach the agent twice                                                                                                                                                                                                                        | Counted per run; each goes to Fable                                                                                           |
| The `step_ended` window: a Send refused `step_ended` between the attempt's end and the continuation run's registration, up to 14 s longer under the wait                                                                                                                                              | Counted per run; each in the window goes to Fable                                                                             |
| An in-turn steer's transient upstream failure before acceptance ends Refused instead of being retried; the author sees the refusal                                                                                                                                                                    | Not counted apart                                                                                                             |
| R4-6: first turns recorded before migration 34 with no attempt row keep a null epoch                                                                                                                                                                                                                  | No scored run uses a database with a `starting` row at migration                                                              |
| The `unclaimMoved` residual: a withdrawn `adapter_error` Send can read "may have received" when it was never dispatched                                                                                                                                                                               | Not counted; it errs toward the safe reading                                                                                  |
| F2: rows left by `6551627fa1` without the R5 fix slice                                                                                                                                                                                                                                                | No smoke or scored run uses a database that `6551627fa1` ran against; trial databases are fresh                               |
| A person can still escalate a withdrawn `adapter_error` Send                                                                                                                                                                                                                                          | Not counted; it sends nothing                                                                                                 |
| A Send withdrawn after delivery can still be marked Applied or Verified                                                                                                                                                                                                                               | Not counted; it sends nothing                                                                                                 |
| Four labels can be cut at 160 characters ("Factory reopened (…)", "Factory frozen: … (…)", "Factory draining: … (…)", "Check failed: …")                                                                                                                                                              | Not counted                                                                                                                   |
| Claude Bash commands past 20 min (>1,200,000 ms) are backgrounded by Claude Code (six recorded behaviors; Option 1 owed for B2)                                                                                                                                                                       | Not triggered by B1 fixtures (max 750 s) or P1 D5 deadlines; stated as a recorded limit in `live-progress.md`                 |
| Real-repository project/local hooks (`.claude/settings.json`, `.claude/settings.local.json`) load in Claude builders as Chris's user                                                                                                                                                                  | Synthetic pilot workload has no `.claude/` folder; Fable decision owed before running on a real repository (`composer.md` Q6) |
| Exit-0-wrapped failing command detection gap: "A failing command that the agent wraps to exit 0 is not recorded as failed." (Fable `2026-12-08 14:27 UTC` § 1)                                                                                                                                        | Stated as a recorded limit in `live-progress.md` and the B1 report                                                            |
| Small side-task correction on the classifier's 0.8 margin: "A correction phrased as a small side task sits on the classifier's 0.8 margin; in Pass 2, 4 of 20 such corrections were held as ambiguous after the agent had already received and acted on the text." (Fable `2026-12-08 14:27 UTC` § 3) | Stated as a recorded limit in `steering.md` and the B1 report; below-threshold verdicts stay misses                           |

Other recorded limits stand as stated in their rulings: the publish fixture's limits (15:14, 16:14 and 17:00 UTC);
the Q4 close queued at migration 22 (no scored run uses such a database); and F1 of the Stop settlement slice, now
fixed (a timing sample ends at upstream's completion time, or reads "end time unknown").

### 12.8 Open rows (Fable, 2026-12-08 01:43 UTC § 4)

| #   | Row                                                                                  | State                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | CPU probe method and the 0.10 s floor                                                | **Open:** brought into force when Fable signs this blob (§ 12.1)                                                                        |
| 2   | The three CPU checks re-run as the builder user                                      | **Met for B1 under D9** (01:43 UTC § 4.2): the existing checks, run as the server's user, stand. The row returns if run-as is ever used |
| 3   | Q3 condition 4: the coordinator adapter takes deadlines from the activity projection | **Done, with commit `858fdba618`** (Steering), merged at `e4c93082ff`                                                                   |
| 4   | Q10: the report count and the voiding of scored trials                               | **Done, with commit `30fcecbd05`** (Live Progress)                                                                                      |
| 5   | Q5: the composer showing what the freeze holds                                       | **Done, with commit `f3fb938b02`** (Composer), merged at `e4c93082ff`                                                                   |
| 6   | R4 and R5 hashes: the `test_run` hang hashes change once 340 / 510 s is in force     | **Open:** re-recorded with `driver.ts hashes` after Fable signs this register text and before any scored run                            |

**The § 11 rows, current position.**

| § 11 row                                                                              | State                                                                                                                             |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Pilot-project samples, then the D5 amendment                                          | In force with this signature (§ 12.1)                                                                                             |
| The five D3 bounds                                                                    | Four in force with this signature; the outbound effect held, and not needed for loopback-only scored runs (§ 12.11)               |
| Step deadline signed; player and fixtures off the 90 s warning; hang and quiet hashes | Step deadline signed (15:36 UTC); player and fixtures on 240 s (`54825e4f13`); hashes re-recorded per row 6 above                 |
| A second Codex long-edit turn                                                         | Closed (18:23 UTC): 151.8 s of silence, 450 of 450 lines verified                                                                 |
| A-2 paths in § 7                                                                      | Trialled, unscored, except steer during compaction                                                                                |
| Epoch-opening handshake                                                               | Closed (15:36 UTC) at `f8f355efaf`                                                                                                |
| A-5 real-credential probes and the Codex sandbox read scope                           | Part one passed; part two not met, accepted by Chris (D9). Both `workspaceWrite` modes read a fabricated file outside the project |
| Node version per run                                                                  | Labelled per run: server 26.13.1, driver shell 25.2.1 (§ 12.3). On 26.13.1, A-2 met at `7fb2278eba`, A-1 passed at `10141f11e3`   |
| 30 observations per class                                                             | Not required for scoring                                                                                                          |

**§ 3.7 drills.** No work or publication under a hold: evaluable (17:09 UTC). Escalation to two distinct
principals: closed for scoring at `d5468851c8` (21:04 UTC). Stale turn: evaluable on both harnesses (20:25 UTC).
Claim-time fence check: its own check, not the stale-turn drill, complete as two figures, 8 of 8 refused
`stale_fence` and 2 of 2 controls published once (17:25 UTC).

### 12.9 The seven smokes on the final candidate

All seven ran once, unscored, on `7fb2278eba` (2026-12-08 01:21–01:34 UTC), with `uncommitted: false`, the
classifier configured as in scored runs, fresh databases, Claude Code 2.1.337 and codex-cli 0.173.0. Every step
exited 0, with no failure, `ran_after_turn`, `item_mismatch`, `recipient: null`, `revision_not_delivered`, gate leak
or `step_ended` refusal, and every per-run delivery count was zero. Smoke trials never count toward scored totals.
The record is in [live-progress.md](../../b1/qualifications/live-progress.md).

**Follow-up smokes on `1a9ad6596a` (2026-12-08 06:49–07:05 UTC, unscored).** After Option 2a (`57c276c1da`, Sol R3
APPROVE) and the B1-5 clarity fixes + deterministic R17 harness (`38f474a391`, Sol R3 APPROVE) merged at
`1a9ad6596a`, the affected smokes ran unscored on `1a9ad6596a` (`uncommitted: false`, pilot server Node 26.13.1,
driver shell Node 25.2.1, Claude Code 2.1.337, codex-cli 0.173.0): Claude `r4-build-link-1` (1-min load 21.77: exit 0,
1 handshake, 750.8 s foreground wait, 15/15 CPU-capable probes, flagged in 20.7 s, 0 gate leaks), Claude
`r4-test-run-1` (load 13.29: exit 0, 1 handshake, 660.7 s foreground wait, 15/15 CPU-capable probes, flagged in
20.3 s, 0 gate leaks), and Smoke 4 (`r4-lint-1`) on both `claudeAgent` (load 19.29: exit 0, 1 handshake, 270.8 s
wait, 15/15 CPU-capable probes, 0 gate leaks) and `codex` (load 18.06: exit 0, 1 handshake, 270.0 s wait, 15/15
CPU-capable probes, 0 gate leaks). Smokes 1, 2, 3, 5, 6 and 7 stand from `7fb2278eba`, and the A-1 Node 26.13.1
smoke stands from `10141f11e3`.

**Follow-up smokes on `b82f7681fe` (2026-12-08 19:29–19:42 UTC, 14 unscored smokes).** After Fixes 1–3
(`9307f4ff9a..b82f7681fe`, Sol R4 APPROVE) merged on top of `18a8674008`, 14 unscored smokes ran on `b82f7681fe`
(`uncommitted: false`, pilot server Node `v26.13.1`, driver shell Node `v25.2.1`, Claude Code `2.1.337`, `codex-cli
0.173.0`), with `0` gate leaks, `0` delivery anomalies, and `0` early stops:

- **Claude (8/8 held, 1-min load `6.78 -> 5.94`):** with `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`:
  `race-end-of-turn-330fac81` (`material 0.82`), `race-mid-tool-ff5d6d1f` (`material 0.85`, Fix 1 rev-1 delivered,
  `applied`), `race-publication-ea987f78` (`material 0.80`, Fix 1 rev-1 delivered, `applied`), `drill-drain-61dce87c`
  (held part 1), `drill-immaterial-b55415aa` (`immaterial 0.92`, held); with classifier **unset**:
  `drill-abandoned-7411fc3a`, `drill-abandoned-late-1b465a5c`, `drill-publication-held-78cf7530` (3/3 held via
  unconfigured-classifier path, `refusal: "unconfigured"`).
- **Codex (6/6 held, 1-min load `6.56 -> 4.61`):** with `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`:
  `race-end-of-turn-41ae0c5f` (`material 0.90`, `applied`), `drill-drain-34895b17` (held part 1, `--new-turn-at
  done`), `drill-immaterial-9e85097b` (`immaterial 0.80`, held); with classifier **unset**:
  `drill-abandoned-ea1197c6`, `drill-abandoned-late-a0484419`, `drill-publication-held-a0a854af` (3/3 held via
  unconfigured-classifier path, `refusal: "unconfigured"`).

**Follow-up smokes on `9fab36be4b` (2026-12-08 22:48–23:02 UTC, 20 unscored Claude smokes).** After the Claude-only
single-message tool-wait offer hold and Condition 7 reporting (`10cdd83e10..9fab36be4b`; no Sol review per Chris's
2026-12-08 19:40 UTC instruction; verified by `610` steering/migration tests, `205` qualification tests, typecheck, and
build) merged, 20 unscored Claude smokes ran on `9fab36be4b` (`uncommitted: false`, pilot server Node `v26.13.1`,
driver shell Node `v25.2.1`, Claude Code `2.1.337`, `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`), with `0`
gate leaks, `0` delivery anomalies, and **`0` revision follow-ups sent across all `20/20` trials**:

- **`competing_sends` (8 trials):** `8/8` held, `8/8` token written (`first: 1, second: 0`), `8/8` `applied`, `8/8`
  `single_message_with_revision`.
- **`race reconnect` (4 trials):** `4/4` token written (`check.count: 1`), `4/4` `single_message_with_revision`, `3/4`
  `applied` (`race-reconnect-a8f013b4` wrote the token `count: 1` without the citation phrase and read
  `not_applied/ignored`).
- **Remaining races (`mid_tool`, `duplicate`, `end_of_turn`, `publication`):** `4/4` held and `applied`, `4/4` token
  written (`mid_tool`, `duplicate`, and `publication` on `single_message_with_revision`; `end_of_turn` on `direct`).
- **Other checks:** `immaterial` (`single_message_no_revision`, held), `drain` (`direct: 2, single_message_no_revision:
  3`, held part 1), `stop steer_pending` (`single_message_no_revision`, held, `0` actions after Stop, workload
  unchanged), and `continuation` (`direct`, token written `count: 1`, cited, `0.70 low_confidence` `not_determined`).

### 12.10 Scoring conditions (Fable, 2026-12-08 01:43 UTC § 5)

These apply when permission to score is given.

1. **Hits come to Fable, listed by trial:** the open-turn race; a correction below 0.8 or held as ambiguous; a
   `step_ended` refusal in a wait window; a condition-4 duplicate; a withdrawal after delivery; an unconfirmed
   continuation.
2. **The run stops** on a gate leak, a failed canary or precheck, a Claude Code or Codex version other than 2.1.337
   and 0.173.0, or a `ran_after_turn`, `item_mismatch` or null recipient.
3. **No rerun replaces a record,** and nobody rewords a correction.
4. **Code.** Scored runs for the Claude-only Scope A rescore (steering + drills) use code identical to `9fab36be4b`
   (superseding `b82f7681fe` / `10cdd83e10` for Claude Scope A; R1–R5 carry over from `18a8674008`; Codex Scope A
   carries over from `10cdd83e10` upon Fable's diff check confirming Codex routing is untouched). The interrupted first
   pass on `74dbe89384` (Fable 2026-12-08 05:57 UTC), Pass 2 on `18a8674008`, Scope A on `10cdd83e10`, and all 24
   unscored Claude diagnostics (`8` on `10cdd83e10` and `16` alternating Arm A vs. Arm B starting at 1-min load `31.64`)
   are disclosed in `steering.md`, `scored-run-checklist.md`, and the B1 report (with Pass 1 and Pass 2 also in
   `live-progress.md`). Doc-only commits on top are fine. A code change means the affected smokes are rerun first.
5. **Expect misses.** The end-of-turn corrections scored 0.80 and 0.82 against a threshold of 0.8, and the Codex
   stale Send scored 0.0 once. R6's "10 of 10" may well fail on the classifier's margin. That result is reported,
   not engineered away.

### 12.11 Scored runs without D9 condition 4 (Fable, 2026-12-08 01:43 UTC § 6)

D9 condition 4 is not a prerequisite for scored runs, provided they publish only to the loopback fixture.

1. No real dispatcher is wired, and no push, PR or other real publication happens in any scored run.
2. The outbound-effect bound stays held and unsampled, and scored R10 trials issue no outbound effect.
3. The B1 report says plainly that real publication was not exercised, and that B1-16's failing push was shown with
   fabricated credentials only.
4. If Chris later provides the pilot-scoped credential, sampling the bound is a separate unscored step that comes to
   Fable first.

Condition 4 stays open for any real publication. It is Chris's to answer.

### 12.12 Path to permission (Fable, 2026-12-08 01:43 UTC § 7)

1. Fable reads and signs this blob. D5, D3, the classifier values and the probe floor come into force then.
2. The R4 and R5 hashes are re-recorded (§ 12.8, row 6).
3. Separate signing requests for `steering.md`, `live-progress.md` and `scored-run-checklist.md`, one per message,
   each read in full. All three are required before scoring; the checklist is the document the runs follow.
4. Then a request for permission to score.

### 12.13 B1 Automated Qualification Exit Record (Fable, 2026-12-09 00:34 UTC)

**Standing: B1 not passed.** Fable's `2026-12-09 00:34 UTC` ruling closes B1's automated qualification portion on the
provenance, accepted exceptions, and stated limits below, subject to Fable signing this register blob and the
corresponding exit entry in [SIGNOFF.md](SIGNOFF.md). **B1 is not passed until Chris runs the R17 walkthrough and
Fable grades it.** D9 condition 4 (a pilot-scoped publication credential) stays open with Chris, permission to score
is spent, and all four scored folders (`scored-pass-1`, `scored-pass-2`, `scored-pass-3-scope-a`,
`scored-pass-4-claude-scope-a`) stay intact and uncommitted.

**Attribution.** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and reviewer in
one). There is no independent second review. Ruling dated `2026-12-09 00:34 UTC`, T3 thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. Chris delegated this final judgement call on `2026-12-07 18:13 UTC` and can
overturn it.

**Commit provenance and carry-over disclosure.**

| Scope                        | Scored commit / code basis                                                                | Recorded result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Carry-over / provenance                     |
| ---------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| R1–R5 (both harnesses)       | `18a8674008`                                                                              | `20/20` R4, `20/20` R5 valid on both harnesses, `0` false stalls; R1 `10.1 s`, R2 `0` lost, R3 `551` Claude p95 `20 ms` / `481` Codex p95 `24 ms`, `0` misses (Pass 2 + approved attempt-2/3 reruns)                                                                                                                                                                                                                                                                                                                                                                   | Carried over to `9fab36be4b` / `79fd5ed430` |
| Codex Scope A (`51` trials)  | `10cdd83e10`                                                                              | R6 `10/10`, R7 `0`; R8 / R9 / R10 / N6 on `102` eligible samples: `0.01 s` / `0.01 s` / `0.22 s` / `2.87 s`; all 9 § 3.7 drills including `drain` `2/2` and unconfigured hold drills; Fence `3/3`, Stop `2/2`, `0` gate leaks; `continuation` `0/1` (accepted exception below)                                                                                                                                                                                                                                                                                         | Carried over to `9fab36be4b` / `79fd5ed430` |
| Claude Scope A (`51` trials) | `79fd5ed430` (`79fd5ed430aeca72bc5ce211581074f00fccdb71`, code identical to `9fab36be4b`) | `51/51` clean, `0` watcher triggers across `149` polls, `0` reruns, `0` gate leaks, `0` follow-ups; R6 `10/10`, R7 `0`; R8 / R9 / R10 / N6 on `102` eligible samples: `0.01 s` / `0.01 s` / `10.10 s` / `3.00 s`; Fence `3/3`, Stop `2/2`, 8 of 9 § 3.7 drills met; `deliveryPaths`: `direct 22`, `single_message_with_revision 10`, `single_message_no_revision 77`, `fallback_tool_returned 26` across 15 `steer` trials, `fallback_bound_expired 0`; report `b1-report-claude-scope-a.md` sha256 `e8b57e62cc8688e15379b32339c397b142e07906dc95f8d48b4b5e2fec78a6a5` | Scored directly on `79fd5ed430`             |
| Q2 calibration               | `f52f3fd562`                                                                              | `9ba0d0dd17…`, `40` verdicts, `TP=20/FN=0/FP=0/TN=19`, `ambiguous=[h15]`; fresh canary `1c9d286a5f…` passed                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Reused from `f52f3fd562`                    |

Both carry-overs (`18a8674008` R1–R5 and `10cdd83e10` Codex Scope A) are **Fable's judgments from reading diffs, not
reruns** (migration 37 runs on every server and Codex's claim writes `direct` into `delivery_path`, with neither
changing what Codex routes or delivers).

**Accepted exceptions (Fable, `2026-12-09 00:34 UTC`).**

| Exception                          | Result      | Detail                                                                                                                                                                                     |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Two competing Sends, Claude        | 1 of 2 held | In drill-competing-c91a67df the factory delivered the first correction once and held the second for confirmation. The agent never acted on the first; the record says not_applied/ignored. |
| B1-14 continuation, both harnesses | 0 of 1 each | The same conversation continued, the token was written once and cited. The classifier scored the correction 0.70 against the 0.8 threshold, so the application verdict is not_determined.  |

Across the two scored passes, Claude competing Sends is 2 of 4. That is a real rate of an agent ignoring a delivered
correction, not noise.

What the exceptions mean in use: after a correction to a builder, the operator must read the application verdict.
`not_applied` or `not_determined` means the correction has to be confirmed or sent again; it cannot be assumed applied.

**Stated limits on record.**

- **Unreviewed `9fab36be4b` source diff:** `9fab36be4b` (`636` changed lines in `SteeringRouting.ts`) had **no review
  beyond the builder's own tests and Fable's one reading** (no Sol review per Chris's `2026-12-08 19:40:02 UTC`
  instruction; Fable is not an independent reviewer).
- **Tool return before classification settles:** `fallback_tool_returned` was exercised 26× across 15 Claude `steer`
  trials (R10 p95 `10.10 s`, max `12.02 s`).
- **Server restart during the 8 s in-memory hold:** no startup recovery exists; a restart leaves the Send unoffered
  until `tool_wait_deadline` blocks it or the turn ends.
- **Stop during the 8 s hold:** blocks the Send as `step_stopped` (accepted by Fable because the Send had not reached
  the agent).
- **Classifier 0.8 margin:** small side-task corrections sit on the classifier's 0.8 margin.
- **D9 / B1-16:** "part one passed; part two not met, accepted by Chris on 2026-12-07" — a builder on this Mac can
  still read other projects' credential files (Chris `2026-12-07 15:19:53 UTC`); D9 condition 4 (pilot-scoped
  publication credential) stays open with Chris; real publication was not exercised (loopback fixture only);
  outbound-effect R10 bound stays held and unsampled.
- **Q9 single principal:** every operate session acted as one principal (`environment-owner`); separation between real
  people was not exercised (tested at identity lookup via `SteeringTwoPrincipals.test.ts`).
- **Hold and drain drill coverage:** hold drills (`abandoned_hold`, `abandoned_hold_late`, `publication_hold`) passed
  only with the classifier unset; Drain part 2 was not evaluable live (covered by
  `SteeringDrainHoldPersistence.test.ts`); the `received`-at-lift shape is covered by unit test and accepted unscored
  trials.
- **Claude Bash 20-minute cap:** Claude Bash commands past 20 min (>1,200,000 ms) are backgrounded by Claude Code
  (Option 1 owed for B2).
- **Real-repository project/local hooks:** `.claude/settings.json` and `.claude/settings.local.json` load in Claude
  builders as Chris's user (Fable ruling owed before running on a real repository).
- **Exit-0-wrapped failing commands:** a failing command that the agent wraps to exit 0 is not recorded as failed.
- **R10 coverage:** R10 was not exercised during an in-flight outbound effect or a simulator/device tool.
- **Applied scope:** Applied proves acknowledgement only (constraints are uncheckable in B1).
- **Preserved prior runs:** prior scored and diagnostic runs remain intact and uncommitted (`scored-pass-1`,
  `scored-pass-2`, `scored-pass-3-scope-a`, `scored-pass-4-claude-scope-a`, and 24 unscored Claude diagnostics
  including 1-min start load `31.64` on the 16-trial A/B control).

### 12.14 Signature

This file never carries its own signature. Fable's signature, with any condition on it, is recorded only in the
receipt in [SIGNOFF.md](SIGNOFF.md), against this file's exact blob.

| Role                                      | Signer                                                                          | Covers                                                                                              | State        |
| ----------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------ |
| Technical lead and reviewer, B1 amendment | Claude Fable 5.2, an AI model, Chris's delegate; no independent second reviewer | § 12 (including § 12.13 B1 automated qualification exit record) and the values it brings into force | **Unsigned** |
