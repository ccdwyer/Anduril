# A-11 · Frozen targets and definitions (proposed, unsigned)

**Status: proposed.** Nothing in this document is frozen until the technical lead and the reviewer
both sign the [signoff packet](SIGNOFF.md). **The A gate is not opened. No scored qualification run
or scored test was run for this document.** A-1 to A-10 are exploratory and unscored; they inform the
values below and are not results.

**Version.** This closeout revision reads the evidence in `factory/integration` at `fcc9555558`. The first
version, `3135e64b82`, was approved by Sol as a proposal; that approval does not carry over to this revision,
which has its own review. The [signoff packet](SIGNOFF.md) binds the exact file content to be signed.

| Input               | Where                                                                                                                                | Standing                                                                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engineering plan    | `software-factory-engineering-plan.md`, revision 2, next to the repository (sha256 `3593441330daa3ed…2b42e`)                         | Agreed plan. Section numbers below refer to it.                                                                                                                                                                                                 |
| A-1 to A-5 runtime  | [../runtime/](../runtime/README.md), integrated in `a1dafda066`                                                                      | Integrated evidence, stock upstream pin `54702074a9`.                                                                                                                                                                                           |
| A-2 queue follow-up | [../runtime/A-2-steering.md](../runtime/A-2-steering.md), integrated in `b96137d768`                                                 | Integrated evidence. 12 queue trials at idle and at end of turn, both adapters, with user hooks and personal MCP servers excluded.                                                                                                              |
| A-6 to A-9 replay   | [../replay/](../replay/README.md) and `scripts/factory/baseline/replay/`, integrated in `594c745aa2`                                 | Integrated, but the values are **(provisional)**: fabricated fixtures, fewer than 30 observations, wall-clock timing, sanitization review pending.                                                                                              |
| A-10 transfer       | [../transfer/](../transfer/README.md), integrated in `1198bbe29f`                                                                    | Integrated evidence.                                                                                                                                                                                                                            |
| Contact ruling (S3) | T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, "Runner Contact Loss Semantics", Claude Fable 5.2, 2026-12-05 19:22 UTC            | **Decided** under Chris's delegation of this class of engineering judgment, implemented in the replay player and verified. Not a gate signature.                                                                                                |
| Fable's A-11 ruling | Same thread, 2026-12-05 19:42 UTC, on this register at `fcc9555558`                                                                  | **Decided** under the same delegation: D2 to D6 and D8 approved with conditions, the fixture deviation accepted, and the split between A signoff and later scoring. Written into the sections below. Not a gate signature.                      |
| A evidence change   | Replay builder, T3 thread "Factory Activity Replay Baselines" (`4c4c7fb1-91ab-4b9d-b399-47b7faf5aa33`), started 2026-12-05 19:38 UTC | **In progress, not read here.** Under Fable's ruling its live samples feed the D5 amendment before B1 scoring; they do not block A signoff. If it is integrated before the signatures, this register is re-bound and the packet reissued first. |

Status words used below:

- **Ratified:** a number the roadmap and plan both carry. A-11 freezes it unchanged.
- **New (plan):** a plan **(new)** item. A-11 freezes or replaces it.
- **Proposed (A-11):** a value or rule this document adds, because the plan asks A-11 to choose it.
- **(provisional)** marks a value from fabricated fixtures, fewer than 30 observations or wall-clock timing.
  It is integrated evidence, but not yet good enough to be scored against.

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
| N3  | Enough observations                          | 30 per wait class                                                                                                                                                                                                                                                                  | Freeze                                                                                                   | A-9 (provisional): every class below 30                                                                                       |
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
  approved it (replay review round 6). The player has no separate epoch-opening handshake event; that handshake
  is built in B1-3 ([§ 11](#11-outstanding-evidence)).

### 3.2 Action age and clock tolerance

- **Clock tolerance: 2 s.** Proposed (A-11) from the A-6 placeholder; approved by Fable as a cold-start value for B1
  (D4). An offset whose measurement uncertainty exceeds 2 s counts as unmeasured. Revisit at C1 entry with measured
  offsets from remote runners. Each current check-in measures the runner clock offset. When the latest measured offset is within ±2 s, action age is `now − observed_at` after
  correction. Otherwise, or with no measurement in the current epoch, the panel shows "age unknown" with the
  receive time.
- Durations with both ends at the coordinator use its monotonic clock. The A-8 and A-9 timings were wall clock;
  they may inform a value here but are never reported as a measured result.

### 3.3 Waits: warnings, deadlines and stuck

The warning rule is 2 × baseline p95 once a class has 30 observations (N3), and a conservative configured value
before that. No class has 30 observations, so every class below is cold start.

| Wait class                                                     | Input (provisional, A-9)                            | Proposed warning | Proposed deadline                                            | Why                                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ---------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Silence with no classified wait (`silence_before_file_change`) | live, n = 2, 53.2 s and 120.2 s; warn 90 s          | 240 s            | none                                                         | A healthy 120.2 s edit already crosses 90 s. 240 s is twice the largest live sample. A-9 advises no deadline for this class. |
| `build_link`                                                   | synthetic, n = 1, 150 s; warn 180 s, deadline 600 s | 180 s            | 600 s                                                        | Cold-start values, approved by Fable (D5). Adjusted by the rule below.                                                       |
| `test_run`                                                     | synthetic, n = 0; warn 45 s, deadline 60 s          | 45 s             | 60 s                                                         | As above.                                                                                                                    |
| `lint`                                                         | synthetic, n = 0; warn 60 s, deadline 120 s         | 60 s             | 120 s                                                        | As above.                                                                                                                    |
| Repeated-failure step (the `verify-build-loop` shape)          | fabricated fixture step deadline 90 s               | —                | Named and signed before the hang fixture hashes are recorded | Fable (D6): the fixture's 90 s is fabricated and is not frozen.                                                              |
| Any class not listed                                           | none                                                | 240 s            | none                                                         | Same as unclassified silence. A class without a deadline can show "Longer than usual" but never "Appears stuck".             |

- **Adjustment rule (D5, signed at A).** For each of `build_link`, `test_run` and `lint`, one live monotonic sample from the pilot
  project sets warning = max(proposed, 2 × largest live sample) and deadline = max(proposed, 3 × largest live
  sample). It is applied without discretion, in an amendment both signers sign before B1 scoring.
- **Longer than usual** is a warning only. It is never a stall and never a failure.
- **Appears stuck** needs a breached deadline plus either a probe that reports no progress, or the same failure
  signature **3 times** in a row. The count 3 is approved by Fable (D5). The failure-signature function is
  specified in the wait registry and covered by the fixture hashes. The A-6 fixtures and the replay player still
  use the 90 s warning; they move to the values above before the fixture hashes are recorded.
- **Probe.** Each class with a deadline names its probe in the wait registry (B1-4): for a process wait, whether
  the process is alive and its output or CPU time has grown since the last probe.

### 3.4 Controlled detectable hang and healthy quiet wait

Proposed (A-11); approved by Fable with the changes below (D6).

- **Controlled detectable hang.** A scripted fixture opens a wait of a named class with a preregistered deadline.
  The runner keeps checking in on its current epoch, so contact is never lost. The waited-on work then makes no
  progress: its probe reports no progress after the deadline, or the same failure signature repeats 3 times. The
  hang lasts at least deadline + 120 s. A dead worker is not a hang; it is the Contact lost case.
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

| Tool window                                                                                   | Bound                                             | Evidence                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outbound effect between `claimed` and `confirmed` or `ambiguous` (push, PR, build submission) | the dispatcher's effect timeout, not yet set      | 3.6                                                                                                                                                                       |
| Native compile and link (`build_link`)                                                        | 600 s cold-start deadline; not yet a signed bound | A-9 (provisional); A-10 Release simulator build                                                                                                                           |
| Dependency install (`pod install`, package manager install)                                   | not yet set; needs a live sample                  | A-10 fixture builds                                                                                                                                                       |
| Simulator or emulator boot and app install                                                    | not yet set; needs a live sample                  | A-10 Expo run reached a simulator launch                                                                                                                                  |
| Provider context compaction, Claude only                                                      | not yet set; needs a live sample                  | A-2: a native maintenance command queues follow-ups; compaction not forced. Codex declares steering during compaction, so it has no entry unless a trial shows it blocks. |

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
only block a later scored run are in [§ 11](#11-outstanding-evidence) instead. Gate evidence template from plan 3.8;
nothing below is signed.

| Gate item or done criterion                                  | Target                                                                                              | Result at `fcc9555558`                                                                                                                                                                                                                          | Samples    | Misses (each linked) | Trace or artifact                                            | Date       | Signed by |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------- | ------------------------------------------------------------ | ---------- | --------- |
| Gate: silence reproduced in the fork (A-8)                   | A trace with no PM-visible useful event                                                             | **Met.** 53.2 s and 120.2 s with no event, Claude, isolated stock runtime. Codex is not required here.                                                                                                                                          | 2          | —                    | [A-8](../replay/A-8-live-silence.md), `594c745aa2`           | 2026-12-05 | Pending   |
| Gate: four fixtures captured (A-6)                           | Quiet work, dead worker, hung worker and GUI interaction, each with the PM view at 15, 30 and 120 s | **Not met as captures; deviation accepted (D9).** All four exist as fabricated fixtures with PM views. Fable accepted the deviation; Chris sees it before the signatures.                                                                       | 0 captured | —                    | [A-6](../replay/A-6-fixtures.md), `594c745aa2`               | 2026-12-05 | Pending   |
| A-6: the long write silence and the 16-verify/17-build cycle | Authorized or sanitized traces                                                                      | **Not met as traces; deviation accepted (D9).** No private-branch trace was available. The write silence has the A-8 live capture; the 16/17 cycle is fabricated only.                                                                          | 0          | —                    | [A-6](../replay/A-6-fixtures.md)                             | 2026-12-05 | Pending   |
| A-6: second-person sanitization                              | A second person confirms no secret or customer data remains                                         | **Not met.** All six fixtures are fabricated, so the check is that no label came from a real project (Fable).                                                                                                                                   | —          | —                    | —                                                            | —          | Pending   |
| A-7: all A-6 traces replay                                   | Reconnect matches uninterrupted playback; a ten-minute-old buffered action shows as old             | **Met** at `fcc9555558`: `vp test run scripts/factory/baseline/replay/player.test.ts`, 7 of 7 passed, Node 25.2.1, 2026-12-05 19:44 UTC. Rerun if fixtures are added.                                                                           | 7 tests    | —                    | `scripts/factory/baseline/replay/player.test.ts`             | 2026-12-05 | Pending   |
| Gate: wait distributions or cold-start limits (A-9)          | p50 and p95 per class, or a cold-start limit                                                        | **Met with cold-start limits (provisional).** Every class is below 30 observations; wall clock.                                                                                                                                                 | 3          | —                    | [A-9](../replay/A-9-wait-distributions.md), `594c745aa2`     | 2026-12-05 | Pending   |
| Gate: deadlines preregistered before any scored run          | Signed deadlines                                                                                    | **Not met until signed.** The cold-start values and the D5 adjustment rule ([§ 3.3](#33-waits-warnings-deadlines-and-stuck)) are signed at A (Fable). Live samples and the amendment come before B1 scoring ([§ 11](#11-outstanding-evidence)). | —          | —                    | This document                                                | 2026-12-05 | Pending   |
| Gate: verifier transfer findings published (A-10)            | Every blocker classed, with counts                                                                  | **Met.** 11 smoke-path blockers: configuration 2, code change 6, project assumption 3.                                                                                                                                                          | 9 runs     | —                    | [../transfer/README.md](../transfer/README.md), `1198bbe29f` | 2026-12-05 | Pending   |
| A-1 to A-5 done criteria                                     | As in plan section 4                                                                                | **Met.** A-2 now also covers queue at idle and at end of turn (`b96137d768`).                                                                                                                                                                   | —          | —                    | [../runtime/](../runtime/README.md)                          | 2026-12-05 | Pending   |
| A-11: lead and reviewer sign; B1 re-estimated                | Both signatures; a B1 estimate                                                                      | **Not met.** B1 is re-estimated ([§ 8](#8-b1-re-estimate)); both signatures pending.                                                                                                                                                            | —          | —                    | [SIGNOFF.md](SIGNOFF.md)                                     | 2026-12-05 | Pending   |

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

- No scored run starts before both signatures in [§ 9](#9-decisions-and-signatures). The qualification run that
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
- A-6 to A-9 (provisional): no Codex replay run, no live build, test or install wait, and about 30 long-edit
  turns per adapter are still needed to reach N3.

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

Fable made no ruling on D7. Fable notes that the D6 quiet-suite condition adds wall-clock time to the qualification
runs; it falls inside the B1-19 and B1-20 range above.

**Proposal:** B1 runs **21 to 32 working days** for one engineer, ending between day 26 and day 37 instead of
day 15, with no change of scope. Chris accepts or changes this (D7).

## 9. Decisions and signatures

| #   | Decision                                                                                           | Proposal                                                       | Status                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Which events prove contact (replay S3)                                                             | [§ 3.1](#31-contact)                                           | **Decided** by Claude Fable 5.2 under Chris's delegation, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. Implemented and verified in `594c745aa2`. Not a gate signature. |
| D2  | Do the additional drills gate B1                                                                   | Yes, 2 of 2 per drill per harness                              | Approved with conditions by Fable (19:42 UTC); pending signature                                                                                                            |
| D3  | Non-interruptible tool list                                                                        | [§ 3.5](#35-non-interruptible-tool-list)                       | Approved with conditions by Fable (19:42 UTC); pending signature                                                                                                            |
| D4  | Clock tolerance                                                                                    | 2 s                                                            | Approved with conditions by Fable (19:42 UTC); pending signature                                                                                                            |
| D5  | Cold-start warnings, deadlines, repeat count and the adjustment rule                               | [§ 3.3](#33-waits-warnings-deadlines-and-stuck)                | Approved with conditions by Fable (19:42 UTC); pending signature. Live samples and the amendment come before B1 scoring.                                                    |
| D6  | Controlled hang, healthy quiet wait and suite composition                                          | [§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait) | Approved with conditions by Fable (19:42 UTC); pending signature                                                                                                            |
| D7  | B1 duration                                                                                        | 21 to 32 working days                                          | Pending, Chris                                                                                                                                                              |
| D8  | Receipt clock, offset preflight and hold escalation deadlines                                      | [§ 5](#5-measurement-recipe), [§ 3.7](#37-additional-drills)   | Approved with conditions by Fable (19:42 UTC); pending signature                                                                                                            |
| D9  | Fixture deviation: synthetic fixtures in place of the captured and private-branch traces A-6 names | Accept, with second-person sanitization still required         | **Accepted** by Fable on engineering grounds (19:42 UTC): the silence is reproduced live and B1 scoring uses live runs. Chris sees it before the signatures: pending.       |

| Signature      | Name    | Date    | Scope                                     |
| -------------- | ------- | ------- | ----------------------------------------- |
| Technical lead | Pending | Pending | [SIGNOFF.md](SIGNOFF.md), D2 to D6 and D8 |
| Reviewer       | Pending | Pending | [SIGNOFF.md](SIGNOFF.md), D2 to D6 and D8 |
| Chris          | Pending | Pending | D7, and acknowledging the D9 deviation    |

## 10. Provenance

Every input is now integrated in `factory/integration` at `fcc9555558`: runtime `a1dafda066` and `b96137d768`,
replay `594c745aa2`, transfer `1198bbe29f`. The replay files are the ones hashed in the first version of this
register (`3135e64b82`). A later evidence commit supersedes the rows that use it and requires a reissued packet.

## 11. Outstanding evidence

**A signoff.** Fable's prerequisites, then both signatures.

| Prerequisite                                                                                       | State                                                                  |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Revise the register: integration state, § 7 narrowed, Fable's conditions, signed cold-start values | This revision                                                          |
| Second-person A-6 sanitization review recorded                                                     | Open                                                                   |
| Replay tests run on the integrated commit, output recorded                                         | Done ([§ 4](#4-a-exit-reconciliation-gate-not-opened), A-7 row)        |
| Fixture deviation written into the gate rows; Chris sees it before the signatures                  | Written ([§ 4](#4-a-exit-reconciliation-gate-not-opened)); Chris: open |
| Technical lead and reviewer sign D2 to D6 and D8; Chris's line for D7                              | Open                                                                   |

**Before B1 scoring.** These do not block B1 start or the A gate.

| Item                                                                                                                                        | Blocks                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| One live monotonic sample per class with a deadline or a bound, then the D5 amendment signed by both                                        | Every scored run that uses those values                        |
| The dispatcher effect timeout and every other D3 bound, signed                                                                              | Excluding that window from R10                                 |
| The repeated-failure step deadline named and signed; fixtures and player moved off the 90 s warning; hang and quiet fixture hashes recorded | The run containing the R4 and R5 suites                        |
| Codex silence runs                                                                                                                          | The Codex scored run                                           |
| A-2 paths in [§ 7](#7-a-2-follow-up)                                                                                                        | The B1 tests named there                                       |
| Epoch-opening handshake                                                                                                                     | B1-3 tests                                                     |
| A-5 real-credential probes and the Codex sandbox read scope                                                                                 | B1-16                                                          |
| Node version recorded per run; on 26.13.1, A-1 and A-2 smoke runs first                                                                     | Every scored run                                               |
| 30 observations per class                                                                                                                   | Not required for scoring; only replaces cold-start values (N3) |
