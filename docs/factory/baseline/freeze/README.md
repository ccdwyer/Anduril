# A-11 · Frozen targets and definitions (proposed, unsigned)

**Status: proposed.** Nothing in this document is frozen until the technical lead and the reviewer
both sign in [§ 9](#9-decisions-and-signatures). **The A gate is not opened. No scored qualification run
or scored test was run for this document.** A-1 to A-10 are exploratory and unscored; they inform the
values below and are not results.

| Input               | Where                                                                                                                                                                                                    | Standing                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engineering plan    | `software-factory-engineering-plan.md`, revision 2, next to the repository (sha256 `3593441330daa3ed…2b42e`)                                                                                             | Agreed plan. Section numbers below refer to it.                                                                                                                                  |
| A-1 to A-5 runtime  | [../runtime/](../runtime/README.md), integrated in `a1dafda066`                                                                                                                                          | Integrated evidence, stock upstream pin `54702074a9`.                                                                                                                            |
| A-10 transfer       | [../transfer/](../transfer/README.md), integrated in `1198bbe29f`                                                                                                                                        | Integrated evidence.                                                                                                                                                             |
| A-6 to A-9 replay   | Sibling worktree `factory-replay`, branch `factory/a-replay`, commit `594c745aa2` on base `54702074a9`, not in `factory/integration`. Read only. Hashes in [§ 10](#10-provenance-of-provisional-inputs). | **Provisional.** Not integrated, synthetic or fewer than 30 observations, wall-clock timing, sanitization review pending. Every value taken from it is marked **(provisional)**. |
| Contact ruling (S3) | T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, "Runner Contact Loss Semantics", Claude Fable 5.2, 2026-12-05 19:22 UTC                                                                                | **Decided** under Chris's delegation of this class of engineering judgment. Verification of the updated replay player is pending. Not a gate signature.                          |
| A-2 follow-up       | Sibling worktree `factory-runtime-followup`, branch `factory/a-runtime-followup`                                                                                                                         | **Pending.** At `1934d7cd86` with no commits and a clean tree when checked. See [§ 7](#7-pending-a-2-follow-up).                                                                 |

Status words used below:

- **Ratified:** a number the roadmap and plan both carry. A-11 freezes it unchanged.
- **New (plan):** a plan **(new)** item. A-11 freezes or replaces it.
- **Proposed (A-11):** a value or rule this document adds, because the plan asks A-11 to choose it.
- **(provisional)** marks an input that comes from the replay evidence, which is not integrated.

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
- **Replay player.** The provisional player at `594c745aa2` already refreshes contact only on current-epoch
  check-ins, treats a check-in at or past 30 s as a recovery, and keeps each gap. The ruling's Sol check of that
  change, and of the epoch-opening handshake, which the player does not model as a separate event, belong to the
  replay work and are pending.

### 3.2 Action age and clock tolerance

- **Clock tolerance: 2 s.** Proposed (A-11), from the A-6 placeholder (provisional). Each current check-in measures
  the runner clock offset. When the latest measured offset is within ±2 s, action age is `now − observed_at` after
  correction. Otherwise, or with no measurement in the current epoch, the panel shows "age unknown" with the
  receive time.
- Durations with both ends at the coordinator use its monotonic clock. The A-8 and A-9 timings were wall clock;
  they may inform a value here but are never reported as a measured result.

### 3.3 Waits: warnings, deadlines and stuck

The warning rule is 2 × baseline p95 once a class has 30 observations (N3), and a conservative configured value
before that. No class has 30 observations, so every class below is cold start.

| Wait class                                                     | Input (provisional, A-9)                            | Proposed warning | Proposed deadline                     | Why                                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------- | ---------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Silence with no classified wait (`silence_before_file_change`) | live, n = 2, 53.2 s and 120.2 s; warn 90 s          | 240 s            | none                                  | A healthy 120.2 s edit already crosses 90 s. 240 s is twice the largest live sample. A-9 advises no deadline for this class. |
| `build_link`                                                   | synthetic, n = 1, 150 s; warn 180 s, deadline 600 s | 180 s            | 600 s, unsigned until one live sample | Kept from A-9. Must be checked against at least one live build of the pilot project before signature.                        |
| `test_run`                                                     | synthetic, n = 0; warn 45 s, deadline 60 s          | 45 s             | 60 s, unsigned until one live sample  | As above.                                                                                                                    |
| `lint`                                                         | synthetic, n = 0; warn 60 s, deadline 120 s         | 60 s             | 120 s, unsigned until one live sample | As above.                                                                                                                    |
| Any class not listed                                           | none                                                | 240 s            | none                                  | Same as unclassified silence. A class without a deadline can show "Longer than usual" but never "Appears stuck".             |

- **Longer than usual** is a warning only. It is never a stall and never a failure.
- **Appears stuck** needs a breached deadline plus either a probe that reports no progress, or the same failure
  signature **3 times** in a row. The count 3 is proposed (A-11) from the A-6 placeholder (provisional).
- **Probe.** Each class with a deadline names its probe in the wait registry (B1-4): for a process wait, whether
  the process is alive and its output or CPU time has grown since the last probe.

### 3.4 Controlled detectable hang and healthy quiet wait

Proposed (A-11).

- **Controlled detectable hang.** A scripted fixture opens a wait of a named class with a preregistered deadline.
  The runner keeps checking in on its current epoch, so contact is never lost. The waited-on work then makes no
  progress: its probe reports no progress after the deadline, or the same failure signature repeats 3 times. The
  hang lasts at least deadline + 120 s. A dead worker is not a hang; it is the Contact lost case.
- **Flagged.** The coordinator emits "Appears stuck" for that wait within 120 s of the breached deadline, both
  measured on the coordinator's monotonic clock. Display latency is measured separately (R3).
- **Hang suite, per harness (20).** 5 hung tool processes (the A-6 `hung-worker` shape), 5 `build_link` waits with
  no progress, 5 `test_run` waits with no progress, 5 repeated-failure loops (the A-6 `verify-build-loop` shape).
  Each fixture's deadline is written in the fixture file. The fixture files' hashes are recorded here before the
  scored run.
- **Healthy quiet wait.** The runner is alive and checking in, the work completes, and no probe reports a
  failure. **Suite, per harness (20):** 10 legitimate quiet builds (the A-6 `quiet-build` shape) and 10 long edit
  silences (the A-8 shape).
- **False stall.** "Appears stuck" or "Contact lost" shown at any time during a healthy quiet wait. "Longer than
  usual" is not a false stall.

### 3.5 Non-interruptible tool list

Proposed (A-11). A tool window on this list is excluded from R10 only (plan 3.8), and only once its bound is a
signed, finite number. Until then the window stays in R10. Each excluded window stays visible as
`waiting_on_tool` with its age and bound, then Stop or escalate.

| Tool window                                                                                   | Bound                                        | Evidence                                                                   |
| --------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| Outbound effect between `claimed` and `confirmed` or `ambiguous` (push, PR, build submission) | the dispatcher's effect timeout, not yet set | 3.6                                                                        |
| Native compile and link (`build_link`)                                                        | 600 s, the proposed class deadline           | A-9 (provisional); A-10 Release simulator build                            |
| Dependency install (`pod install`, package manager install)                                   | not yet set; needs a live sample             | A-10 fixture builds                                                        |
| Simulator or emulator boot and app install                                                    | not yet set; needs a live sample             | A-10 Expo run reached a simulator launch                                   |
| Provider context compaction                                                                   | not yet set; needs a live sample             | A-2: a native maintenance command queues follow-ups; compaction not forced |

Consequence to note before signing: Claude delivers a mid-tool steer only after the tool returns
(`activeSteeringInterruptsTools: false`, A-2). On Claude, any tool not on this list that runs longer than about
30 s will miss R10 unless the steer is shown as blocked. The mid-tool race class therefore uses a tool that is not
on the list and is shorter than that.

### 3.6 Race matrix (ratified classes, setups proposed)

Two trials per class per harness. "Delivered" uses the adapter acknowledgment recorded in A-2: Claude echoes the
prompt uuid or reports the prompt `started`; Codex records a `userMessage` carrying the client id. The send's
`delivery` answer and the steer item's `completed` status are not delivery.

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

**Hold escalation deadlines (proposed, A-11):** 10 min from receipt to the author, then 30 min from receipt to the
project owner. N6 measures time to classification and is not this deadline.

**Do the drills gate B1?** Proposed (A-11): **yes**, 2 of 2 per drill per harness. Each drill restates a B1 done
criterion that must pass anyway (B1-11, B1-14, B1-10, B1-18). Pending signature (D2).

### 3.8 Applied, verified and incorporated

As plan 3.4: **Applied** is the agent's next current action citing the command, and for a material command also
the new intent revision, without contradicting it. **Verified** is a later, separate fact. **Time to
incorporation** runs from the committed receipt to the first Applied action.

## 4. A gate status (not opened)

Gate evidence template from plan 3.8. Nothing below is signed.

| Gate item                                     | Target                                       | Result                                                                                                                                       | Samples | Misses (each linked) | Trace or artifact                                            | Date       | Signed by |
| --------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------------------- | ------------------------------------------------------------ | ---------- | --------- |
| Silence reproduced in the fork                | A trace with no PM-visible useful event      | **Provisional.** 53.2 s and 120.2 s silences on Claude at the stock pin. Not integrated; no Codex run.                                       | 2       | —                    | `factory-replay` A-8 at `594c745aa2`                         | 2026-12-05 | Pending   |
| Four fixtures captured                        | Each states the PM view at 15, 30 and 120 s  | **Provisional.** Six synthetic fixtures. Second-person sanitization review pending. No private trace.                                        | 6       | —                    | `factory-replay` A-6 at `594c745aa2`                         | 2026-12-05 | Pending   |
| Wait distributions or cold-start limits       | p50 and p95 per class, or a cold-start limit | **Provisional.** Cold start for four classes; wall clock.                                                                                    | 3       | —                    | `factory-replay` A-9 at `594c745aa2`                         | 2026-12-05 | Pending   |
| Deadlines preregistered before any scored run | Signed deadlines                             | **Proposed** in [§ 3.3](#33-waits-warnings-deadlines-and-stuck) and [§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait); unsigned | —       | —                    | This document                                                | 2026-12-05 | Pending   |
| Verifier transfer findings published          | Every blocker classed, with counts           | Published. 11 smoke-path blockers: configuration 2, code change 6, project assumption 3.                                                     | 9 runs  | —                    | [../transfer/README.md](../transfer/README.md), `1198bbe29f` | 2026-12-05 | Pending   |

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

- **Percentile:** nearest rank. With `n` samples sorted ascending, p95 is sample number `⌈0.95 n⌉`.
- **Reporting:** p95, the maximum, and every miss with its trace. Every exclusion is listed with its count.
- **Correctness suites** (R4 to R7, R12, the drills) report counts, not percentiles.
- **Latency samples** come from scripted Sends during the qualification runs.

## 6. Scoring rules

- No scored run starts before both signatures in [§ 9](#9-decisions-and-signatures) and the fixture hashes in
  [§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait) are recorded.
- A value marked **(provisional)** must be replaced by integrated evidence, or signed explicitly as a cold-start
  value, before the scored run that uses it.
- A changed target after a scored run starts voids that run.

## 7. Pending A-2 follow-up

The A-2 trials left these steer and queue paths unexercised. When checked on 2026-12-05, the follow-up branch
`factory/a-runtime-followup` had no commits. Each item feeds a row above, which stays proposed until it lands.

| Path not trialled                                          | Feeds                                                     |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| Stop with a pending steer ("Steer delivery not confirmed") | 3.4 Stop rule, B1-11                                      |
| Native queue at idle and at end of turn                    | B1-12 Queue as a deliberate choice                        |
| Steer during compaction                                    | [§ 3.5](#35-non-interruptible-tool-list) compaction entry |
| `restart` and `auto` send modes                            | B1-13 capability detection                                |
| Steer while the provider process is dead                   | [§ 3.1](#31-contact), B1-13                               |
| Codex mid-turn kill                                        | N2 fencing, B1-14                                         |
| Node 26.13.1 (all runs used Node 25.2.1)                   | Every runtime row                                         |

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

| Tickets                                                                                     | Days (low to high)                  |
| ------------------------------------------------------------------------------------------- | ----------------------------------- |
| B1-1 to B1-3: coordinator, envelope, liveness and fencing                                   | 3 to 4                              |
| B1-4 to B1-6: waits, activity panel, reconnect                                              | 3 to 4                              |
| B1-7, B1-8: decisions and templates                                                         | 1.5 to 2                            |
| B1-9 to B1-13: receipt, hold, classifier, conflict rules, composer, routing                 | 4 to 6                              |
| B1-14: fenced continuation                                                                  | 1.5 to 3                            |
| B1-15, B1-16: dispatcher and credential separation                                          | 3 to 5                              |
| B1-17, B1-18: Applied and Verified, drain                                                   | 1 to 1.5                            |
| B1-19, B1-20: pilot preset and qualification on both harnesses                              | 2 to 3                              |
| Evidence still owed before scoring ([§ 11](#11-outstanding-evidence-before-any-scored-run)) | 1 to 2                              |
| Weekly upstream updates (A-4: 0.0 conflict hours in the trial)                              | 1                                   |
| **Total**                                                                                   | **21 to 31.5**, rounded to 21 to 32 |

**Proposal:** B1 runs **21 to 32 working days** for one engineer, ending between day 26 and day 37 instead of
day 15, with no change of scope. Chris accepts or changes this (D7).

## 9. Decisions and signatures

| #   | Decision                                                      | Proposal                                                       | Status                                                                                                                                                                 |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Which events prove contact (replay S3)                        | [§ 3.1](#31-contact)                                           | **Decided** by Claude Fable 5.2 under Chris's delegation, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. Updated replay verification pending. Not a gate signature. |
| D2  | Do the additional drills gate B1                              | Yes, 2 of 2 per drill per harness                              | Pending signature                                                                                                                                                      |
| D3  | Non-interruptible tool list                                   | [§ 3.5](#35-non-interruptible-tool-list)                       | Pending signature                                                                                                                                                      |
| D4  | Clock tolerance                                               | 2 s                                                            | Pending signature                                                                                                                                                      |
| D5  | Cold-start warnings, deadlines, repeat count                  | [§ 3.3](#33-waits-warnings-deadlines-and-stuck)                | Pending signature and one live sample per class with a deadline                                                                                                        |
| D6  | Controlled hang, healthy quiet wait and suite composition     | [§ 3.4](#34-controlled-detectable-hang-and-healthy-quiet-wait) | Pending signature                                                                                                                                                      |
| D7  | B1 duration                                                   | 21 to 32 working days                                          | Pending, Chris                                                                                                                                                         |
| D8  | Receipt clock, offset preflight and hold escalation deadlines | [§ 5](#5-measurement-recipe), [§ 3.7](#37-additional-drills)   | Pending signature                                                                                                                                                      |

| Signature      | Name    | Date    | Scope                   |
| -------------- | ------- | ------- | ----------------------- |
| Technical lead | Pending | Pending | This document, D2 to D8 |
| Reviewer       | Pending | Pending | This document, D2 to D8 |

## 10. Provenance of provisional inputs

The replay inputs are pinned to commit `594c745aa2` on `factory/a-replay`, which is not integrated. Each file
below was hashed on 2026-12-05 and matches that commit. A later replay commit with different content supersedes
these values and needs a new review of the rows that use them.

| File in `factory-replay`                                 | sha256              |
| -------------------------------------------------------- | ------------------- |
| `docs/factory/baseline/replay/README.md`                 | `476a403443ce0b91…` |
| `docs/factory/baseline/replay/A-6-fixtures.md`           | `7d6a6108033d0391…` |
| `docs/factory/baseline/replay/A-7-fixture-player.md`     | `72d0f609c7471ca2…` |
| `docs/factory/baseline/replay/A-8-live-silence.md`       | `39071222efe0099a…` |
| `docs/factory/baseline/replay/A-9-wait-distributions.md` | `65b0299a90cada55…` |
| `scripts/factory/baseline/replay/player.ts`              | `7d51153dd2c78049…` |

## 11. Outstanding evidence before any scored run

- The replay work integrated, and its contact change verified against the S3 ruling.
- The second-person sanitization review of the A-6 fixtures, and the private traces.
- Codex runs for A-8; live dead-worker, hung-worker and GUI captures.
- At least one live, monotonic sample for each class that has a proposed deadline or a non-interruptible bound,
  including build, test, install and link waits. 30 observations per class is the threshold for replacing a
  cold-start value with measured percentiles (N3), not a precondition for scoring.
- The A-2 follow-up ([§ 7](#7-pending-a-2-follow-up)).
- The A-5 real-credential probes (keychain, `gh`, SSH) and the Codex sandbox read scope.
