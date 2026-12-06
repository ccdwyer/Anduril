# B1 qualifications: live progress

This file records rulings that decide how the B1 live-progress tickets (B1-1 to B1-6) may be qualified. It does
not change the signed register in [`baseline/freeze/README.md`](../../baseline/freeze/README.md). Each ruling below
goes into the register amendment that comes before B1 scoring, and that amendment needs Fable's signature on the
new blob. Steering rulings belong in a separate file in this folder.

## B1-4 probe: output-only for building, CPU-capable for scoring

**Ruling.** Claude Fable 5.2, an AI model, ruled as Chris's single delegate on 2026-12-05 at 23:43 UTC in T3 thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, choosing option (c). Fable ruled from the builder's description, plan 3.3
and the A evidence, without reading the branch. There is no independent second reviewer.

**Question.** Register § 3.3 defines the probe as "whether the process is alive and its output or CPU time has
grown since the last probe". The B1-4 probe at `1a3e5241d9980054b7e785fa81dee9f7509f20c3` measures output growth
only, because the server has no handle on processes that the provider runs: no pid, so no CPU time.

### What is allowed now

- Output-only probing is accepted for implementation and for unscored runs.
- Every such run is labelled **"output-only probe"**.

### What scoring needs

A probe that can see CPU time is a § 11 prerequisite for:

- the quiet-build suite (R5);
- the hang suite on command waits (R4);
- any scored "Appears stuck" on a command.

### Rejected and allowed alternatives

- **Choosing quiet-build fixtures that print output is rejected as a way to pass.** D6 requires that the quiet
  suite can fail, and a fixture that always prints removes the case the suite exists to catch.
- **Counting upstream item updates is allowed as an addition, not a substitute.** An update counts as progress
  only if it carries a change in the command's own state or output. A keepalive, or a re-send of the same state,
  counts as contact, not progress.

### Conditions on the CPU-capable probe

1. Measure the process tree: the command's process and all its descendants.
2. Progress is output growth or growth in the tree's CPU time since the last probe. Record which signal fired
   on each probe.
3. Keep both signals. The probe must not rest on CPU alone (Fable's 22:07 UTC probe limit), and a busy-loop hang
   stays out of scope.
4. If the probe cannot see the process, it returns **"unknown"**. Unknown never counts as no-progress and cannot
   produce "Appears stuck". The state stays "Longer than usual", and a hang missed this way counts as a miss.
5. Both harnesses (Claude Code and Codex) need the probe. If it proves infeasible on one, bring Fable the
   specifics for a ruling on a recorded deviation for that harness. Never narrow it silently.

### Rationale, as given by Fable

- The A evidence includes a healthy `build_link` that was silent for 180.4 s. With output-only probes every 10 s,
  it would show "Appears stuck" about 30 s past its deadline.
- When CPU was also visible, that same build had only 3 isolated no-progress probes out of 18. The three-probe
  rule was sized on that probe, not on an output-only one.

### Where the code stands

- **Done.** Progress is an output append, or a replace whose text changed after the first frame. A re-sent
  identical tail does not count, which already meets the item-update constraint above.
- **Done.** A probe the monitor cannot judge returns `unknown`: a watch that has just started, or one whose
  output subscription has ended. Unknown stays among the latest three samples, so it breaks a no-progress run
  and cannot produce "Appears stuck".
- **Done.** Each probe records `measuredSignals` and `grewSignals`. Today every probe that can judge measures
  `output` only. A run is an "output-only probe" run when at least one of its probes lists `output` and none
  lists `cpu`. A run with no measured probes made no probe measurement at all, and its record says so.
- **Done.** The activity fold derives the label from the event stream, per run: one request can hold several
  runs, such as a queued follow-up. The projection keeps, for each run id, every signal any probe in that run
  measured (`probeSignals`). `factoryProbeCoverage(projection, runId)` returns `output_only` for an
  "output-only probe" run, `none` for a run with no probe measurement, and `with_cpu` once any probe in the run
  measured CPU. A run record copies it at the end of the run. A projection stored before this change only
  counts probes taken after the upgrade.
- **Not done (scoring prerequisite).** No runner-side helper measures process-tree CPU, on either harness.
