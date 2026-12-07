# B1 register amendment: Steering's section

This is Steering's part of the register amendment draft (`register-amendment-draft.md`, on `factory/integration`).
It is kept in its own file so the two branches merge without editing the same lines. It changes nothing in the signed
register. The rulings are in [steering.md](qualifications/steering.md).

All rulings are by Claude Fable 5.2, an AI model, as Chris's single delegate in T3 thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. There is no independent second reviewer. No ruling here permits scoring. Q6
keeps part two of B1-16 open: a builder on this Mac can still read other projects' credential files.

## R10 delivery row while D3 bounds are held (Fable, 2026-12-06 20:08 UTC)

Four D3 bounds are held until Chris names the pilot project: `build_link`, dependency install, simulator boot and app
install, and the outbound effect. No exclusion applies until a bound is signed. Steering owns R10 and chose, and Fable
adopted, the following in place of a plain "avoid the held tools":

1. **Scored or unscored is fixed when the Send is made, never after.** Just before a scripted Send, the trial script
   reads the step's open waits (Live Progress `openWaits`, tool and command waits only). If a wait on one of the four
   held tools is open, the Send is unscored. Otherwise it is a scored R10 sample.
2. **Scripted Sends stay clear of the held tools.** They are not timed into an R5 quiet build (`build_link` waits of
   up to 660 s). The mid-tool race class keeps its short tool, which is not on the held list.
3. **Compaction has a signed bound of 33 s** (Fable, 20:17 UTC: automatic compaction on `claude-haiku-5-5` at about
   1M context). A steer whose wait spans a compaction that ends within 33 s is re-anchored to the compaction's end; a
   longer one counts in full. The record is in
   [live-progress.md](qualifications/live-progress.md), "D3 compaction bound (Fable, 2026-12-06 20:17 UTC)".
4. **Steering's Q3 fallback sets no D3 exclusion.** A steer delivered late because it waited behind a tool is timed as
   usual.

Known limits:

- Claude compaction has no factory event yet, so no sample is re-anchored. Samples overlapping a compaction count in
  full, which can only make R10 worse, and the driver lists every compaction.
- R9 has no event at the adapter call itself; `steer.routed` is appended when the route is claimed. The driver
  counts a route that is then blocked without a hand-off (`adapter_cannot_deliver`, `no_open_turn`, `no_next_turn`,
  `target_kept_changing`) as an R9 miss, which can only make R9 worse.
- Q4 (Fable, 23:14 UTC): a close already queued when migration 22 runs has no record of which hand-offs were unbound
  at its turn's end, so it is decided with the binding at scan time. Accepted with no backfill, on one condition: no
  scored run uses a database that had a close queued when migration 22 ran (B1-19 pilot homes are created fresh by
  the helper). Upgrading a database with live runs on it brings this limit back to Fable first.
- Stop holds (Fable, 02:47 UTC): a stock message written before a Stop and resent after a person lifts the hold
  will run. Which restart an in-flight hand-off caused is inferred from timing (a first restart that upstream says
  started after the Stop and within 30 s of it), never proven.
- Stop holds (Fable, 2026-12-07 03:30 UTC, post-budget ruling on Sol R2-2, R2-5):
  - A lift that lands while upstream is already handling the guard's interrupt (`interruptThread`) does not take it
    back. The step shows that stop as the factory's, and it never counts toward "not holding".
  - A stock message resent after a lift is checked by the Stop-hold gate and then still refused by the
    running-request gate (Q10) while the request runs. It loses no instruction.
- Stop holds (Fable, 2026-12-07 03:51 UTC): one try per Stop at a time holds inside one server process only. Two
  processes on one database could each try the same Stop. A Stop settled by its turn's end or at startup, not by
  its own interrupt, is not an interrupt-delivery timing sample (`settled_by`).
- Stop holds (Fable, 2026-12-07 04:05 UTC, Sol E4): upstream accepting an interrupt is a request, not a stopped run;
  it may only queue it. Such a Stop settles as `interrupt_requested` and reads "Stop sent" until its turn ends
  (`stop.run_ended`), then "Stopped". Its timing sample runs from the Stop's receipt to that turn's actual end; over
  30 s, or no end, is a miss, counted and not dropped. A turn still open 30 s after the request makes the hold
  "not holding".
- Abandoned-hold drill (Fable, 2026-12-07 03:16 UTC), an unscored drill that counts as a partial result:
  - The server escalates abandoned holds on a 5 s sweep. The drill shortens the deadlines with
    `T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS` and `T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS`; the real ones
    are 10 and 30 minutes. Both pairs are written in the run record before the run.
  - With one principal the drill checks: both `hold.escalated` events, `author` before `owner`, at the written
    deadlines; the hold stays held for at least twice the second deadline with no release, automatic clarify or
    work; each escalation shows in the UI at its level, not only in the event log; a late sweep past both deadlines
    still emits `author` first.
  - The report states the accepted sentence and adds that § 3.7's requirement of two distinct identities was not
    met. § 3.7 stays open until escalations reach two different principals (two simulated principals through the
    real RPC handlers suffice, per Q9) and `hold.escalated` names who it went to, or until a signed D9 deviation
    when the B1 exit report is drafted.
- Stop holds (Fable, 2026-12-07 04:19 UTC):
  - Known defect F1 is accepted at `faad4a2e2a`: `run_ended_at` is ingest time. No Stop timing sample is scored
    from it until it is fixed.
  - The composer state carries `settledBy` for each hold. "Stop sent" and "Stopped" come from `runLive`, never
    from a timestamp.
  - The Stop-hold guard stays a scoring prerequisite until the Stop-settlement slice has no open blocker and the
    composer's part has landed.
- Stop settlement slice (Fable, 2026-12-07 04:19 and 04:21 UTC), with a full Sol budget:
  1. F1: a timing sample ends at upstream's completion time. With none from upstream it records "end time
     unknown", counted separately as neither hit nor miss.
  2. A test reaches the window between the startup scan's read and its transaction.
  3. Each step's latest failed Stop, of any cause, is in the composer state until a newer Stop is received on that
     step or no run is live there. It says the Stop did not take, that the step may still run, and offers Stop
     again. Live Progress shows it as a notice, not as Blocked, closing on the same two events.
  4. S1: a Send lifts a hold only if its sender passes the same check as Stop and `releaseStop`. If the sender
     does not, the hold stays and the Send is Blocked with `step_stopped`, like any Send that did not lift it.
  5. S2: a scheduled task's dispatch into a held step is refused and recorded on the step. It never counts as a
     person's action, never lifts a hold and does not use the one automatic stop. The slice also checks whether a
     scheduled task can dispatch into a factory thread whose run is active but not held, and closes that if it
     is open.
  - Sol approved the slice in its third round (2026-12-07). The review added: Stops on a step rank by receipt
    time, then id, so only the latest failed one shows a notice; the notice keeps its own failure's `settledBy`;
    a refused scheduled task is recorded by thread and shown once that thread is mapped to a step.
- Codex end times (Fable, 2026-12-07 06:57 UTC): Codex's own protocol reports a turn's `completedAt` in whole
  seconds, so its timing sample ends "at most" `min(run_ended_at + 1000, run_end_recorded_at)`. Falling back to
  `run_end_recorded_at` alone is refused, and the stock Codex adapter stays unchanged.
- Codex start times (Fable, 2026-12-07 07:08 UTC; confirmed by Steering): `startedAt` is whole seconds too. A Stop
  hold infers a run only when upstream's start time is at or after the Stop's receipt
  (`SteeringStopHolds.ts`), so on Codex a run that started within a second after the Stop can read as earlier and
  use the guard's one automatic stop. That errs toward "Stop is not holding" sooner. Recorded as a Codex limit;
  any change to read a whole-second start as anywhere in its second goes to Fable first.
- B1-14 continuation (Fable, 2026-12-07 07:15 UTC): a live same-step continuation is a scoring prerequisite.
  Refusing a post-turn steer as Blocked meets only half the end-of-turn row, and no D9 deviation is granted. The
  design note comes to Fable before it is built, answering: how the new turn starts (wiring lines only), fencing
  of the old turn per harness, Claude's own queue (no double application), what the continuation carries, the
  gates (holds, freeze, drain, stock-Send), and the reported fallback; and (15:14 UTC) a seventh: how an effect
  request is tied to the turn that issued it. The § 3.7 stale-turn drill is reported not runnable on this build;
  a substitute run counts as extra evidence only.
- B1-14 design approved (Fable, 2026-12-07 15:39 UTC), slice 1 built for Codex: the continuation is the same
  step's next attempt, linked with cause `continuation`, never a retry, reassignment or failure; clocks and
  failure streaks carry on; same conversation; sent only after the old run ended, and a turn the old attempt
  opens by itself takes the hand-offs as ordinary steers. Change A: a correction received before its step ended
  gets one continuation; refused under a Stop hold (`step_stopped`), held under freeze, allowed under drain.
  Change B: runs queued ahead are recorded. What it carries: the thread's history and one fixed line. Slice 2
  adds Claude under the one-owner rule: a hand-off in Claude's own queue is Claude's, and the factory carries on
  only one that never reached it, that Claude dropped, or that its session ended without running. Lift
  gathering (Fable, 2026-12-07 17:51 UTC): at a lift, every held Send joins before the continuation starts, so
  one continuation carries them; a Send that found a continuation started is routed once its run links and
  begins its first turn, with no retry spent until then, and is continued rather than `step_ended` if that run has already ended.
  Detail and limits in
  [steering.md](qualifications/steering.md#where-the-code-stands).
- Known defect (Fable, 2026-12-07 15:14 UTC): an effect request cannot be tied to the turn that issued it. An MCP
  tool call carries no turn, so a late request from an old turn can be claimed under a newer turn's fence. No
  consequence before B1-14. The defect is live on Codex since B1-14 slice 1 (`e53fc52c79`) and on Claude as of
  slice 2: a late call from the old attempt can be claimed under the new attempt's fence. So no real dispatcher
  is wired or enabled, and the outbound-effect bound stays held, until § 7 (tying an effect request to its turn)
  is built and tested, alongside Chris's pilot-scoped credential (Fable, 2026-12-07 17:25 UTC).
- § 7 built (Fable, 2026-12-07 18:51 UTC): each publish call is bound to the turn that issued it, by the call id
  the harness sends in `params._meta` (Claude `claudecode/toolUseId`, Codex `callId`) or, without one, by
  matching the running tool item. The id is checked as a match is, each item is claimed once, the wait is
  bounded (2 s), and an unmatched call is refused `unbound_turn` with its cause and harness recorded. A
  pre-binding delay knob makes the § 3.7 stale-turn drill runnable (Live Progress's part). Limits accepted by
  Fable: identical calls across turns on the matching path, subagent and Codex Code Mode calls, and Claude
  Code versions without the id. Detail in [steering.md](qualifications/steering.md#where-the-code-stands).
- 15:14 defect closed (Fable, 2026-12-07 20:25 UTC) on both harnesses. Records carry three conditions:
  1. The stale-turn drill's refusal path is `unbound_turn` with `item_not_running`, reported separately from
     `stale_fence`.
  2. The matching path was not exercised live.
  3. The "stored as late" half is reported Not evaluable.
- Classifier runner (Fable, 2026-12-07 20:33, 20:36 and 20:41 UTC): the classifier is a factory-owned one-shot
  `claude -p` call with no settings sources. It uses the server's `claude` and environment, not a provider
  instance's. The prompt goes on stdin, and the call runs in a temp directory that is removed afterwards. Every
  model in `modelUsage` must equal the requested ID exactly. The model that answered, as reported by Claude Code,
  is stored as returned. Each failure keeps the hold and is recorded by cause. The Claude Code version is recorded
  per classification. Classifications are not bit-reproducible: Claude Code adds per-call facts (date, platform,
  temp path), which count as part of its version. A scored run on a version other than the calibrated one goes to
  Fable before it counts. The precheck stays as a second check before every call. A stored model verdict releases a hold only when it names
  the model that answered, that model matches the one requested now, and it came from the Claude Code version
  running now. Otherwise the Send is classified again. This guard was added as a precaution, and no such row is
  known to exist (Fable, 21:03 UTC, Sol R1 S1). User-level instruction files
  were loaded by the earlier seam, which is why it was replaced. A canary runs at the start of every calibration
  and scored run, and its failure or a control that does not fire stops the run. Limits, accepted for this Mac
  only: the user level is checked by listing, not a live reply, and that check differs from the runner by
  `--disable-slash-commands`. Detail in [steering.md](qualifications/steering.md#where-the-code-stands).
- Claim-time fence check (Fable, 2026-12-07 15:14 UTC, option d): the publish fixture's claim delay is accepted as
  its own check, not as the stale-turn drill. Off by default, refused outside a helper-made pilot home, with a
  control trial, both halves asserted (`effect.blocked` `stale_fence` and an unchanged `GET /publications`), run
  with the turn ended by a Stop and by an interrupt, and reported under its own name with the delay value.

**Conditions (Fable, 20:08 UTC).** The R10 driver enforces each one:

1. Each Send's record holds the `openWaits` snapshot its decision was made from, so whether it was scored can be
   worked out again from the log.
2. Unscored Sends do not count toward the 100 samples per harness (N8). Their count is reported per harness.
3. A wait that opens after the check counts in full. That includes a held tool that was already running but missing
   from a lagging `openWaits` view.
4. The trial script never waits for a held tool to open in order to send.
5. The B1 report states the limit plainly (wording amended by Fable, 20:26 UTC): "the 30 s delivery row was not
   exercised for a steer sent while `build_link`, dependency install or an outbound effect was already running, and
   scored trials ran no simulator or device tool."

**Where it is enforced.** Live Progress extends the B1 qualification driver (`scripts/factory/b1/qualification/`) with
the R10 Send step, to Steering's spec, as the integration manager approved. Before each scripted Send the driver reads the target
attempt's tool and command waits from Live Progress's `openWaits`, logs the snapshot with the Send, and decides
scored or unscored from it.

- `build_link` and dependency install have wait classes of their own (`build_link`, `dependency_install`).
- Simulator boot and app install has no class of its own (it falls under `tool`), and an outbound effect is a
  dispatcher claim, not a wait. Fable decided both at 20:26 UTC, adopting Steering's recommendation:
  - Scored R10 trials run no simulator or device tool, and a `tool` wait never makes a Send unscored. If an agent
    runs a device tool on its own, the sample counts in full.
  - Scored R10 trials issue no outbound effect. The snapshot also records any effect for the request that is
    `claimed` or `ambiguous` (`factory_steering_effects`); one there makes the Send unscored. The expected count is
    0, and any occurrence is reported as an anomaly. If the table is missing, the snapshot records null and the Send
    is unscored.

## Stop holds (Fable, 2026-12-06 20:42 UTC; 2026-12-07 02:44 and 02:47 UTC)

- **Revised point 1:** only a person lifts a Stop's hold, in one of two ways. Receipt order alone lifts nothing.
  - A Send whose `releasesStop` names the Stop holding its target step. It is optional, confirmed by the person
    when sending, and not part of the command a reused id is compared on.
  - `factory.steering.releaseStop { stopCommandId }`. It lifts the hold and starts nothing.
  - Both refuse agent and MCP sessions and are strict on a stale name.
- **Receipt:** `stopRelease { outcome, named, heldBy }` says whether the hold was lifted or why not:
  `released`, `missing`, `stale`, `wrong_step`, `not_a_stop` or `duplicate`. releaseStop answers `released`,
  `already_released`, `stale` or `not_a_stop`.
- **`step_stopped`:** a Send to a held step that did not lift it is Blocked before it reaches the agent.
- **Stock composer:** while a step is held, the stock gate refuses stock Sends to its threads, and the agent gate
  refuses agent sends and delegations aimed at them.
- **In-flight hand-offs:** a hand-off already beyond reach at the Stop reads stopped on the held step. When there
  are any, a first restart that upstream says started after the Stop and within 30 s of it is stopped without
  using the one automatic stop and is recorded as inferred. With no start time from upstream it is never inferred.
  A turn that ends while a Stop of it still waits on its interrupt holds the step there and then, with its
  hand-offs, so none is carried on. If that interrupt fails but the turn ended anyway, the step is held. If it fails
  with the turn still open, nothing was held, and that turn's end carries them on as before (Fable 03:30 UTC). One
  try per Stop runs at a time. At startup, a Stop whose try the last process claimed is delivered if its turn ended,
  judged by the run bound to the Stop's attempt upstream, and otherwise failed, plainly (Fable 03:49, 03:51 and
  04:05 UTC). A Stop the factory asked upstream to stop reads "Stop sent" until its turn ends. Detail is in
  [steering.md, Q8](qualifications/steering.md#q8-claude-corrections-during-a-run-2026-12-06-0557-utc).

## Status of the steering rulings

Commits are on `factory/b1-agent-steering`. "Built" means implemented and tested; wiring into the running server is
listed separately where it is still to do. Detail and limits are in
[steering.md, Where the code stands](qualifications/steering.md#where-the-code-stands).

| Ruling                                                 | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Main commits                                                                       | Record                                                                                                       |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Q1 retroactive staleness                               | **Built.** Classifications record the revision they were evaluated against; a stale immaterial verdict is classified once more; both completion orders tested. A held Send's composer state carries every change since it was written (a scoring prerequisite, shown by the composer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `09c9c87e8a`..`449385445e`, `2f92442c97`                                           | [Q1](qualifications/steering.md#q1-retroactive-staleness-2026-12-05-2243-utc)                                |
| Q2 classifier defaults                                 | **Built, not calibrated.** 8 s timeout and 0.8 minimum confidence, one call to the factory's runner, with the requested model, the answered model, the template and the Claude Code version recorded. Until a model is configured, every hold stays ambiguous until clarified. The 40-message calibration (condition 3) is a scoring prerequisite and not run; it starts only after the runner merges and its canary passes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `ed93522f09`..`d2f951ef8e`                                                         | [Q2](qualifications/steering.md#q2-classifier-defaults-2026-12-05-2243-utc)                                  |
| Q3 fallback bound for a steer waiting on a tool        | **Built (conditions 1 to 3, steering's part of 5).** Condition 4 needs the coordinator adapter to take deadlines from the activity projection; the adapter is not wired. The distribution by class is B1-20 reporting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `4c79d31aa6`, `02748c3e39`                                                         | [Q3](qualifications/steering.md#q3-fallback-bound-for-a-steer-waiting-on-a-tool-2026-12-05-2348-utc)         |
| Q4 how strict Applied is                               | **Slices 4a and 4b built.** One verdict per hand-off from the first non-read-only action, closed read-only list per harness, no upgrade, Verified separate. Fable 20:45 UTC: a citation is the agent's own message naming the command (and a material command's revision); one fixed factory line after the person's words asks for it; Applied proves acknowledgement only, and the 10-of-10 row also needs a work-product check; a blind scan gives "not determined"; every constraint is uncheckable for now. Fable 21:21 UTC: a pruned period ends at the prune's run time, counted by source; "not determined" on a scored correction is not Applied, and any prune overlapping a scored trial is reported. Fable 22:50 UTC: a never-classified hand-off closes "not determined" (`unclassified`), never Ignored; scored race trials stay not Applied until the classifier and Q2 calibration. Slice 4b: a revision in the delivered header, or one follow-up into the same turn, delivers the bound revision; one that never reached the agent closes `revision_not_delivered`, never Ignored (Fable 05:14 UTC). | `c297fbb4bf`, `43fd12f324`, `b65ea9dc01`                                           | [Q4](qualifications/steering.md#q4-how-strict-applied-is-2026-12-05-2348-utc)                                |
| Q5 what freeze stops (B1-18)                           | **Built and wired.** Drain and freeze control with who, when, why and the previous mode, set through `factory.steering.setControl`; `FactoryAdmission` from the control; steers into an open turn still go; new turns, effect claims, publication release and agent sends and delegations are held or refused; the lift releases each in order with fresh checks and reruns at startup if cut short; the composer state carries the mode's reason and time and which Sends and holds freeze holds. Still to do: the composer showing them (Composer). Freezing new attempts and steps sits in upstream's runtime and is not owned by steering.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `a74dabde62`, `daf93b9328`, `6880fa82d1`, `4769f862b5`, `b48474bf39`, `90b0337760` | [Q5](qualifications/steering.md#q5-what-freeze-stops-2026-12-06-0049-utc)                                    |
| Q6 credential separation (B1-16)                       | **Part one built, not wired; part two an accepted limit (D9, Chris 2026-12-07 15:19:53 UTC).** Allow-listed builder environment, empty credential helper and failing push URL, withheld PR and issue MCP families, fixture test, run-as-builder switch. The separate uid is optional for B1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `09c2841dfb`, `3f7d3ad0cd`                                                         | [Q6](qualifications/steering.md#q6-credential-separation-2026-12-06-0055-utc)                                |
| Q7 role mapping                                        | **Open.** No thread carries a role yet, so the Q6 part-one builder restrictions apply to no launch path (Fable, 05:15 UTC). When it lands, Fable gets the creation-path to role table, shell access for each `pm` path, and the test that an unknown path is `builder` and a missing role refuses to start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                  | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |
| Q8 Claude corrections during a run                     | **Slices 2a and 2b built.** A Claude steer counts only if its prompt ran in the native turn it was handed to, tied by a block-start header carrying the whole correction. Send again links the new command to the Blocked one it replaces (`resendOf`), at most once, never for `queued_after_turn` or `ran_after_turn`; if the old one still reaches the agent it is marked a duplicate application. Live checks on real Claude, once each (unscored): a steer was confirmed inside the running native turn, and a resumed session did not replay a queued steer. Codex steers reach only the exact open provider turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `14c52e1247`, `749fee2bed`, `2eb8858298`, `c5c46cd632`, `09ac213e81`, `df77211b46` | [Q8](qualifications/steering.md#q8-claude-corrections-during-a-run-2026-12-06-0557-utc)                      |
| Q9 who acts in steering                                | **Built.** One principal for every operate session, behind `SteeringIdentity`; agent and MCP sessions never act as it; actors recorded. The B1 report states that separation between real people was not exercised.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `5e251d8ddd`                                                                       | [Q9](qualifications/steering.md#q9-who-acts-in-steering-2026-12-06-0620-utc)                                 |
| Q10 stock Sends and agent sends into a running request | **Built.** Client stock Sends refused; agent sends only down their own tree; unheld Sends and the gaps the check could not see recorded and shown; a launched thread's first prompt is not counted as an agent send. Still to do: the report count and voiding of scored trials.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `593dbf2032`, `7828de5086`, `a616d0b0d4`, `408a8909c3`, `d062f9ba88`               | [Q10](qualifications/steering.md#q10-stock-sends-and-agent-sends-into-a-running-request-2026-12-06-1529-utc) |
| Command ids (Fable 19:48 and 19:55 UTC)                | **Closed** (Fable, 20:13 UTC, on `c963d50319`). Both scoring prerequisites: a reused id with a different payload is refused (`command_id_reused`), and every steering input takes only `^[A-Za-z0-9_:-]{1,128}$`, checked as sent and refused at decode before steering runs, with a contracts test over every steering method with a command id. Scope: plain `CommandId` remains on stored and returned shapes so existing rows still decode, and the header's encoding stays as the second defence for those. Composer's side: `ce245d3a62` (`eda1e445a5`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `5da49bb177` (`c963d50319`)                                                        | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |
| Escalate (B1-13)                                       | **Built.** `factory.steering.escalate` records and shows a Blocked command's escalation to the project owner: one per command, any Blocked reason, author or owner, under drain and freeze, kept across restarts (Fable 06:16, restated 18:08 UTC).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `f4dbd590f8`                                                                       | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |

## Scoring prerequisites still open on Steering's side

- Q8: both live checks satisfied their conditions (Fable, 20:42 UTC), with the Claude Code version recorded for
  every scored run. A factory Stop with a steer queued in Claude let a second run start (Composer's live check);
  Fable's Stop-hold guard, with its 02:44 and 02:47 UTC rulings, is committed locally (`faad4a2e2a`,
  `3562d94ce9`). The Stop settlement slice fixes known defects F1, S1 and S2. The guard stays a prerequisite until
  that slice has no open blocker and the composer's part has landed (Fable 04:19 UTC), and it needs a live recheck
  on Claude.
- § 3.7, abandoned holds: escalation to two distinct principals (see the drill limit above).
- Q2's 40-message calibration, after the classifier runner merges and its canary passes.
- Q3, Q4 and Q5 wiring, Q6 and Q7 wiring, and the provenance allowlist gate.
- Q4 known defect (Fable, 05:14 UTC): a material command's window ended Ignored when its revision never reached
  the agent. Slice 4b closes it not Applied with `revision_not_delivered`; it stays a prerequisite until Fable
  signs the slice.
- The R10 Send step in the qualification driver (Live Progress), to the rules above.
- Q6 part two (the separate builder user) is no longer a prerequisite: a builder on this Mac can still read other
  projects' credential files, an accepted limit of the pilot (D9, Chris 2026-12-07 15:19:53 UTC).
- B1-14: Fable's signoff of each slice, and one live trial per harness (same conversation, no fresh context).
