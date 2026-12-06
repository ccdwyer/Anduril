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

## Status of the steering rulings

Commits are on `factory/b1-agent-steering`. "Built" means implemented and tested; wiring into the running server is
listed separately where it is still to do. Detail and limits are in
[steering.md, Where the code stands](qualifications/steering.md#where-the-code-stands).

| Ruling                                                 | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Main commits                                                                       | Record                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Q1 retroactive staleness                               | **Built.** Classifications record the revision they were evaluated against; a stale immaterial verdict is classified once more; both completion orders tested. A held Send's composer state carries every change since it was written (a scoring prerequisite, shown by the composer).                                                                                                                                                                                                                                                                                                                                   | `09c9c87e8a`..`449385445e`, `2f92442c97`                                           | [Q1](qualifications/steering.md#q1-retroactive-staleness-2026-12-05-2243-utc)                                |
| Q2 classifier defaults                                 | **Built, not calibrated.** 8 s timeout and 0.8 minimum confidence, one call, model and template recorded. No classifier model is configured, so every hold stays ambiguous until clarified. The 40-message calibration (condition 3) is a scoring prerequisite and not run.                                                                                                                                                                                                                                                                                                                                              | `ed93522f09`..`d2f951ef8e`                                                         | [Q2](qualifications/steering.md#q2-classifier-defaults-2026-12-05-2243-utc)                                  |
| Q3 fallback bound for a steer waiting on a tool        | **Built (conditions 1 to 3, steering's part of 5).** Condition 4 needs the coordinator adapter to take deadlines from the activity projection; the adapter is not wired. The distribution by class is B1-20 reporting.                                                                                                                                                                                                                                                                                                                                                                                                   | `4c79d31aa6`, `02748c3e39`                                                         | [Q3](qualifications/steering.md#q3-fallback-bound-for-a-steer-waiting-on-a-tool-2026-12-05-2348-utc)         |
| Q4 how strict Applied is                               | **Built, not wired.** One verdict per hand-off from the first non-read-only action, closed read-only list per harness, no upgrade, Verified separate. Still to do: feed turn items into the observer, close windows at turn and attempt end, deliver the bound revision, constraint checker.                                                                                                                                                                                                                                                                                                                             | `c297fbb4bf`, `43fd12f324`, `b65ea9dc01`                                           | [Q4](qualifications/steering.md#q4-how-strict-applied-is-2026-12-05-2348-utc)                                |
| Q5 what freeze stops (B1-18)                           | **Built, not wired.** Drain and freeze control with who, when, why and the previous mode; steers into an open turn still go; new turns, effect claims and publication release are held; ordered release on lift. Still to do: `FactoryAdmission` from the control, the lift sequence, PM labels, `controlReason` and `controlSetAtMs` in the composer state, and freeze refusing `delegated_task.request`. Freezing new attempts and steps sits in upstream's runtime and is not owned by steering.                                                                                                                      | `a74dabde62`, `daf93b9328`, `6880fa82d1`, `4769f862b5`, `b48474bf39`, `90b0337760` | [Q5](qualifications/steering.md#q5-what-freeze-stops-2026-12-06-0049-utc)                                    |
| Q6 credential separation (B1-16)                       | **Part one built, not wired; part two a miss.** Allow-listed builder environment, empty credential helper and failing push URL, withheld PR and issue MCP families, fixture test, run-as-builder switch. The separate uid waits for Chris's admin step.                                                                                                                                                                                                                                                                                                                                                                  | `09c2841dfb`, `3f7d3ad0cd`                                                         | [Q6](qualifications/steering.md#q6-credential-separation-2026-12-06-0055-utc)                                |
| Q7 role mapping                                        | **Open.** The mapping constant goes to Fable and must say which `pm` threads run an agent with shell access.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                  | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |
| Q8 Claude corrections during a run                     | **Slices 2a and 2b built.** A Claude steer counts only if its prompt ran in the native turn it was handed to, tied by a block-start header carrying the whole correction. Send again links the new command to the Blocked one it replaces (`resendOf`), at most once, never for `queued_after_turn` or `ran_after_turn`; if the old one still reaches the agent it is marked a duplicate application. Live checks on real Claude, once each (unscored): a steer was confirmed inside the running native turn, and a resumed session did not replay a queued steer. Codex steers reach only the exact open provider turn. | `14c52e1247`, `749fee2bed`, `2eb8858298`, `c5c46cd632`, `09ac213e81`, `df77211b46` | [Q8](qualifications/steering.md#q8-claude-corrections-during-a-run-2026-12-06-0557-utc)                      |
| Q9 who acts in steering                                | **Built.** One principal for every operate session, behind `SteeringIdentity`; agent and MCP sessions never act as it; actors recorded. The B1 report states that separation between real people was not exercised.                                                                                                                                                                                                                                                                                                                                                                                                      | `5e251d8ddd`                                                                       | [Q9](qualifications/steering.md#q9-who-acts-in-steering-2026-12-06-0620-utc)                                 |
| Q10 stock Sends and agent sends into a running request | **Built.** Client stock Sends refused; agent sends only down their own tree; unheld Sends and the gaps the check could not see recorded and shown; a launched thread's first prompt is not counted as an agent send. Still to do: the report count and voiding of scored trials.                                                                                                                                                                                                                                                                                                                                         | `593dbf2032`, `7828de5086`, `a616d0b0d4`, `408a8909c3`, `d062f9ba88`               | [Q10](qualifications/steering.md#q10-stock-sends-and-agent-sends-into-a-running-request-2026-12-06-1529-utc) |
| Command ids (Fable 19:48 and 19:55 UTC)                | **Closed** (Fable, 20:13 UTC, on `c963d50319`). Both scoring prerequisites: a reused id with a different payload is refused (`command_id_reused`), and every steering input takes only `^[A-Za-z0-9_:-]{1,128}$`, checked as sent and refused at decode before steering runs, with a contracts test over every steering method with a command id. Scope: plain `CommandId` remains on stored and returned shapes so existing rows still decode, and the header's encoding stays as the second defence for those. Composer's side: `ce245d3a62` (`eda1e445a5`).                                                           | `5da49bb177` (`c963d50319`)                                                        | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |
| Escalate (B1-13)                                       | **Not built.** `factory.steering.escalate` is a scoring prerequisite (Fable 06:16, restated 18:08 UTC).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                  | [steering.md](qualifications/steering.md#where-the-code-stands)                                              |

## Scoring prerequisites still open on Steering's side

- Q8: Fable's call on whether the two live checks (run once each) clear Claude scoring; Stop and the silent second
  Claude run seen in the A-5 audit.
- Escalate (B1-13).
- Q2's 40-message calibration.
- Q3, Q4 and Q5 wiring, Q6 and Q7 wiring, and the provenance allowlist gate.
- The R10 Send step in the qualification driver (Live Progress), to the rules above.
- Q6 part two (the separate builder user), which waits on Chris.
