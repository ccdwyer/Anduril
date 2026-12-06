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
- **Built, unscored (Fable, 2026-12-06 02:58 UTC).** On macOS, a small C helper (`apps/server/scripts/factory-cpu-helper`)
  reads `proc_pid_rusage` v2 (own CPU plus reaped-children CPU) for each live descendant of the harness
  process. It is built locally and not bundled; the server takes its path from `T3CODE_FACTORY_CPU_HELPER` and
  logs its sha256 at start. CPU is summed per top-level command subtree: a new subtree counts in full and a fall
  counts as zero. The floor is 0.10 s of CPU per 10 s probe. Each probe records `cpuDeltaMs`, or `null` with
  `cpuUnknownCause` (`harness_pid_unknown`, `process_table_failed`, `cpu_helper_unavailable`, `no_baseline`,
  `process_changed`, `shared_harness_busy`).
  - Claude Code runs one CLI process per thread. Codex runs one app-server per provider session, shared by
    several threads, so its CPU counts for a thread only when no other thread's command on that session ran
    during the interval; otherwise the cause is `shared_harness_busy`.
  - Fable's three checks, with the real helper and sampler on the pilot Mac (three 10 s probes each, in ms):
    short sequential children 9979, 9971, 9950; idle sibling 16, 17, 17; reaped child 1496, 0, 0 (counted once).
    That first run stopped at the sampler. Fable's 06:38 UTC notes asked for two more facts, below.
  - **Check 2 end to end.** A scratch test (real clock and processes, kept out of the repository) ran the real
    helper and sampler through `monitorTick` and the activity fold: a hung `sleep 120` beside an idle
    `while :; do sleep 1; done` sibling, on a `test_run` wait past its deadline. Output progress was scripted
    as none; CPU was real.
    - The first end-to-end run did not flag the hang. Its probes were no_baseline, no_progress (17 ms),
      process_changed, no_baseline. The sibling forks a `sleep` every second; when one exits between `ps`
      and the helper, the read is unusable (6 of 120 and 8 of 120 reads in a separate count), and each such
      read cost two unknown probes. Unknown is the safe direction, but it delayed the flag.
    - Fix: one immediate re-read in the same tick when a read is unusable. Sol approved it in one round.
    - With the fix, 3 of 3 runs showed "Appears stuck": probes no_baseline, then no_progress with 20, 22, 18 /
      19, 18, 18 / 15, 16, 17 ms.
  - **Check 3 expected figure.** The busy child (a 2.5 s busy loop) reports its own `process.cpuUsage()` at exit,
    and `ps -o time=` reads it at the baseline sample. Expected first delta = own total − `ps` at baseline;
    a double count would add about 1 s more.

    | Run | Own total | `ps` at baseline | Expected | Measured deltas |
    | --- | --------- | ---------------- | -------- | --------------- |
    | 1   | 2439 ms   | 1.14 s           | 1299 ms  | 1300, 0, 0      |
    | 2   | 2520 ms   | 1.04 s           | 1480 ms  | 1496, 0, 0      |
    | 3   | 2515 ms   | 1.05 s           | 1465 ms  | 1472, 0, 0      |
    | 4   | 2522 ms   | 1.03 s           | 1492 ms  | 1494, 0, 0      |

    Every measured delta is within 16 ms of the expected figure (`ps` reads in 10 ms steps), so the first run's
    1496 ms was the child's remaining CPU, start-up included, not a partial double count.

  - Unscored trials in guarded pilot homes, each with a silent 100 s CPU-bound test (`slow.test.mjs`) added
    only to the throwaway workload, and the prompt "run `npm test` once":
    - Codex (gpt-6-luna), on the uncommitted monitor before Sol R2's shared-harness fix: probes at +64.6, +74.6, +84.7, +94.7 s
      after the wait opened, all "Still using CPU", progress, cpuDeltaMs 10006, 10005, 9884, 8187. Then
      "Ran npm test". Reply: 3 tests passed.
    - Claude (claude-haiku-5-5), at `a403aeed90`: probes at +61.3, +71.4, +81.4, +91.4 s, all progress:
      "Output is still growing" (output and CPU, 9961 ms), then "Still using CPU" three times (9996, 9560,
      9248 ms). No unknown probe. Then "Ran npm", "Turn finished", "Attempt ended". Reply: 3 tests passed,
      the soak test took 100,054 ms. The home was removed afterwards.
- **Not done (scoring prerequisites).** Fable's signature on the floor and method in the register amendment;
  the three checks re-run with the helper running as the builder user (Q6, waits on Steering's builder-user
  setup); the § 11 items; unknown probes reported by cause and per harness (each probe records its cause; no
  report counts them yet).
- **Follow-up (Sol nit).** The re-read unit test covers an unusable read on the first tick; a variant with an
  existing baseline would match the end-to-end case more closely.

### CPU test notes

Fable asked for these two scripts in the branch notes (02:58 UTC). `shortkids.sh` is a silent parent that runs
many short busy children; `rusage.py` reads one pid's own and reaped-children CPU, which the helper replaced.

```sh
#!/bin/sh
# Silent parent that runs many sequential busy children, each ~0.3 s.
i=0
while [ $i -lt 200 ]; do
  node -e 'const u=Date.now()+300;while(Date.now()<u){}'
  i=$((i+1))
done
```

```python
import ctypes, sys
# rusage_info_v2 layout (libproc.h): uuid[16], then uint64 fields.
FIELDS = ["user_time","system_time","pkg_idle_wkups","interrupt_wkups","pageins","wired_size",
  "resident_size","phys_footprint","proc_start_abstime","proc_exit_abstime","child_user_time",
  "child_system_time","child_pkg_idle_wkups","child_interrupt_wkups","child_pageins","child_elapsed_abstime",
  "diskio_bytesread","diskio_byteswritten"]
class RU(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8*16)] + [(f, ctypes.c_uint64) for f in FIELDS]
lib = ctypes.CDLL("/usr/lib/libproc.dylib")
tb = ctypes.CDLL("/usr/lib/libSystem.dylib")
class TB(ctypes.Structure): _fields_=[("numer",ctypes.c_uint32),("denom",ctypes.c_uint32)]
t = TB(); tb.mach_timebase_info(ctypes.byref(t))
pid = int(sys.argv[1]); ru = RU()
r = lib.proc_pid_rusage(pid, 2, ctypes.byref(ru))
if r != 0: print("err", r, ctypes.get_errno()); sys.exit(1)
ns = lambda v: v * t.numer / t.denom / 1e9
print("self=%.2fs children=%.2fs" % (ns(ru.user_time+ru.system_time), ns(ru.child_user_time+ru.child_system_time)))
```

## D5 pilot samples (Fable, 2026-12-06 15:31 UTC)

**Ruling.** The B1-19 sanitized workload does not count for the D5 samples: its timings are numbers we chose.
"The pilot project" is the project the pilot will actually run on, and only Chris can name it. Until he does,
the D5 amendment stays open and Fable cannot sign it. No lint step is added to the B1-19 workload for D5.

**Meanwhile.** Timings from a public project, named before the run, may exercise the sampling path under the
pilot preset. They are rehearsal figures and are never entered as D5 samples.

**Conditions on the real samples:**

1. At least one `build_link` sample from a clean state; each sample is marked cold or warm.
2. Taken through the harness under the pilot preset, in a guarded home, timed on the coordinator's monotonic
   clock (wait opened to wait closed).
3. A class the project has no step for is recorded as such (for example "no lint step in the pilot project")
   and keeps its cold-start values. No step is added to produce a sample.
4. Only what sizing needs is recorded: wait class, duration, cold or warm, tool family and date. A private
   project is "the pilot project" in the register, with no name, path or output.
5. The adjustment is applied mechanically: warning = max(proposed, 2 × largest sample), deadline =
   max(proposed, 3 × largest sample).

## Step deadline and handshake (Fable, 2026-12-06 15:36 UTC)

**Repeated-failure step deadline: signed.** It is the `build_link` deadline in force (600 s today), so it follows
any D5 adjustment. Two clarifications for the fixtures:

1. Signatures before the deadline count. At or after the breach, the shape is flagged as soon as the latest three
   failure signatures are identical. Fable corrected the reset rule at 15:38 (below): "a success in between
   resets" was too broad.
2. The 120 s detection window runs from the breach when the latest three are already identical at that moment.

The R4 fixtures read the deadline from configuration, or their hashes are recorded again after D5 closes.

**Epoch-opening handshake: the § 11 row is closed.** It is built and matches § 3.1 (Fable read the code and tests
at `f8f355efaf`). The shared fold now also has the test Fable asked for: a late handshake naming a newer epoch
sets no contact and ends no loss.

Neither ruling gives permission to score. Both go into the register amendment before B1 scoring.

## Step deadline in the live fold (Fable, 2026-12-06 15:38 UTC)

The live fold had no step deadline, so a repeated-failure loop with no open wait could not be flagged. Fable
ruled how it works:

- **Clock.** It runs from the start of the step's current attempt. Only a new attempt or a re-lease restarts it;
  a continuation turn does not. A re-lease always mints a new attempt id, so the fold keys the clock on the
  attempt id. An ended attempt drops the clock.
- **Streak.** Per command label: the latest three closed waits of that label, all failed with one signature.
  - A success of a different label does not break it.
  - A success of the same label resets it, and so does a different signature on that label.
  - No open wait is needed.
  - It does not carry across attempts.
- **When it fires.** At or after the step deadline, while any turn or wait of the run is open. Before the
  deadline, repetition shows nothing new. The existing rule (a breached wait plus three no-progress probes)
  stays.
- **The flag clears** when a later closed wait of that label succeeds or fails with another signature, or when a
  new attempt starts. Edits do not clear it.
- **Recorded limitation.** A loop spread across many short attempts is not flagged.

Built in the shared fold (`FACTORY_STEP_DEADLINE_MS`, the projection's `stepAttempts`) with Fable's six tests in
`packages/shared/src/factoryActivity.test.ts`. It goes into the register amendment, which needs Fable's
signature. It does not give permission to score.

## Clock start, command keys and long-hang trials (Fable, 2026-12-06 15:55 UTC)

Fable ruled from the manager's summary. Fable did not read `7abfabf8c6`, Sol's findings or the trial figures, and
no second reviewer checked them. These rulings give no permission to score. The command-key rule and the
harness-settings rule go into the register amendment, which needs Fable's signature on the new blob before B1
scoring.

**Sol's disputed S1 (when the step clock starts): option A.** The clock starts at the attempt's first event.
`7abfabf8c6` is merged locally into `factory/integration` as `5ef65f0751`. Conditions:

1. Scored measurements use the attempt's first event as the start, so the definition and the measurement agree.
2. Every qualification report shows the gap between registration and first event for each trial. If a gap is
   ever more than a few seconds, Sol's fix goes back to Fable.
3. Sol's S3 (old step-keyed streaks after the upgrade) stays in the ledger as a deferred follow-up.

**Repeated failures are counted per command, not per coarse label: option B.**

- The streak is keyed on an HMAC of the trimmed command string, under a random secret made for each request.
  The key is never displayed or exported. It must not appear in the panel, in captures, in fixtures or in any
  report.
- The displayed label stays coarse.
- Commands match exactly after trimming, so the same script with different arguments is a different command.
- The same key decides resets. A success of the same command resets its streak; a success of another command
  does not. This replaces "label" in the 15:38 ruling. The signature rule is unchanged.
- At least one of the five R4 repeated-failure loops per harness uses script names outside the allowlist that
  share one coarse label, for example `npm run build:link` and `npm run verify`.

**750 s hang trials: accepted, with three conditions on harness settings.**

1. Every scored run records the harness settings next to the model.
2. The hang suite (R4) and the quiet suite (R5) use the same harness settings.
3. The B1 report says that the Claude trials ran with raised Bash timeouts (1,200,000 ms) and what Claude's
   default would have done.

The trial itself (unscored, 2026-12-06 15:38–15:52 UTC, a 750 s silent `npm run build:link` that then exits 0):

| Harness | Settings                                                                                         | Result                                              | Appears stuck at                                                                       |
| ------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Claude  | claude-haiku-5-5; `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` = 1,200,000 (`--settings`) | Ran in the foreground for 750 s and reported exit 0 | 633.0 s after the wait opened (first probe after the deadline saw npm's header output) |
| Codex   | gpt-6-luna; no change                                                                            | No command timeout fired; reported exit 0           | 621.5 s after the wait opened                                                          |

Registration to first event: 1 ms for Claude and 0 ms for Codex (the handshake goes out with the registration).
Probes ran every 10 s from the deadline with no unknown result.

## Display latency measurement (Fable, 2026-12-06 16:59 UTC)

Fable ruled as Chris's single delegate. The ruling was made from the integration manager's summary and D8, without reading the
panel code and without a second reviewer. It permits building the R3 client but not scoring. The sequence marker
and the miss rule go into the register amendment before B1 is scored.

**Option A: measure the real `FactoryActivityPanel`.** Option B, a separate test client that renders the panel's
view, does not satisfy R3 and D8. It may be reported next to A as a cross-check, never in place of it.

- **Sequence marker.** The panel's root element carries the highest event sequence it renders in a `data-*`
  attribute. The attribute is written in the same render that shows the event, and holds a number only. The
  harness watches the attribute and takes the next `requestAnimationFrame` as the paint. Text matching is not used.
- **Conditions.**
  1. A sample ends at the first paint whose rendered sequence is greater than or equal to the event's sequence.
     Events painted in the same frame share that paint time.
  2. The set of meaningful events is fixed from the event data before any paint is looked at. A meaningful event
     that never painted is a miss and counts against p95. It is never dropped.
  3. The clock that timestamps the paints is the one calibrated: the offset rounds run inside the browser page,
     not in a separate Node process.
  4. D8 calibration applies:
     - the offset uncertainty must be 250 ms or less at the start;
     - the offset is measured again at the end, and a shift of more than 250 ms voids the session;
     - the uncertainty is added to every sample.
  5. The page runs a built web app, not the dev server.
  6. The report states the setting: headless Chromium, the page in the foreground, on the pilot Mac. A background
     window is not covered.
- **Sign-in.** Pairing inside the guarded pilot home is acceptable, with a session made for the test and never
  Chris's own.
