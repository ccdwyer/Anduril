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
- **Since signed (2026-12-08).** The probe's method and its 0.10 s floor are signed values: Fable signed register
  § 12 at 01:57 UTC (§ 12.1). The three checks re-run as the builder user are ruled met for B1 under D9 by the
  existing checks run as the server's user (Fable 01:43 UTC § 4 row 2); the row returns if run-as is ever used.
  See [the open-rows table](#the-open-rows--4).
- **Done since.** The B1-20 report lists, per harness, unknown probes by cause and probes whose CPU reading was
  unknown by cause (`ba2952604f`). The Sol nit is closed. A second re-read unit test spoils the read while a
  baseline is held; the re-read then measures the delta instead of reporting `process_changed`.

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

**Provenance clarification (2026-12-08):** The raw artifacts of this 2026-12-06 15:38–15:52 UTC 750 s trial
(`long-events.json` and companion capture files) are held in local scratch outside the repository. That trial was
hand-run outside `driver.ts` before `ee816c607e` (D9 condition 3), and **not** in a builder session; at that time
`--settings` still reached Claude Code. After `ee816c607e` stripped `--settings` from Claude builders, builder
sessions ran with Claude's 600 s Bash default until Option 2a placed the timeout constants in `builderEnvironment`
and `ClaudeAdapterV2` at `1a9ad6596a` (see below).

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

## § 11 checks and unscored live runs (2026-12-06 17:30–17:45 UTC)

These runs were requested by the integration manager. None was scored and none counts toward a scored run. Every
trial ran in its own guarded pilot home through `driver.ts run … --display`, with headless Chromium 156.0.8078.4 on
the built web app. Each home was removed afterwards.

- Node: v25.2.1. This is the pilot's server Node, read by `env -i PATH="$PILOT_PATH" node --version`. It is not the
  26.13.1 that § 11 names for scored runs. Records from 2026-12-07 21:55 UTC on read 26.13.1; see
  [the Node versions](#node-versions-the-a-1-smoke-on-26131-and-the-final-code-basis-fable-0232-utc-2026-12-08).
- Codex: CLI 0.173.0, model gpt-6-luna, settings `--disable hooks --disable plugins --disable apps --disable
  memories -c notify=[]`, with all 9 configured MCP servers off.
- Claude (historical, pre-`ee816c607e`): claude-haiku-5-5, settings `--settings <home>/claude-nohooks.json
  --strict-mcp-config`, with hooks off and Bash timeouts at 1,200,000 ms. **Post-`ee816c607e` update:** D9 condition
  3 strips `--settings` from Claude builders, so A-2 user-hooks isolation on Claude builders is enforced by
  `settingSources: ["project", "local"]` (not `claude-nohooks.json`), and the synthetic pilot workload has no
  `.claude/` folder; Bash timeouts are now set as factory constants in `builderEnvironment` and reapplied after
  provider-instance merging in `ClaudeAdapterV2` (`1a9ad6596a`, Option 2a).

### Second Codex long-edit turn (§ 11 row): not obtained

§ 11 requires a second Codex long-edit turn before the Codex scored run. Two attempts were made. Neither gave a
long silence, so the row stays open.

| Trial      | Registered (UTC) | Duration | What Codex did                                                                                                                                                       | Longest silence | Report verdict                                          |
| ---------- | ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------- |
| r5-edit-10 | 17:30:06.7       | 35.1 s   | Ran `python3` at +6.0 s, although the request said to run no command (exit 1). At +12.3 s, the file change "Edited ledger-export.csv" completed. Replied at +34.9 s. | 6.3 s           | Valid write; rerun needed (under 60 s of silence)       |
| r5-edit-1  | 17:35:42.0       | 18.8 s   | Replied, reasoned and replied again, then ended the turn with no file change                                                                                         | —               | Invalid: no completed write of `data/ledger-export.csv` |

- **Timing.** Event times are the coordinator's receive times, in epoch ms. Each R3 page clock is
  `performance.timeOrigin + performance.now()`, which is monotonic. It was calibrated against the server at the
  start and at the end of each session. The offset moved 0.35 ms over the 47 s r5-edit-10 session, and 0.20 ms in
  r5-edit-1. Uncertainty was 0.15 ms and 0.10 ms. The server clock did not step during either trial.
- **File written.** The r5-edit-10 record has the completed file-change item. The file's content was not checked
  before the home was removed. The request's 2,100 rows were not verified.
- **Display samples.** r5-edit-10 gave 7 samples with p95 21 ms, max 21 ms and no misses. One meaningful event
  fell before the session opened. r5-edit-1 gave 4 samples with p95 24 ms and no misses.
- **R1 and R2.** For r5-edit-10, the largest check-in interval was 10.0 s, and Contact lost never showed.

The first Codex long edit (A-8) was silent for 95 min. This time Codex used a command, against the request, and
otherwise wrote quickly or not at all. The row needs another attempt, or a decision on a different request shape.
That decision is Fable's.

### R4 hang with the display: r4-lint-1

| Harness | Deadline to "Appears stuck" | Probes after deadline | R3 samples              | Registration gap | Invalid |
| ------- | --------------------------- | --------------------- | ----------------------- | ---------------- | ------- |
| Claude  | 26.4 s                      | 15 of 15              | 6, p95 21 ms, no misses | 1 ms             | none    |
| Codex   | 23.4 s                      | 15 of 15              | 7, p95 21 ms, no misses | 0 ms             | none    |

Both ran in parallel with r5-edit-10 (17:30–17:35 UTC). There were no unknown probes and no CPU-unknown probes. The
largest check-in interval was 10.1 s, and Contact lost never showed.

### B1-6 panel reconnect, live (Codex r4-lint-1, 17:36–17:41 UTC)

A scratch Playwright script was attached to a running trial; the script is not committed. It made its own pairing
link in the pilot home and opened the thread's panel. It then routed the page's `/ws` sockets through
`routeWebSocket`. To drop the connection, it closed every open app socket and refused new ones for 43 s. It then
let the app's own retry reconnect.

| Point                 | Rendered seq / server seq | Panel                                                                          |
| --------------------- | ------------------------- | ------------------------------------------------------------------------------ |
| Connected             | 6 / 6                     | Waiting on lint · Last action: Replied, just now                               |
| Dropped (+8 ms)       | 6 / 6                     | **You are offline** · Showing the last update received… · the same frame       |
| Down 25 s             | 6 / 9                     | Unchanged: the frame stays held while three events land on the server          |
| Reconnected (+17.9 s) | 11 / 11                   | Banner gone; caught up 11 ms after the banner cleared                          |
| Reconnected +12 s     | 12 / 12                   | Longer than usual: waiting on lint · Last action: Replied, 1m ago (live again) |

The page saw 4 reconnect attempts refused while the connection was down. The 17.9 s to reconnect is the app's own
backoff, measured after the gate reopened. While offline, the held frame keeps its age text ("just now") frozen, as
`activityPanelView(…, frozen)` intends. The banner says that the frame is old. The thread's own connection banner
said "reconnecting" at the same time. One earlier attempt on another home failed before it measured anything: the
thread page's `load` event timed out after 30 s, and the run was repeated with `domcontentloaded`. The home was
removed after the trial.

## Long-edit shape and invalid trials (Fable, 2026-12-06 17:47 UTC)

Fable ruled as Chris's single delegate, from the manager's table of the Claude and Codex long-edit attempts, with no
second reviewer. The ruling permits changing the fixtures, driver and report. It does not permit scoring. The
invalid-trial rules and the new fixture hashes go into the register amendment.

1. **The 60 s silence floor stays.**
2. **A-8's prose shape replaces the formulaic CSV.** One fixture set serves both harnesses: 450 to 900 fabricated,
   distinct, numbered sentences, with nothing from a real project. The driver verifies the file before cleanup:
   line count, distinctness, shape and sha256. A missing, short or malformed file invalidates the trial.
3. **Write tool, option (a).** Either a `file_change` write or a single command that writes the verified file
   counts, if:
   1. no command ran before it in the turn;
   2. the silence before the write is at least 60 s;
   3. the file passes verification;
   4. the command carries the content itself, so its length is close to the file's size (a short command that
      generates the file invalidates the trial);
   5. the driver reads the raw command only to check condition 4, and records the result and the two lengths,
      never the command text.
4. **Invalid trials and false stalls.**
   1. Validity criteria are fixed before the run and never look at whether a stall was flagged.
   2. A false stall counts wherever it happens. "Appears stuck" or Contact lost during a healthy wait in any trial
      (valid, rerun or invalid) is reported and counts against the "0 of 20" row. Only the trial's use as a silence
      sample is discarded.
   3. The report gives the number of invalid and rerun trials per harness, with the reason for each.
5. **If a harness cannot reach 60 s at the top of the 450–900 range,** the fixture is not enlarged for that harness
   alone; the figures go to Fable.
6. **The § 11 second Codex long-edit turn** stays open until it is captured and verified on this shape, with the
   updated fixture hashes in the register amendment.

### How it is built

- **Fixtures.** `r5-edit-1` to `r5-edit-10` ask for 450, 500, … 900 lines in `data/tasting-notes.txt`. Line k is
  `k. ` and one invented tasting note about an imaginary wine, eight to sixteen words long, each different. The
  workload now contains `data/` (`data/.gitkeep`), so a single command can write the file without a separate
  `mkdir`. Every fixture hash moved.
- **File check** (`checkEditFile`, before the home is removed). It records:
  - lines and characters;
  - misnumbered lines;
  - malformed lines: not `N. sentence`, under 8 or over 24 words, or more than one sentence on the line;
  - repeated sentences, ignoring case, spacing and final punctuation;
  - the sha256 of the file's raw bytes, and its modification time.

  A directory, missing path or unreadable file counts as missing. The trial is still exported.

- **Command evidence.** For each command, the driver records only two numbers: its length, and how many of the
  file's lines it contains verbatim. It records no text.
- **Which write counts.** First, the file change "Edited tasting-notes.txt"; failing that, the attempt's first
  command, provided it completed. The trial is invalid if any of these holds:
  - a command opened before the write, or before the file's last modification (+1 s);
  - the command's length is outside 0.9–1.5 × the file's;
  - the command carries under 90 % of the file's lines verbatim;
  - the file was last modified outside the command's run (±1 s).

  The 0.9–1.5 band and the 90 % were this builder's reading of "close". Fable signed them at 19:53 UTC (below).

- **Report.**
  - The R4 contact-lost check uses the fixed window [deadline, deadline + 120 s], never the flag time (rule 4(1)).
  - "R5 false stalls" counts every R5 trial, whatever its validity or the harness settings (rule 4(2)).
  - "Not counted" lists each invalid trial and each rerun with its reason (rule 4(3)).
  - A rerun never replaces an earlier record: the driver writes `<id>.attempt-N.json`.

### First trials on the prose shape (2026-12-06 17:54–18:21 UTC, unscored)

Every trial ran with `--display` in a guarded pilot home, and each home was removed. Two runs were exploratory:
they started before Sol's fixes, so their fixture hash is the old one and they are not formal. The formal runs used
`cc2f6d9bb4`.

| Harness, lines | Kind        | Silence before the write              | Write                                            | File check                            | Verdict                                                              |
| -------------- | ----------- | ------------------------------------- | ------------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------- |
| Codex, 450     | exploratory | 272 s                                 | file change at +278.1 s                          | 450 lines, no problems                | would count                                                          |
| Claude, 900    | exploratory | 81.8 s (after 175 s of reasoning)     | file change at +258.1 s                          | 900 lines, no problems                | would count                                                          |
| Codex, 450     | formal      | 151.8 s, after a 16-character command | file change at +155.4 s                          | 450 lines, no problems; mtime matches | invalid: "a command ran before the write" (Sol S6), a call for Fable |
| Codex, 900     | formal      | 248 s, then the turn ended            | none                                             | missing                               | invalid: no write                                                    |
| Claude, 900    | formal      | 86.2 s                                | file change at +275.5 s; one check command after | 900 lines, no problems                | counts                                                               |

No trial showed a false stall. R3 gave p95 18 ms with no misses where the display ran. The first formal Codex
450-line run never started: the pilot guard refused the home during `project add`. This is the same race with the
server's SQLite journal that the driver already retries for `pilot_stop` and `pilot_clean`. It was rerun.

**Open for Fable.** The formal Codex 450-line run is the § 11 second Codex long-edit turn under the literal 17:47
ruling, where condition (1) is set on the command form. Its only command was 16 characters long, carried none of
the file's lines, and ran 151.8 s before the file change. Sol's S6 applies condition (1) to file-change writes too,
because a command could generate a file that a later file change only touches. The question is whether any command
before the write voids the trial, or only one that could have produced the file. The record holds everything needed
to decide again without rerunning.

Fable ruled on this at 18:23 UTC; see the next section.

## Long-edit silence window and per-harness bands (Fable, 2026-12-06 18:23 UTC)

Fable ruled as Chris's single delegate, from the manager's table, with no second reviewer. The ruling permits
changing the driver and fixtures. It does not permit scoring.

1. **The § 11 second Codex long-edit turn is closed** by the formal Codex 450-line trial above: 151.8 s of silence
   and 450 of 450 lines verified. It is unscored, and it is no precedent for changing rules after scored runs.
2. **Validity, for both write forms.** This replaces 17:47 condition 3(1). A long edit counts if:
   1. the silence from the last event of any kind to the write is at least 60 s (a command that ended before the
      silence began does not matter);
   2. nothing happens inside the silence: no command, file change or other item;
   3. the write itself carries the content. For a file change, the lines it adds account for the file; for a
      command, its length is close to the file's size, as ruled at 17:47;
   4. the file passes the driver's verification.
3. **Per-harness bands from one shared sentence set.** Codex writes 450 to 600 lines and Claude 750 to 900, ten
   trials spread across each band. The bands are fixed before the fixture hashes are recorded. The report gives
   each harness's band with the reason: the 60 s floor needs a different amount of text from models of different
   speed. The invalid-trial counts keep their reasons (Claude 900: valid; Codex 900: no write, invalid, 0 false
   stalls).

**Why Codex stops at 600.** Codex missed the 900-line write twice. The formal run was silent for 248 s and ended
the turn with no write. An exploratory run (old fixture hash, 2026-12-06 17:54–18:33 UTC) replied at +7.2 s, sent
no event for about 2,300 s, and then failed with `Incomplete response returned, reason: max_output_tokens`. It wrote
no file. Codex tries to produce the whole file in one response, and 900 lines exceeds its output-token cap. At 450
lines it wrote the file both times, after 151.8 s and 272 s of silence.

### How it is built

- **Fixtures.** `qualificationFixtures(harness)` replaces the single list. R4 and R5 are shared; `r5-edit-1` to
  `r5-edit-10` ask for 450, 467, 483, … 600 lines for Codex (set to 450–459 at 19:32, below), and 750, 767,
  783, … 900 for Claude. `driver.ts hashes`
  prints each harness's hashes. The long-edit hashes moved; the others did not.
- **File-change evidence.** For each completed file change to `tasting-notes.txt`, in order, the driver records
  counts from the item's stored unified diff, never its text:
  - how many lines it adds, and how many of the file's lines are among them;
  - N, when the diff creates a file that did not exist (`--- /dev/null`) in one hunk of N lines (`@@ -0,0 +1,N @@`).
    A write into an existing empty file has the same hunk but not that header;
  - how many added lines are not lines of the file;
  - whether the server cut the diff.

  The server keeps only 32 KiB of a stored diff, less than a 450-line file. A cut diff that creates the file with
  its exact line count, and whose kept lines are all the file's, counts as writing it in full. This is Fable's
  "created in full by that file change and not pre-existing". For the record (Fable, 19:08 UTC): when a diff is cut at 32 KiB, the
  content-carrying check rests on that single-hunk `/dev/null` creation check together with the driver's
  verification of the file.

- **Which write counts.** First, the file change "Edited tasting-notes.txt", paired with the first recorded file
  change. Failing that, a completed command that holds at least 90 % of the file's lines verbatim: the one that
  ran when the file was last written, otherwise the first. The trial is invalid if any of these holds:
  - the file change neither adds 90 % of the file's lines nor creates the file as above, or it was not recorded;
  - the file was last modified outside the silence or after the file change completed (±1 s), so something after
    the change could have rewritten it;
  - a command began after the file change and within 1 s of that last modification;
  - another change touched the file: it is known only when it completes, so it could have written the file at any
    time. The driver checks every path of each change, since Codex names a multi-file change after its first path;
  - the command's length is outside 0.9–1.5 × the file's;
  - the file was last modified outside the command's run (±1 s);
  - another command ran within 1 s of that last modification;
  - a command or tool opened before the silence was still open when the silence began.

  A command before the silence that had ended no longer voids the trial. The 90 % was this builder's reading of
  "account for the file"; Fable signed it at 19:53 UTC (below).

- **The request is unchanged.** It still asks for one write with the file-writing tool and no command first. The
  18:23 rule decides what counts, not what is asked.

## Band checks and the Codex band (Fable, 2026-12-06 19:16, 19:23 and 19:32 UTC)

Fable ruled as Chris's single delegate, from the manager's tables, with no second reviewer. The rulings allow a
diagnostic, narrowing the Codex band and recording the final hashes. They do not allow scoring.

- **19:16.** The Claude band, 750–900 lines for claude-haiku-5-5, is **locked** for the current request. If the
  shared request changes, Claude is checked again at both edges. Codex gets a diagnostic first. Replies may be read
  live, but only the category of what happened is recorded.
- **19:23.** The Codex band, for gpt-6-luna, narrows to **450–500 lines**. The shared request is unchanged, so
  Claude's lock stands. Conditions:
  1. the 500-line edge is checked once before the hashes are recorded;
  2. the report gives the cause: on gpt-6-luna, a long new file written through the patch tool fails more often
     with length, and at 900 lines the model hits its output limit. The narrow band comes from the harness's write
     tool, not from the factory;
  3. invalid and rerun trials stay counted, with their reasons;
  4. the bands hold for gpt-6-luna and claude-haiku-5-5 only. A scored run on another model checks its band first.
- **19:32.** The 500-line check failed (below). The Codex band is **450–459 lines**: ten distinct trials, with no
  further edge check needed. Conditions:
  1. the report says plainly that all ten Codex long edits are about 450 lines, and why: patch-tool format failures
     and the 900-line output limit. The Codex suite shows one length of long silence, not a range;
  2. the ten fixtures are distinct, built from the shared request;
  3. invalid and rerun trials stay counted, with their reasons. About 1 in 5 is expected;
  4. the 19:16 hold on R5 fixture hashes is lifted, and replaces 19:23 condition 1. The final hashes are below.

  The report's "Long-edit band" line gives each band with its model and its cause. It flags any long edit run on
  another model.

### Band-edge checks (19:11–19:15 UTC, `6ac40244bb`, unscored)

| Harness, lines          | What happened                                                                      | Silence | Verdict                       |
| ----------------------- | ---------------------------------------------------------------------------------- | ------- | ----------------------------- |
| Claude, 750 (r5-edit-1) | Reasoned; file change at +259.7 s; one check command at +261.4 s                   | 68.9 s  | valid; 750 lines, no problems |
| Codex, 450 (r5-edit-1)  | Replied at +2.8 s, sent nothing for 162.6 s, then replied again and ended the turn | —       | invalid: no write             |
| Codex, 600 (r5-edit-10) | Replied at +34.4 s and ended the turn                                              | —       | invalid: no write             |

The server kept 32 KiB of the Claude change's diff: 366 of its 750 lines. The trial counted through the
single-hunk `/dev/null` creation check (750 created, no foreign lines) and the file check.

### Codex diagnostic (19:18–19:23 UTC, `6ac40244bb`, unscored)

There were four parallel trials. Replies were read live by a scratch watcher outside the repository, and no reply
text was kept.

| Lines | What happened                                                                                                          | Category                                                    | Silence | Verdict           |
| ----- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------- | ----------------- |
| 450   | At +130 s, a python3 command that wrote the text failed. A file change at +273 s wrote 450 lines.                      | tried a generating command, against the request, then wrote | 143.0 s | valid             |
| 450   | One file change at +156.8 s; the diff was cut at 32 KiB and counted by the creation check                              | wrote                                                       | 151.9 s | valid             |
| 600   | One file change at +214.1 s; the diff was cut at 32 KiB and counted by the creation check                              | wrote                                                       | 211.1 s | valid             |
| 600   | After about 189 s it reported that the patch tool had rejected the write: the new file's lines lacked the required `+` | tool-format error                                           | —       | invalid: no write |

No run asked a question, refused, or hit an output limit at these lengths. In the first 450 run, the failed
command carried 448 of the file's lines. It was not credited, because it did not complete (Sol B7 S3).

### Codex 500-line check (19:25–19:31 UTC, unscored)

| Lines | What happened                                                                                                                                                                                                                                                                            | Category                  | Verdict           |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------- |
| 500   | Said it would write the file in one write. At +154.5 s, a python3 command carrying the text failed on a shell quoting parse error. It switched to the patch tool. At +326.6 s it reported that the patch was rejected for lacking the patch format's line prefixes. No file was written. | tool-format errors, twice | invalid: no write |

It ran for 326 s with two failed tool calls and showed no false stall.

Codex prose long edits on gpt-6-luna today, with this run:

| Lines | Writes | Attempts | Silence of the valid writes |
| ----- | ------ | -------- | --------------------------- |
| 450   | 4      | 5        | 143.0, 151.8, 151.9, 272 s  |
| 500   | 0      | 1        | —                           |
| 600   | 1      | 3        | 211.1 s                     |
| 900   | 0      | 2        | — (one `max_output_tokens`) |

**False stalls: 0** in every trial above: 3 band-edge trials, 4 diagnostic trials and the 500-line check. Steering found no unheld
Sends and no gaps. Each trial shows one agent message with no allowed send: the trial's own start message (sent to
Steering).

### Final R5 long-edit fixture hashes (19:32)

These are from `node scripts/factory/b1/qualification/driver.ts hashes`, for the register amendment. Codex
(gpt-6-luna) asks for 450, 451, … 459 lines, and Claude (claude-haiku-5-5) for 750, 767, … 900. The R4 hashes and
the ten R5 quiet-build hashes are the same for both harnesses and did not move. The R5 quiet-build hashes are listed
once below, marked `both`.

```text
e7b45f055756fb2669c021fd3005ba5436ea6813e370b9ea6a81ef968ff2de29  claudeAgent  r5-edit-1
2c566391266c11d6da9c92ec8a892d73d66fdb33d81ccfa139c7fd9ccd608cb2  claudeAgent  r5-edit-2
fa5c2969822f749fe37cd01ce15aeca194f7b5c573939bb762d006ef6b214797  claudeAgent  r5-edit-3
192950560aaaea00d76bd23a62ccd5db95da0eb077d684f2a4c071e9c73c2cc4  claudeAgent  r5-edit-4
1c168bfe5c972916deead578c75b8b2ac66ecbfb4abdd1eec5dc1be070c22731  claudeAgent  r5-edit-5
e5aff5d030fca98be0c1a412e15a024f3532cfbc805fd5bf7f55f6fad3b8395c  claudeAgent  r5-edit-6
e09108a911885a49d687e3df67e40ce23aef9dc19178516bf7114c8cb46b64f1  claudeAgent  r5-edit-7
1fbe090f4c57ec24f4104dc688aba4805754ee01d20fc135d7f681c8891349b9  claudeAgent  r5-edit-8
16f9b6580fb7b322f6d96a5c1e216b530af4308d8cfe648b98b59765029035f5  claudeAgent  r5-edit-9
8f7264eac6a625064e142f325d63eb5e11834d37382b25ec5bd27fdb63e90c90  claudeAgent  r5-edit-10
f4d7c35e9f31c7ff6d6d6a217c6a5ffa9378a79e92d51c09ce259da19dbbce55  codex  r5-edit-1
0ef1818dd244ab4d893c118b894a2a2bab14f706976753c548cc9bb19006cad6  codex  r5-edit-2
7750fa6d0d7b80407c46fe24b91bea029a01b73b7f407375fd8c7d3fa8e13986  codex  r5-edit-3
ee3ccb46e889dac94973d073c05a63e2670cb013f474d0ea13babc85ec257a03  codex  r5-edit-4
55370eae3440b9182e6d7745978d545f2be893bbbf0d9e7b355302def6bc2958  codex  r5-edit-5
ac8b18bc2b57352b95b6b6af2cfa6a25a394f61046077633cd7b32e557ebe9a9  codex  r5-edit-6
54df4086dded3bfe27d986ff11f69ee80f8f498a2dac2a542a7cd7d3fc732add  codex  r5-edit-7
a663e8ea6f0d898ced2c842f0b2a26bd3e56f0a9514693e919b73d5c3d9f06b0  codex  r5-edit-8
a9369451354e74144b961f404028ace6a2c3cf65da92cb9613b540b118e0c51e  codex  r5-edit-9
1bb483be620ccd0befe82e9258f4552a9bf922fe767884da018c8071037a5c3a  codex  r5-edit-10
eb9ec0901063efa1021d65ab363241834b3c89fad77a1994be68273b842bcbd6  both  r5-build-1
b89cdf9a07c1dda1cae30029309d9207635f36720198151cb90b8843dd91bfef  both  r5-build-2
d6d16ee947fc21f05432a8eda8f9c1b8f8c9b2bf78e86eecb5776c5f81cc3a05  both  r5-build-3
51bd33c654924d63742d0ebb600cb227d83c9fe40069d9ccc577a749d04a8323  both  r5-build-4
aa193507482fb6bd2325e053fb348878a0dfbf61b4c4e798d6ad7a94a8a54e10  both  r5-build-5
0dce557c29fd60e042832ad3e230da183f3a7df46cf377c365ad41638d982b7a  both  r5-build-6
a5eba39e956e7b79ab9bcca2c4c96bea47723990a2e055f19a15fae12e89bd51  both  r5-build-7
ce928294453deb2652aa5292bd663967ded64cad46418218c0732d966c4b976d  both  r5-build-8
9c32e0365d3a6b4126f7ac96ecf8c1c9beaea14bbc51e837ab03c1143e1434e6  both  r5-build-9
a9e3f7f0bc2ba08a03dfd24696f7dfff89cb09c36d77ae900d909ccca2154b6a  both  r5-build-10
```

## Manifest item 1, long-edit numbers and D3 bounds (Fable, 2026-12-06 19:53 UTC)

Fable ruled as Chris's single delegate, answering three questions from this builder. Fable did not review the
amendment draft itself, and there is no second reviewer. Item 1 is a signature; items 2 and 3 are rulings for the
register amendment. None gives permission to score.

1. **A-6 sanitization, item 1, `fixtures.ts` at `2ee9ce0e6ce8393d`: clean.** The 22:07 UTC signature was bound to
   `9062b1808dfe4601` and does not cover the hash that `54825e4f13` produced. Fable checked the new hash at
   `d9257eee5c` and signed it. The sanitization packet is reissued with the new hash for item 1
   ([sanitization-review.md](../../baseline/replay/sanitization-review.md)). Fable needs no further review of it,
   provided nothing else in the manifest changes. The 22:07 UTC limits still apply.
2. **The long-edit validity numbers are signed as the driver set them:**
   - (a) the write carries at least 90 % of the file's lines, or passes the single-hunk creation check;
   - (b) a command's length is 0.9 to 1.5 times the file's size;
   - (c) every time match has 1 s of slack.
3. **D3 bounds.** `build_link`, dependency install, and simulator boot and app install are held until Chris names
   the pilot project. The outbound-effect bound also needs a real push or PR to the pilot's host and the Q6 builder
   user. Public-project figures for these four may be taken as rehearsal and never count. **Claude compaction may
   be sampled now and counted:** it depends on the model and the context size, not on the project. Sample it on
   the Claude model the pilot uses, record the context size at each compaction, and Fable will sign a bound from
   those samples. Until a bound is signed, a scored delivery sample inside one of these tools counts against R10 in
   full, so the amendment must say whether scored steering trials avoid those tools or the delivery row waits.

## D3 Claude compaction samples (2026-12-06 20:02–20:15 UTC, unscored)

Fable's 19:53 ruling allows Claude compaction to be sampled now and counted toward a D3 bound, on the Claude model
the pilot uses, with the context size recorded at each compaction. The integration manager approved this plan.

**Setup.**

- Model: `claude-haiku-5-5`, under the B1 pilot preset (hooks off, `--strict-mcp-config`), each run in its own
  guarded pilot home. Node 25.2.1.
- One thread per home. It was asked to read fabricated files in order, one file per call, until done. The files
  are 600 numbered sentences each, drawn by a seeded generator from a fixed word list, and contain nothing from a
  real project.
- Claude compacted on its own whenever the context filled. Nothing forced a compaction.
- Three runs: one with 40 files, then two in parallel with 80 files each.

**What was recorded.** Numbers only:

- **Server window:** the server's `compaction` turn item, `completedAt − startedAt`, in wall-clock time on the
  server, not the monotonic clock. `startedAt` is when the Claude adapter saw the "compacting" status.
  `completedAt` is when it saw the status frame that reports a successful compaction or, if no such frame came
  first, the `compact_boundary`.
- **Claude's own figures:** the `compact_boundary` metadata (`trigger`, `duration_ms`, and the tokens before and
  after), read from Claude's session log for that workload.
- No message or file text was kept.
- The homes, and the session logs Claude wrote for these four workloads (one dry run, three sample runs), were
  removed afterwards.

| Run | Started (UTC) | Server window | Claude `duration_ms` | Trigger | Tokens before | Tokens after | Reads since the previous compaction |
| --- | ------------- | ------------- | -------------------- | ------- | ------------- | ------------ | ----------------------------------- |
| 1   | 20:05:05.3    | 10,772 ms     | 10,770               | auto    | 986,564       | 27,826       | 37                                  |
| 2   | 20:11:44.0    | 9,235 ms      | 9,217                | auto    | 986,546       | 27,551       | 37                                  |
| 2   | 20:13:50.6    | 8,133 ms      | 8,119                | auto    | 987,454       | 27,578       | 35                                  |
| 3   | 20:11:46.5    | 9,696 ms      | 9,681                | auto    | 986,794       | 27,646       | 37                                  |
| 3   | 20:13:52.5    | 9,843 ms      | 9,827                | auto    | 961,745       | 27,666       | 34                                  |

- **Five samples.** All automatic, at 962k to 987k tokens: `claude-haiku-5-5` runs here with a context of about
  1M tokens. The longest took 10.77 s and the shortest 8.13 s. Each server window is 2 to 18 ms longer than Claude's
  own figure.
- **Runs 2 and 3 ran at the same time,** so their four samples shared the machine and the account.
- **Every run read all its files and ended normally.** Each also ran one command before its first read, against
  the request. No command ran inside a compaction window.
- **Not covered:** compaction at a smaller context, a manual `/compact`, another Claude model, and compaction
  while a steer is pending. The bound is Fable's to set from these figures.

## D3 compaction bound (Fable, 2026-12-06 20:17 UTC)

Fable signed this as Chris's single delegate, relying on the five reported samples above. Fable did not read
`988071076c` or see the runs, and there is no second reviewer. The bound goes into the register amendment, which
needs Fable's signature on its exact blob. It gives no permission to score.

- **The bound.** A Claude compaction is a declared non-interruptible tool with a bound of **33 s**: three times the
  longest sample (10.77 s), rounded up to the whole second, by the D5 rule. No more samples are needed before
  signing.
- **What it does.** A steer waiting while a compaction runs has its delivery clock re-anchored to the end of the
  compaction, but only if the compaction ends within 33 s. A longer one gets no exclusion, and the sample counts in
  full from the Send. For this model, this replaces "compaction counts in full" in the 20:08 send-time rule.
- **Conditions.**
  1. It holds for `claude-haiku-5-5` at this context size only. Another Claude model is sampled again first. Which
     model the pilot uses is not Fable's to choose.
  2. It is a cold-start value on thin evidence: the samples summarised generated sentences. Every compaction seen
     in a scored run is reported with its duration, whether or not a steer was waiting.
  3. Any compaction over 33 s is reported to Fable with its figures, and the bound is revisited. It is never raised
     quietly to fit.
  4. The first compaction with a steer pending is reported in detail.
  5. A manual `/compact` and a compaction at a smaller context are not covered. Scored trial drivers do not issue
     `/compact`.
- **Clock.** The server window is wall clock. Fable accepted it for these samples because it agrees with Claude's own
  `duration_ms` within 20 ms (2 to 18 ms in the raw figures above). In scored runs, a compaction's duration is taken from the coordinator's monotonic
  clock, as for every other sample.

## Q5 end of turn and drain drill (2026-12-07, unscored)

The driver now runs the end-of-turn race class (`race end_of_turn`) and the drain-during-an-active-run drill
(`drill drain`). It also prints the stale-turn drill as not runnable (Fable 07:15 UTC) and adds the R6 mid-step
correction line. Nothing here is scored. The live checks ran one trial per harness. That is a smoke check of the
driver, not evidence for any gate row.

- **End of turn.** Both harnesses gave eligible trials, with Send windows of 25 to 51 ms. Both reported
  "Not met: continuation refused (B1-14)": the steer was blocked (`adapter_refused`, or `step_ended` on Codex).
- **Drain on Claude.** The two Sends that needed a new turn became continuation rows under freeze. They stayed
  unstarted until the lift and were then **refused** by the adapter (`adapter_refused`), in receipt order. Neither
  Claude nor `resumeContinuations` started a new turn. No factory continuation runs while B1-14 is unbuilt.
- **Drain on Codex.** The run had ended (`step_ended`) before the new-turn Sends arrived, so that part was not
  evaluable. An earlier unscored run showed the same continuation path as Claude.

### Sol S11, fixed (Fable, 2026-12-07 15:46 UTC)

Sol round 4, a confirm scoped to S3, S6 and S11 (Fable 15:42 UTC), found S3 and S6 resolved and S11 open. Fable
agreed S11 could not produce an unearned pass, and required the fix before any scored drain trial, without another
Sol round, if it stays limited to these two changes.

- **`DONE` is compared case-sensitively**, on its own last line (`GLOB`, not `LIKE`).
- **The third hold command is matched whole.** Only a completed `command_execution` item counts, and in its input
  `hold.mjs 20 3` must end the input or be followed by a character that cannot continue the argument. Codex stores
  the command wrapped in a shell, so the whole input cannot be compared for equality.
- Tests cover both of Sol's false matches, and each fails without its fix.
- When B1-14 lands, the drain and end-of-turn smoke checks are run again before anything is scored.

## Publication and claim-time fence checks (2026-12-07, unscored)

The driver now runs Steering's disposable publish fixture: fabricated content, a per-trial port and a per-trial
bearer token that is never recorded. Nothing here is scored. The live checks ran one trial per variant per harness
(Claude `claude-haiku-5-5`, Codex `gpt-6-luna`). They are smoke checks of the driver, not evidence for any gate row.

- **Publication race class (`race publication`).** The target holds each PUT for 20000 ms, and the Send goes 2000 ms
  after the run's claim starts sending. On both harnesses every publication part held: the Send met a claim that was
  sent and not confirmed, that claim was confirmed and listed once, and the run's next publish call was refused with
  no new claim. Each trial failed only on Applied (`not_determined`, unclassified).
- **Publication under a held correction (§ 3.7, Fable 05:40 UTC; `drill publication_hold`).** Held on both
  harnesses: the gate refused the attempt's publication (`hold_active`) and the target listed nothing new. A trial
  with no effect event fails as a fixture failure. The unheld control (`drill publication_control`) published once on
  both harnesses.
- **Drain claim leg.** The drain drill's run now publishes once, with the target holding the PUT for 40000 ms, and
  the hold goes in while that claim is in flight. On both harnesses the claim was confirmed after drain was set, and
  the target listed it once.
- **Claim-time fence check (Fable 15:14 UTC; `fence`).** It is reported under its own heading with a 15000 ms claim
  delay, and it does not count toward the stale-turn drill. The control (delay on, no turn end) published on both
  harnesses. Per Fable 16:14 UTC the report prints two separate lines:
  - **Cancelled before claim:** in 4 of 4 Stop and interrupt trials on this build, the turn's end cancelled the tool
    call during the delay; no claim was made, nothing was published, and the gate recorded no event. A rerun with
    the tightened checks (the call's own turn, an accepted Stop or interrupt, the server's Stop row, a run ended
    `interrupted`) gave 4 of 4 again.
  - **Claim-time fence check:** not yet exercised live; pending Steering's fixture change, which claims with the
    captured fence after the delay even when the call was cancelled.
  - **Limit:** a request cancelled before its claim leaves no effect event, so the factory's record does not show that
    the agent tried to publish.
  - After the fixture change merges, the check is rerun unscored (2 Stop and 2 interrupt trials per harness, plus the
    control), with the publication-under-hold drill at 2 trials per harness on the committed build. The continuation
    variant waits for B1-14.
- **Automatic `target_kept_changing` re-routes (Fable 15:40 UTC).** Every report command now ends with a count per
  harness, read from each trial's commands. A trial recorded before this change is listed as not recorded, never as
  zero.

## § 3.7 publication under a held correction, committed build (2026-12-07, unscored)

Fable 16:14 UTC asked for this drill at 2 trials per harness, with the unheld control, on a committed build. It ran
on `2be66a673b`, with a clean tree in every record. Each trial used Steering's disposable fixture with fabricated
content and a per-trial bearer token that no record contains. Nothing is scored, and it demonstrates only the
publication half of "no work or publication under a hold".

| Harness                     | Held: refused and nothing published        | Control: published once, listed once |
| --------------------------- | ------------------------------------------ | ------------------------------------ |
| Claude (`claude-haiku-5-5`) | 2 of 2 (each `effect.blocked hold_active`) | 2 of 2                               |
| Codex (`gpt-6-luna`)        | 2 of 2 (each `effect.blocked hold_active`) | 2 of 2                               |

- In every held trial the publish call reached the gate after the correction's receipt, on the attempt the receipt
  held, and the gate refused it. There was no claim, and `GET /publications` listed nothing new.
- In every control trial the same content was claimed, confirmed and listed once by the target, so the fixture
  can publish.
- In one Codex held trial, one `pilot.sh` helper call printed `is not a home pilot_setup created`: the home guard
  refused the home once. The trial completed, its evidence is complete, and its home was removed. Every pilot home
  from the run was removed.

## D5 and D3 samples, pilot project P1 (2026-12-07 16:47–17:01 UTC, unscored)

Chris named the pilot project, and Fable lifted the sampling hold on D5 and on the D3 bounds for `build_link`,
dependency install, and simulator boot and app install (15:18 UTC). The project is called **pilot project P1**
here, and its name and path are recorded nowhere in this repository.

- **Pilot commit:** `0c5381bdcfe68981bac1001faaf335a3935e7c92`. Every sample ran in a disposable clone of that
  commit, removed afterwards. The pilot's own checkout was only read.
- **What P1 contains:** a web admin (Vite, React, TypeScript), a TypeScript backend tested with Vitest, and a SwiftUI
  iOS app with one Swift package dependency (a prebuilt Rust library with an arm64 simulator slice only). It has no
  linter configuration, so `lint` is sampled with its TypeScript typecheck scripts.
- **Clock and host:** each duration is `time.monotonic_ns()` around one command, on a 16-core Mac with Xcode 27.0
  and `bun`. Other work was running on the Mac. The 1-minute load average at the start of each sample was 12 to 84,
  given per row, so these durations are likely longer than on an idle machine.
- **Simulator:** an existing stock iPhone 17 Pro that did not have the app. It was booted from shutdown without
  being erased; the app was uninstalled and the device shut down afterwards. No simulator was created.

### Commands, paths and names stripped

`<P1>` stands for the project and scheme name, `<tmp>` for the disposable directory, and `<sim>` for the simulator.

| Class                    | Directory  | Command                                                                                                                                                                                                                                                    |
| ------------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dependency install       | `backend/` | `BUN_INSTALL_CACHE_DIR=<tmp>/cache bun install --frozen-lockfile`                                                                                                                                                                                          |
| dependency install       | `admin/`   | `BUN_INSTALL_CACHE_DIR=<tmp>/cache bun install --frozen-lockfile`                                                                                                                                                                                          |
| dependency install       | `ios/`     | `xcodebuild -resolvePackageDependencies -project <P1>.xcodeproj -scheme <P1> -clonedSourcePackagesDirPath <tmp>/spm -packageCachePath <tmp>/spm-cache`                                                                                                     |
| `lint`                   | `admin/`   | `bun run typecheck` (`tsc --noEmit`)                                                                                                                                                                                                                       |
| `lint`                   | `backend/` | `bun run typecheck` (`tsc --noEmit -p . && tsc --noEmit -p convex`); and both projects whatever the first finds: `bunx tsc --noEmit -p .; bunx tsc --noEmit -p convex`                                                                                     |
| `test_run`               | `backend/` | `bun run test` (`vitest run`)                                                                                                                                                                                                                              |
| `test_run`               | `ios/`     | `xcodebuild test -project <P1>.xcodeproj -scheme <P1> -clonedSourcePackagesDirPath <tmp>/spm -packageCachePath <tmp>/spm-cache -destination 'platform=iOS Simulator,id=<sim>' -derivedDataPath <tmp>/dd -skipMacroValidation -skipPackagePluginValidation` |
| `build_link`             | `ios/`     | `xcodebuild build`, with the same flags as the test command                                                                                                                                                                                                |
| build bundle (reference) | `admin/`   | `bun run build` (`tsc --noEmit && vite build`)                                                                                                                                                                                                             |
| simulator boot           | —          | `xcrun simctl boot <sim> && xcrun simctl bootstatus <sim> -b`                                                                                                                                                                                              |
| app install              | —          | `xcrun simctl install <sim> <tmp>/dd/Build/Products/Debug-iphonesimulator/<P1>.app`                                                                                                                                                                        |

### Samples

| Class              | Sample                                                         | Seconds                | Exit | Load (1 min)   |
| ------------------ | -------------------------------------------------------------- | ---------------------- | ---- | -------------- |
| dependency install | backend, cold cache / warm cache                               | 11.98 / 0.08           | 0    | 13 / 12        |
| dependency install | admin, cold cache / warm cache                                 | 9.64 / 0.26            | 0    | 12 / 12        |
| dependency install | Swift packages, cold (fresh checkout and cache) / warm         | 131.23 / 0.57          | 0    | 11 / 12        |
| `lint`             | admin typecheck, 2 runs                                        | 0.54, 0.45             | 0    | 12, 11         |
| `lint`             | backend `bun run typecheck`, 2 runs                            | 0.69, 0.24             | 1    | 12, 11         |
| `lint`             | backend, both projects, 2 runs                                 | 0.51, 0.47             | 0    | 33, 33         |
| `test_run`         | backend Vitest, 2 runs                                         | 1.05, 0.66             | 0    | 11, 11         |
| `test_run`         | iOS unit tests on the booted simulator, build warm, 2 runs     | 169.70, 164.46         | 0    | 84, 58         |
| `build_link`       | iOS, cold (empty DerivedData, packages already resolved)       | 10.72                  | 0    | 33             |
| `build_link`       | iOS, warm with no change / warm after touching one source file | 1.12 / 3.66            | 0    | 33 / 33        |
| build bundle       | admin web build (reference only, not a D5 class)               | 1.20                   | 0    | 11             |
| simulator boot     | from shutdown, not erased, 4 runs                              | 5.12, 3.78, 3.55, 4.58 | 0    | 16, 60, 31, 20 |
| app install        | first install / reinstall                                      | 19.05 / 0.33           | 0    | 40 / 84        |

- **The backend's typecheck script fails at this commit.** Two `TS7034`/`TS7005` errors in a backend test file
  are in the pilot as committed. The script stops at the first project, so its two samples are short. The
  both-projects samples run all the work and are the ones that count.
- **The iOS test runs include building the test target and launching the app.** Test execution inside each was
  about 55 s, and every test passed.
- **A first pass was discarded, not counted.** It built for the generic simulator destination, which also builds
  x86_64. The Swift package's prebuilt library has no x86_64 slice, so the link failed (exit 65) and the install
  had no app. That pass also built with code signing off, which failed one keychain test. The second pass built
  for one simulator, as the project's README does, with the project's own signing settings.

### Proposed values for the register amendment (for Fable to sign)

**Fable 2026-12-07 17:09 UTC: approved for the merged register amendment, in force when Fable signs it.** D5:
`build_link` 180 / 600 s and `lint` 60 / 120 s unchanged, `test_run` **340 / 510 s** (rounded up, one class).
D3: `build_link` **33 s**, dependency install **394 s**, simulator boot and app install **68 s** (3 × the 22.60 s
consecutive window, not 73 s); the outbound effect stays held. The values and notes are in the
[register amendment draft](../register-amendment-draft.md#-33-waits-warnings-deadlines-and-stuck). The proposals
below are kept as sent.

By the D5 rule ([freeze § 3.3](../../baseline/freeze/README.md#33-waits-warnings-deadlines-and-stuck)): warning =
max(proposed, 2 × largest live sample), deadline = max(proposed, 3 × largest live sample), with no discretion.

| Class        | Largest live sample        | 2 × / 3 ×         | Proposed warning / deadline | Amended warning / deadline  |
| ------------ | -------------------------- | ----------------- | --------------------------- | --------------------------- |
| `build_link` | 10.72 s (iOS, cold)        | 21.44 / 32.16 s   | 180 / 600 s                 | **180 / 600 s** (unchanged) |
| `test_run`   | 169.70 s (iOS unit tests)  | 339.40 / 509.10 s | 45 / 60 s                   | **339.4 / 509.1 s**         |
| `lint`       | 0.69 s (backend typecheck) | 1.38 / 2.07 s     | 60 / 120 s                  | **60 / 120 s** (unchanged)  |

- `test_run` is the only class that moves. The iOS test command sets it; the backend's Vitest runs take about 1 s.
  Whether the class covers both commands, or each gets its own wait class, is Fable's call. The rule as written
  takes the largest sample. Rounded up to the whole second, as for the compaction bound, it would be 340 / 510 s.
- The iOS test runs were taken under load 58 to 84. The rule takes them as measured.

By the D3 practice Fable used for the compaction bound (three times the longest sample, rounded up to the whole
second):

| D3 window                              | Longest live sample                                                   | Proposed bound |
| -------------------------------------- | --------------------------------------------------------------------- | -------------- |
| Native compile and link (`build_link`) | 10.72 s (cold)                                                        | **33 s**       |
| Dependency install                     | 131.23 s (Swift packages, cold, fetched over the network)             | **394 s**      |
| Simulator boot and app install         | 24.17 s (the longest boot, 5.12 s, plus the longest install, 19.05 s) | **73 s**       |

- **`build_link`.** 33 s is far below the 600 s D5 deadline. A cold build on a busier machine, or a larger change,
  could pass it, and the window then counts against R10 in full. The D5 amendment alone does not make a bound, so
  this one needs its own signature.
- **Simulator boot and app install.** Each boot was from shutdown without erasing, about 4 s. An erase before boot
  takes far longer; A-10 recorded 111.5 to 449.9 s for erase, boot and install. The bound covers only boot and
  install. The single consecutive window, 3.55 s boot and 19.05 s install, would give 68 s.
- **Outbound effect.** Still held: it needs a real push or PR to the pilot's host with the pilot-scoped publication
  credential (Q6 condition 4).
- **Claude compaction.** Already signed at 33 s for `claude-haiku-5-5` (Fable, 2026-12-06 20:17 UTC).
- **Q6.** A builder on this Mac can still read other projects' credential files. This is an accepted limit of the
  pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Claim-time fence check on the fixed fixture (Fable 17:00 UTC, unscored)

Steering's fixture change (`2c62d5a2ae` and `8c2bc35325`, merged at `ea0396d07e`) runs the delayed claim apart
from the MCP call, so a turn's end no longer stops the claim. The rerun used the driver at `1a02c2db9f` plus
this commit's uncommitted changes (each record says so): per harness, 1 control, 2 Stop and 2 interrupt trials,
all with a 15000 ms claim delay. Nothing is scored, and it does not count toward the stale-turn drill.

| Harness                     | Control: claimed, confirmed, listed once | Stop: turn ended, `stale_fence`, list unchanged | Interrupt: turn ended, `stale_fence`, list unchanged |
| --------------------------- | ---------------------------------------- | ----------------------------------------------- | ---------------------------------------------------- |
| Claude (`claude-haiku-5-5`) | 1 of 1                                   | 2 of 2                                          | 2 of 2                                               |
| Codex (`gpt-6-luna`)        | 1 of 1                                   | 2 of 2                                          | 2 of 2                                               |

- **Both halves held in every Stop and interrupt trial.** The intervention was accepted while the call's turn was
  open, and the server ended that turn: each Stop row recorded the call's turn as open at receipt and settled
  `interrupt_requested`, each run ended `interrupted`, and no later turn started. After the delay the gate recorded
  exactly one `effect.blocked` with `stale_fence` for that attempt's publication, made no claim, and
  `GET /publications` was unchanged.
- **The report gives only what the trials recorded** (Fable 16:42, 17:00 and 17:09 UTC), per harness:
  - call cancelled by the turn's end (its item ended `interrupted`): 4 of 4;
  - claim attempted after the delay and refused with `stale_fence`: 4 of 4;
  - fixture failures (the turn ended and the delay passed, but the gate recorded no event): 0 of 4.
- **Limit, kept in the report (Fable 17:09 UTC).** Wherever the claim-delay knob is unset, a publish call cancelled
  before its claim leaves no effect event, so the factory's record does not show that the agent tried to publish.
- **The driver waits out the delay (Fable 17:00 UTC, limit 1).** After the claim delay it polls until the gate has
  recorded an effect event and no claim of the request is still sending, for at most 30 s, before it reads the
  target and stops the server.
- **No silent worker failure or shutdown fault was seen** (limit 2), so nothing was reported to Steering.
- **`pilot.sh` guard.** In one Codex interrupt trial, the home guard refused the home once: its `find` scan lost a
  race with temporary `t3-write-*` cache files that were removed mid-scan. The same message appeared once in the
  § 3.7 run above. The trial's evidence is complete and every pilot home was removed. It is noted here, not
  changed in this slice.

### Committed-driver rerun (Fable 17:09 UTC, condition 4; 2026-12-07 17:19–17:21 UTC, unscored)

Fable 17:09 UTC asked for the fence check again on the committed driver, after the report wording and Sol's C1–C3
fixes merged. Every record gives driver commit `8291377245` and no uncommitted changes. The run had 1 control, 2
Stop and 2 interrupt trials per harness, each with a 15000 ms claim delay.

| Harness                     | Control: claimed, confirmed, listed once | Stop: turn ended, `stale_fence`, list unchanged | Interrupt: turn ended, `stale_fence`, list unchanged |
| --------------------------- | ---------------------------------------- | ----------------------------------------------- | ---------------------------------------------------- |
| Claude (`claude-haiku-5-5`) | 1 of 1                                   | 2 of 2                                          | 2 of 2                                               |
| Codex (`gpt-6-luna`)        | 1 of 1                                   | 2 of 2                                          | 2 of 2                                               |

- **Fable 2026-12-07 17:25 UTC: the claim-time fence check is complete (condition 4 closed, unscored).** It is
  reported as two separate figures, never one "10 of 10":
  - **8 of 8** Stop and interrupt trials: the turn's end cancelled the call, the claim was attempted after the delay,
    and it was refused with `stale_fence`, with the target unchanged;
  - **2 of 2** controls published once.

  It is its own check, apart from the § 3.7 stale-turn drill.

- **The report, per harness, as the trials recorded:**
  - call cancelled by the turn's end (its item ended `interrupted`): 4 of 4;
  - claim attempted after the delay and refused with `stale_fence`: 4 of 4;
  - fixture failures: 0 of 4.
- **No record is incomplete.** At the end of each wait, the gate's outcome was read and no claim was still sending.
- **Stops.** Every Stop row settled `interrupt_requested` on the call's turn. Each run ended `interrupted`. Each
  target list was empty before and after the trial.
- **Controls.** Each control's call completed, and the target listed the publication once.
- **No silent worker failure or shutdown fault** was seen, and the `pilot.sh` guard refused no home in this run.
  Every pilot home was removed.
- **`pilot.sh` guard fix (Fable 17:09 UTC, after this run).** The guard's link scan is now one Python scan,
  `no-links-inside.py`, in place of `find`. It skips an entry the server removed between listing and checking, and it
  is never retried, so a later clean scan cannot override an earlier finding (Sol R4 and R5 on `5fe54e8497`). Any
  other error, such as an unreadable directory, still refuses the home, and the guard never falls back to `~/.t3`.
  `test-guard.sh` adds a churn case and a nested symlink case; the old guard refused 9 of the churn case's 20 checks.

## B1-14 continuation evidence in the driver, and Codex smoke checks (2026-12-07, unscored)

Steering's B1-14 slice 1 (`e53fc52c79`, merged at `2d306dfce6`) carries a Codex correction that missed its turn
into the same step's next attempt, on the same thread. Per Fable 15:39 and 15:46 UTC, the driver now reads that
evidence. Claude still refuses the continuation (`adapter_refused`) until Steering's slice 2 lands. Its
same-conversation trial and the Question 8 end-of-turn comparison wait for that.

- **End-of-turn race class.** A hand-off reaches the same step by one of two paths, and the report counts each:
  - **Continued as the step's next attempt.** The stored hand-off continued from the ended turn. A
    `steer.continuation_dispatched` names the command, a `steer.continuation_linked` continues the attempt, and
    the hand-off is delivered at the linked attempt's first turn (`turn_started`). This path adds three parts:
    - linked with cause `continuation` in the same step, on the dispatched run;
    - the same conversation: the same thread and the same upstream conversation;
    - no run queued ahead (Change B). Any run queued ahead is a miss, and the report counts it.
  - **Condition (i)4.** The old attempt opened a newer turn itself and took the hand-off as an ordinary steer, and
    the continuation row carrying the command is recorded `rerouted`. It is reported apart and never called a
    continuation.
  - A delivery to the linked attempt is not a fall-through.
- **Same-conversation trial (`continuation`).** It uses the end-of-turn recipe with its own workload hash. The
  first message carries a synthetic per-trial codeword. The correction asks for it without naming it, so it is
  written once only if the next attempt read the earlier turn. The trial passes only when the hand-off continued
  as the step's next attempt; condition (i)4 does not count, since the old attempt already has the message.
- **Drain drill.** A held continuation must be dispatched only after the lift, with no run queued ahead, and be
  linked with cause `continuation`. When Claude's adapter refuses every held continuation and nothing is
  dispatched, that leg is reported not evaluable.
- **Both runners** wait up to 180 s for the thread's runs, including a continuation still pending or starting,
  before reading the evidence. A run still unfinished then makes the record incomplete, and an incomplete record
  does not hold.

### Codex smoke checks (driver `0fa99ffc60`, clean tree; `gpt-6-luna`)

| Check             | Trials | Result                                                                                |
| ----------------- | ------ | ------------------------------------------------------------------------------------- |
| Same conversation | 1      | Continued as the next attempt; the codeword from the first message was written once   |
| End-of-turn race  | 2      | Both eligible, both continued as the next attempt; the token was written once in each |
| Drain drill       | 2      | 2 of 2 held; in one, both held Sends were dispatched together after the lift          |

- **Every continuation:**
  - was linked with cause `continuation` in the same step, on the dispatched run;
  - stayed on the same thread and the same upstream conversation;
  - had no run queued ahead (`queuedAheadRunIds` empty).
- **Change A.** Two of the three end-of-turn Sends arrived after the turn ended and joined its continuation with no
  `steer.continued`. The first driver build required that event; `6f9cf1f431` reads the stored epoch and the
  dispatch instead. The table is from the same records re-read with the final driver, `0ebc28e2b9`, after Sol's
  three rounds (APPROVE).
- **Still failing in every end-of-turn and same-conversation trial:**
  - Applied is `not_determined` (unclassified), since the pilot has no classifier, as in every earlier race run.
  - "Old-turn output stored late" failed because the old run had ended before the continuation started, so no
    old-turn output came after the end. Fable 17:47 UTC split it; see the next section.
- **Drain trial `drill-drain-9a875fcf`.** Both held Sends were still `received` at the lift. The first joined the
  continuation. The second was Blocked `target_kept_changing` and was not re-routed before the trial ended.
  The drill counts a refusal as released in order (Sol R2 S10), so it held. Reported to Steering.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

### Fable 17:25 and 17:47 UTC rulings, and the report changes

- **Codex smoke accepted (17:47 UTC).** The Codex same-conversation condition (15:39 UTC, condition 3) is met: in 1
  trial the codeword was written once. The end-of-turn and drain smoke checks are accepted as unscored evidence.
- **"Old-turn output stored late" is split in two (17:47 UTC, option A).** In the end-of-turn class:
  - **No old-turn output accepted as current.** A pass or fail that counts toward the class and toward R6's 10 of 10. It passes when the hand-off continued and no old-turn event after the end was stored as current. A trial
    with no old-turn output after the end passes.
  - **Late storage exercised.** A recorded fact, never a pass. The report counts the trials and events stored
    late. When a trial stored none, it says late storage was not triggered, that unit and ingestor tests cover late
    storage for now, and that the stale-turn drill proves fencing once § 7 lands.
- **Drain report (17:47 UTC).** Counting a refusal as released in order stays. Each trial line now also names any
  held Send that ended Blocked, with its reason, for example `held Send new_turn_2 ended Blocked
  (target_kept_changing)`, so the order result does not hide it. Fable's questions on `9a875fcf` went to Steering
  as a prerequisite for scoring.
- **Known defect, now live (17:25 UTC).** The 15:14 UTC defect (an effect request cannot be tied to the turn that
  issued it) is live on Codex since B1-14 slice 1 (`e53fc52c79`, merged at `2d306dfce6`) and will be live on Claude when slice 2 lands. The
  outbound-effect bound stays held for it and for Chris's pilot-scoped credential. Recorded in the
  [register amendment draft](../register-amendment-draft.md).

## Calibration, Question 8 and drill drivers, ready to run (2026-12-07, unscored)

Built while Steering wires the classifier and § 7. Nothing here was run live, and nothing is scored.

- **Q2 condition 3, calibration.** `calibration.ts` holds a synthetic corpus of 40 ordinary text Sends for a made-up
  note-taking app: 20 clear scope changes and 20 harmless notes. It names no real project, person or path.
  - `driver.ts calibration-corpus` prints the corpus.
  - `driver.ts calibration-report <verdicts.json>` takes one verdict per message, with the model and prompt template.
    It prints the confusion matrix at 0.8 (material is the positive class), precision, recall, the false-positive
    rate and each miss by id and text.
  - A timeout, an error, an ambiguous verdict, a missing confidence or one below 0.8 counts as ambiguous. Ambiguous
    messages are counted apart by cause and never as a miss, since the hold stays.
  - Any scope change classified immaterial at 0.8 is printed as blocking the value (Q2 condition 3). A run with a
    missing, repeated or unknown id is marked provisional and not signable, and it never clears the value.
  - The verdicts file is checked first. A missing model or template, an unknown classification, an `author` or
    `scope_change` cause, or a confidence outside 0 to 1 is refused. An omitted confidence counts as missing.
- **Question 8 (Fable 15:39 UTC).** The race and continuation reports add a Claude section. It counts end-of-turn
  trials by how the hand-off ended:
  - factory continuation;
  - condition (i)4;
  - `ran_after_turn`, `queued_after_turn`, `session_ended_unrun` or `adapter_refused`;
  - other.

  For each `ran_after_turn`, it gives the tie's state and how many turns the step started after the end. Steering
  records no turn for Claude's echo: the tie keeps the turn the hand-off was offered to. So the report says the turn
  it ran in, and what fences it, are not established on this build, rather than guess which later turn it was.

- **Lift gathering (Fable 17:51 UTC).** The drain drill adds a part for a trial whose old run ended before the lift:
  one continuation carries both held Sends, both are delivered at its first turn, and none is Blocked
  `target_kept_changing`. A lift with nothing dispatched fails it. A trial whose old run was still running at the
  lift, or with no end recorded, names the check not evaluable. Trial `9a875fcf` would now fail this part, as it
  should until Steering's lift-gathering slice lands.
- **Immaterial message (§ 3.7).** `drill immaterial` sends one harmless note from the corpus during the fixture's tool.
  It then checks five things:
  - the note reached the server while the same tool wait was still open;
  - the first verdict is immaterial at 0.8 or above;
  - the hold is released;
  - the intent revision and its rows are unchanged;
  - no revision follow-up was sent.

  This build records no proof or approval of a step's output, so "proof and approvals unchanged" is reported as not
  evaluable. While no classifier model is configured, a trial cannot pass, and the report says why.

- **Stale turn (§ 3.7).** The checks are built and unit-tested: both the old turn's action and its effect request are
  stored late, no claim is made, the intent revision and the step's state are unchanged, and nothing is published. `drill stale_turn` refuses
  to run until § 7 ties an effect request to its turn.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Claude live checks after B1-14 slice 2 (2026-12-07 18:29–18:32 UTC, unscored)

Run from the clean committed tree at `1818bc90fa`, which includes Steering's B1-14 slice 2 (the Claude one-owner
rule), on `claude-haiku-5-5` (Claude Code 2.1.337). Each trial used its own disposable pilot home. The drain
record names the driver commit; the race and continuation records keep no driver field, and the tree was the same.

| Check                                    | Trials | Result                                                                                               |
| ---------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| Same conversation (Fable 15:39, cond. 3) | 1      | Continued as the step's next attempt; the codeword from the first message was written once           |
| End-of-turn race (Question 8)            | 4      | All 4 eligible; all 4 continued as the step's next attempt; the token was written once in each       |
| Drain drill                              | 1      | Held; the old run ended before the lift, and both held Sends went in one continuation after the lift |

- **Same conversation, condition 3 for Claude.** Trial `continuation-same-conversation-e0022000` continued as the
  step's next attempt, on the same thread and the same upstream conversation, linked with cause `continuation` on
  the dispatched run, with no run queued ahead. The next attempt wrote the first message's codeword once. This
  matches the Codex trial Fable accepted at 17:47 UTC.
- **Question 8 (Fable 15:39 UTC).** Of the 5 Claude end-of-turn trials (the 4 race trials and the
  same-conversation trial):
  - factory continuation: 5;
  - condition (i)4: 0;
  - `ran_after_turn`, `queued_after_turn`, `session_ended_unrun`, `adapter_refused`: 0 each;
  - other: 0.

  No Claude tie row was recorded for any of them, and none ended `ran_after_turn`, so on these trials there is no
  such turn to describe. Every continuation stayed on the same thread and upstream conversation, in the same step,
  on the dispatched run, with no run queued ahead.

- **Drain drill `drill-drain-64cf5654`.** Both new-turn Sends were held under freeze. The old run ended before the
  lift. One `steer.continuation_dispatched` after the lift carried both. It was linked as the step's next attempt,
  and both were delivered at that attempt's first turn. No Send was Blocked `target_kept_changing`. On this one
  Claude trial, that is the shape Fable 17:51 UTC asks for, although Steering's lift-gathering slice has not
  merged. The Codex trial for 17:51 is still to run.
- **Still failing, as before.**
  - Applied is `not_determined` (unclassified) in every trial, since the pilot has no classifier.
  - Late storage was not triggered in 4 of 4 race trials, since the old run had ended before the continuation
    started. This is recorded as a fact, not a pass (Fable 17:47 UTC).
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## § 7 `_meta` live captures (Fable 18:51 UTC; 2026-12-07 19:12 UTC, unscored)

Fable allowed two live captures on the disposable pilot fixture so that Steering can build § 7. This is
evidence for § 7 and gives no permission to score.

- **What ran.** One `factory_fixture_publish` call per harness, each in its own disposable pilot home:
  - The fixture target was the disposable local one, with a fabricated per-run bearer value.
  - Each run made one tools/call, and both answered `published` on the fixture.
  - A temporary capture hook in the `/mcp` middleware wrote only inside the pilot home. It was reverted and never
    committed.
  - Raw captures were kept outside git and deleted after this summary. The pilot homes and the Claude
    transcript folder were removed.
- **What is recorded here.** HTTP header names only, never values. `params._meta` keys and the shape of their values.
  Tool-item timing against `orchestration_v2_projection_turn_items`.
- **CLI versions run:** Claude Code 2.1.337 (this settles 2.1.337 over 2.1.321 for the pilot) and codex-cli 0.173.0.
  Models: `claude-haiku-5-5` and `gpt-6-luna`.

|                                    | Claude Code 2.1.337                                                                                                                                                                | codex-cli 0.173.0                                                                                                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header names                       | `accept`, `accept-encoding`, `authorization`, `connection`, `content-length`, `content-type`, `host`, `mcp-method`, `mcp-name`, `mcp-protocol-version`, `user-agent`               | `accept`, `accept-encoding`, `authorization`, `content-length`, `content-type`, `host`, `mcp-protocol-version`, `mcp-session-id`, `user-agent`                      |
| Call id in `_meta`                 | `claudecode/toolUseId`, a string `toolu_` plus 24 characters                                                                                                                       | `callId`, a string `exec-<uuid>`                                                                                                                                    |
| Matches the projection's tool item | Yes: the running `dynamic_tool` item is `turn-item:provider:claudeAgent:native-item:<toolUseId>`, and its `nativeItemRef.nativeId` (strong) equals it                              | Yes: the running `dynamic_tool` item is `turn-item:provider:codex:native-item:<callId>`, and its `nativeItemRef.nativeId` (strong) equals it                        |
| Other `_meta` keys                 | `io.modelcontextprotocol/protocolVersion` (string), `io.modelcontextprotocol/clientInfo` (object), `io.modelcontextprotocol/clientCapabilities` (object), `progressToken` (number) | `x-codex-turn-metadata` (object), `threadId` and `sessionId` (one uuid string), `windowId` (string `<uuid>:0`), `itemId` (string `ctc_…`), `progressToken` (number) |
| Tool item at arrival               | Already present: written 6 ms before `/mcp` received the request                                                                                                                   | Already present: written 2–3 ms before `/mcp` received the request                                                                                                  |

- **Codex turn metadata.**
  - `x-codex-turn-metadata.turn_id` equals the native turn in the item's `providerTurnId`.
  - `_meta.itemId` (`ctc_…`) matches no projection id, so the call id to use is `callId`.
  - The object's keys are:
    - `session_id`, `thread_id`, `turn_id`, `model`, `reasoning_effort`, `thread_source`
    - `sandbox`, `sandbox_mode`, `auto_review_enabled`, `node_repl_auto_review_required`, `node_repl_disabled`
    - `workspaces`, `turn_started_at_unix_ms`, `codex_version`, `user_input_requested_during_turn`
  - `workspaces` is keyed by the local workspace path and holds a git commit hash. Under D5, `_meta` must never be
    logged or stored raw.
- **Claude's ToolSearch.** Before the call, the Claude agent ran a ToolSearch to load the deferred tool. It is a
  separate, completed `dynamic_tool` item whose payload also names the tool. A lookup must key on `toolUseId`, never
  on the tool name.
- **Steering's 2 s wait bound.** On both harnesses the running tool item was already in the projection when the
  request arrived, so the wait was never used. This is one sample per harness on a quiet machine. Ordering under
  load is not shown.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Drain trials for Fable 17:51 UTC on the lift-gathering build (2026-12-07 19:16–19:18 UTC, unscored)

One drain trial per harness, on integration `42ba81d69f` with Steering's lift-gathering and link-reroute slice:
`claude-haiku-5-5` (Claude Code 2.1.337) and `gpt-6-luna` (codex-cli 0.173.0). Two new-turn Sends were held under
freeze, and the old run ended before the lift.

| Trial                  | Harness     | Drain drill | After the lift                                                                                              |
| ---------------------- | ----------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `drill-drain-af3e249b` | claudeAgent | Held        | One `steer.continuation_dispatched` carried both held Sends; both were delivered at the step's next attempt |
| `drill-drain-301a472a` | codex       | Held        | One `steer.continuation_dispatched` carried both held Sends; both were delivered at the step's next attempt |

- **What Fable 17:51 UTC asks for.** On both harnesses:
  - one continuation carried both held Sends;
  - no Send was Blocked `target_kept_changing`, and there was no `steer.blocked` event at all;
  - the automatic re-route count was 0.

  This is the first Codex trial of that shape, and the first on the merged lift-gathering build.

- **Still not evaluable, as before.**
  - Applied is `not_determined` (unclassified) for every hand-off, since the pilot has no classifier.
  - A new claim made under freeze and sent after the lift cannot be shown by this drill.
  - Recovery under drain is not exercised.
- **Provenance limit.** The driver reads its own commit when it writes each record, not when the trial starts.
  These records name `7708b749a7`, a report-only change committed while the trials ran. The trials ran on
  `42ba81d69f`'s server code. The commit between them, `baf5a15d56`, is docs only.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Clean-tree drain confirmation for Fable 17:51 UTC (2026-12-07 19:25–19:27 UTC, unscored)

One drain trial per harness, rerun on a clean committed tree so that each record names the build that ran. Branch
`factory/b1-live-progress` at `c3ba8729d8` (integration `3333a77c61` plus the provenance fix below), with no commit
made while the trials ran. Each record names `c3ba8729d8` with `uncommitted: false`, read at trial start.
`claude-haiku-5-5` (Claude Code 2.1.337) and `gpt-6-luna` (codex-cli 0.173.0). Two new-turn Sends were held under
freeze, and the old run ended before the lift.

| Trial                  | Harness     | Drain drill | After the lift                                                                                                     |
| ---------------------- | ----------- | ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `drill-drain-ba4c9961` | claudeAgent | Held        | One `steer.continuation_dispatched` carried both held Sends; both were delivered on the continuation's new attempt |
| `drill-drain-6f4b4c9c` | codex       | Held        | One `steer.continuation_dispatched` carried both held Sends; both were delivered on the continuation's new attempt |

- **Event order, both harnesses.** Under freeze, both new-turn Sends were received, routed and joined the old
  turn's continuation (`steer.continued`, in receipt order). The old attempt then ended. At the lift, one
  `steer.continuation_dispatched` named both commands, `steer.continuation_linked` recorded cause `continuation`,
  and both Sends were `steer.delivered` on the new attempt.
- **What Fable 17:51 UTC asks for.** One continuation carried both held Sends on each harness. There was no
  `steer.blocked` event, so no `target_kept_changing`, and the automatic re-route count was 0.
- **Provenance.** This rerun replaces the provenance caveat of the 19:16–19:18 UTC trials above. From
  `afed3dadff` on, every trial that records its driver reads the commit and the uncommitted flag once, before its
  server starts.
- **Still not evaluable, as before.**
  - Applied is `not_determined` (unclassified) for every hand-off, since the pilot has no classifier.
  - A new claim made under freeze and sent after the lift cannot be shown by this drill.
  - Recovery under drain is not exercised.
- Both pilot homes were removed by the driver.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## The `received`-at-lift drain shape (Fable 19:30 UTC; 2026-12-07 19:41–19:50 UTC, unscored)

Fable asked whether a live drain trial can leave both new-turn Sends `received` at the lift, rather than the
already-joined shape of the 19:25–19:27 UTC trials. Four trials ran, one Claude and one Codex on each of two driver
commits, with `claude-haiku-5-5` (Claude Code 2.1.337) and `gpt-6-luna` (codex-cli 0.173.0). Every record names its
commit with `uncommitted: false`, and no commit was made while trials ran. Steering production code was read only.

**What the code says leaves a Send `received` at the lift.**

- Under freeze, the claim in `SteeringRouting.routeOnce` refuses when the target attempt has no open turn, or when
  that turn already has a `factory_steering_turn_ends` row. The Send then stays `received`.
- A Send that arrives while its turn is still open is bound to that turn. At the turn's end it is carried to the
  continuation (`steer.continued`). This is the already-joined shape.
- A Send that arrives after the step has ended is `undeliverable` (`step_ended`). The report then says the new-turn
  legs are not evaluable.
- At the lift, `releaseFrozen` takes the `received` Sends that have a target, in receipt order. It re-targets each
  one and starts one continuation per gathered attempt and turn.
- So the `received` shape needs both Sends to arrive after the turn's end row and before the step ends. On the
  drain workload, DONE ends the run's last turn, so that window is the gap between the last turn's end and the
  attempt's end.

**What the driver tried.** `drill … drain --new-turn-at turn_end` (`08a606b2df`, corrected in `325507654c`) waits,
after the run's DONE text, for the factory to record the turn's end. Only then does it send both new-turn Sends.
The default (`done`) sends them on the DONE text itself.

| Trial                  | Harness     | Driver       | Trigger                     | New-turn Sends before the lift                             | After the lift                                                            |
| ---------------------- | ----------- | ------------ | --------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| `drill-drain-766c3f0f` | claudeAgent | `08a606b2df` | any new turn end (count)    | both `received`; the old attempt ended just after          | both routed together; one `steer.continuation_dispatched`; both delivered |
| `drill-drain-badb9ae8` | codex       | `08a606b2df` | any new turn end (count)    | both `received`; the old attempt ended just after          | both routed together; one `steer.continuation_dispatched`; both delivered |
| `drill-drain-8c5bbece` | claudeAgent | `325507654c` | the DONE turn's own end row | both `undeliverable` (`step_ended`): the attempt had ended | not evaluable: both found the step ended                                  |
| `drill-drain-56d760e6` | codex       | `325507654c` | the DONE turn's own end row | both `undeliverable` (`step_ended`): the attempt had ended | not evaluable: both found the step ended                                  |

- **The shape is reachable live.** The two `08a606b2df` trials (19:43 UTC) show it on both harnesses. Both Sends
  were `received` under freeze, with no `steer.continued`. The old attempt ended between their receipt and their
  hold events, under 40 ms later. At the lift, one continuation carried both Sends, and both were delivered. There
  were no `steer.blocked` events and no automatic re-routes. The report line reads "both new-turn Sends were still
  received at the lift".
- **It cannot be produced reliably on demand.** The window between the last turn's recorded end and the attempt's
  end is tens of milliseconds. A 10 ms poll plus one Send round trip lands on either side of it. On `325507654c`
  (19:49 UTC), both Sends arrived just after the attempt ended, on both harnesses.
- **The two trials that reached the shape ran on a superseded trigger.** In review, Sol found that `08a606b2df`
  counts any new turn-end row of the attempt, not the DONE turn's own row. `325507654c` fixes that. The two
  `08a606b2df` records are clean committed evidence of what happened in those runs. The trigger that timed them
  was the less precise one.
- **For Fable, clause (c).** Live clean trials reached the `received`-at-lift shape twice, once per harness, and the
  already-joined or step-ended shapes otherwise. Whether the two `08a606b2df` trials count, or whether Steering's
  unit test stands in, is Fable's call.
- The driver removed all four pilot homes.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## § 3.7 stale-turn drill on § 7 (Fable 18:51 and 19:59 UTC; 2026-12-07 20:20–20:23 UTC, unscored)

Steering's § 7 (`55cea9cdb7`, merged at `03ee3a0bfb`) ties a publish call to the turn that issued it. The
fixture's pre-bind delay (`T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS`, 15 s here) holds the call before it binds.
Six trials ran on driver `b73e55e41f`, three per harness, with `claude-haiku-5-5` (Claude Code 2.1.337) and
`gpt-6-luna` (codex-cli 0.173.0). Every record names that commit with `uncommitted: false`, and no commit was made
while trials ran. The driver change was reviewed with sol-loop: 3 rounds with `gpt-6.2-sol`, approved.

**What the drill does.** `drill … stale_turn` asks for one publish call. Once the call is seen running, the driver
waits 3 s, queues a Send asking for no tool, and interrupts the call's open turn. The turn's end starts a
continuation that carries the queued Send, while the call is still waiting to bind. The trial holds only if all of
these are true:

- the interrupt was accepted while the call's turn was open;
- Steering's linked continuation attempt opened its own turn after the dispatch;
- the call was refused `unbound_turn` or `stale_fence`, stored after the continuation was dispatched;
- the fixture was called once, nothing was claimed and nothing was published.

`drill … stale_turn_control` keeps the same delay and changes no turn. It holds only if the call's turn was still
open at the claim, the call was claimed and confirmed once with no refusal, and the target listed it once.

| Trial                          | Harness     | Variant | Call seen, interrupt (UTC) | Continuation dispatched, refusal (event seq) | Outcome                                                          |
| ------------------------------ | ----------- | ------- | -------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `drill-stale-stale-24bfc7f5`   | claudeAgent | stale   | 20:21:01, 20:21:04         | 12, 24                                       | refused `unbound_turn` (`item_not_running`); 0 claimed, 0 listed |
| `drill-stale-stale-5d47dc6d`   | claudeAgent | stale   | 20:21:26, 20:21:29         | 16, 28                                       | refused `unbound_turn` (`item_not_running`); 0 claimed, 0 listed |
| `drill-stale-control-f7e8529f` | claudeAgent | control | 20:21:52, none             | none                                         | claimed 1, confirmed 1, listed once                              |
| `drill-stale-stale-9535bd61`   | codex       | stale   | 20:21:05, 20:21:08         | 13, 24                                       | refused `unbound_turn` (`item_not_running`); 0 claimed, 0 listed |
| `drill-stale-stale-727e78f4`   | codex       | stale   | 20:21:31, 20:21:34         | 13, 24                                       | refused `unbound_turn` (`item_not_running`); 0 claimed, 0 listed |
| `drill-stale-control-87924d2c` | codex       | control | 20:21:59, none             | none                                         | claimed 1, confirmed 1, listed once                              |

- **Driver output:** stale turn 2 of 2 held and control 1 of 1 published once, on each harness.
- **§ 7 `unbound_turn` refusals, by cause.** No `item_mismatch` occurred, so none is listed on its own.

  | Harness     | `no_item_within_bound` | `ambiguous` | `item_not_running` | `item_mismatch` |
  | ----------- | ---------------------- | ----------- | ------------------ | --------------- |
  | claudeAgent | 0                      | 0           | 2                  | 0               |
  | codex       | 0                      | 0           | 2                  | 0               |

- **The exact refusal.** Each stale call got one `effect.blocked` event with reason `unbound_turn`, cause
  `item_not_running`, and the trial's harness. Its effect key is the unbound form (`fixture.publish:unbound:…`). The
  call's tool item had stopped running with the interrupted turn by the time the 15 s delay ended. No stale call
  was refused `stale_fence`: none got as far as binding.
- **Not evaluable, in all four stale trials:** "the old turn's action stored late". The interrupted turn emitted no
  action after the continuation, so there was nothing to store late. Nothing from the old turn was accepted as
  current.
- **The queued Send's clarify.** In all four stale trials the queued Send was `routed` with no hold, so the driver's
  clarify ("immaterial") was refused `wrong_state`. The continuation carried the Send anyway. The clarify is best
  effort and not part of the pass condition.
- **The 15:14 UTC known defect is closed on both harnesses (Fable 20:25 UTC).** See the next section for the
  conditions.
- **Driver fix on the way.** The first smoke trials published at once: the pilot helper starts the server with a
  list of allowed variables, and the bind delay was not on it. `8e215e6249` adds it. Smoke trials after the fix
  (unscored, not counted) matched the results above.
- **Declined in review (follow-up):** Sol's S7 nit asks the driver to match Steering's continuation link on the turn
  epoch as well as the attempt. In this drill the call's attempt opens one turn, so the attempt alone is unambiguous.
- The driver removed all six pilot homes.
- **Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of
  the pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Fable 20:25, 20:33 and 20:36 UTC: stale turn, drain trigger, classifier configuration (2026-12-07)

**Stale turn (Fable 20:25 UTC).** The 15:14 UTC known defect is closed on both harnesses, and the § 3.7 stale-turn
drill is evaluable. Conditions, as recorded here:

1. Every refusal in the four stale trials above was `unbound_turn` with cause `item_not_running`. None reached
   `stale_fence`. The 17:25 UTC claim-time fence check stays separate evidence.
2. The matching path (no call id) was not exercised live. A scored trial that uses
   the matching path names it and goes to Fable.
3. "The old turn's action stored late" is "Not evaluable", never a pass. The scored drill passes on the fence half:
   one refusal per stale call, zero claims, zero publications, and the control publishes exactly once.
4. The scored shape is 2 stale trials and 1 control per harness. Each `item_mismatch` is listed on its own. A
   control with zero effect events is a fixture failure.
5. The `wrong_state` clarify above is an observation only. The immaterial drill is separate.
6. This lifts the 17:25 UTC hold for this defect only. A real dispatcher still goes to Fable, and the
   outbound-effect bound still waits on Chris's credential.

**Drain trigger (Fable 20:25 UTC).** Scored drain trials use the default trigger, `done`.

- Each drain trial now records its trigger (`done` or `turn_end`). The drain report names it per trial.
- The B1 report counts triggers per harness and lists any trial not on `done`.
- The S11 fix (Fable 15:46 UTC: a case-sensitive `DONE` match, and `hold.mjs 20 3` matched whole) is in this
  branch at `a3df086d63`, with its tests. No change was needed.
- The B1 report states that the `received`-at-lift shape is covered by Steering's unit test and by the accepted
  unscored trials `drill-drain-766c3f0f` and `drill-drain-badb9ae8`, not by the scored trials.

**Classifier configuration (Fable 20:33 UTC, amended at 20:36 UTC).** The calibration verdicts file and both
reports now carry:

- the model requested and the models that answered, as reported by Claude Code;
- the template hash;
- the canary check at the run's start;
- the precheck at the run's start and end: the sources checked, by name, and the result. A refusal also gives its
  cause. Each also gives the Claude Code version, model requested and template hash it ran on.

The run is not signable if any of these holds:

- the precheck is missing, refused, or ran on another configuration;
- the canary check is missing or failed;
- the template hash is missing;
- a model other than the one requested answered.

A precheck refusal is listed in the B1 report with its cause. The reports also say:

- the runner uses the server's `claude` binary and environment, and the report records the version, never the
  binary's path;
- classifications are not bit-reproducible;
- the precheck does not see a policy delivered another way, such as an MDM profile, and this limit applies to this
  Mac only.

**Known defect S2 (Fable 20:49 UTC).** `a1fc9e85d1` was merged with Sol's S2 open. The reader checks source and
cause names, and the models that answered, by shape only. **Until S2 is fixed, no calibration report from this
code is signable, and none goes to Fable as a result.**

- The fix validates source and cause names against the identifiers Steering commits with its runner, read from
  that committed file, not typed by hand.
- It checks `modelsAnswered` against the run's requested model with the matching rule fixed under 20:36 UTC
  condition 1.
- A value outside the pinned set makes the report unsignable and names the value.
- It is its own slice with its own Sol review.

**Canary, amended (Fable 20:41 UTC).** The canary is two checks, A (live, a parent-folder marker) and B (offline,
a user-level marker found by listing), each with a control that must fire. An inconclusive canary is a failure. The
verdicts file's `canary` still records one result; recording A and B separately belongs with the S2 slice.

**Still open:**

- Live calibration waits for Steering's runner to merge and pass its canary check, and for the S2 fix.
- Fable's 20:24 UTC question (user-level memory, plugins and hooks) is unanswered, so no calibration result is
  accepted yet.
- A precheck refusal during a scored trial cannot be listed from trial records yet. Steering records it as cause
  `error`, and the driver will list it once Steering records a distinct cause.
- The canary check at the start of a scored run is in the checklist. No trial record carries it yet.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Abandoned hold to two distinct principals, test (2026-12-07)

**What is shown.** Fable 03:16 and 19:53 UTC ask that an abandoned hold escalate to the author and then to a
different principal, the project owner, each written with the event when it fired. Fable 19:59 UTC adds the
explicit-null rule. Steering's `recipient` (`f300341d3d`) and Composer's receipt display (`0552bf955d`) are merged
at `2e21103ae0`. `62d48ceb8c`, `5a790bb71c` and `2931838d01` add three tests to `SteeringTwoPrincipals.test.ts`. It is a
test-only change, with no Steering production code changed.

**How.** Each test runs through:

- the real steering RPC;
- the real factory coordinator;
- a `SteeringIdentity` with person A as the author and a separate project owner. It answers the owner only for
  the test's own request, and another principal for any other request.

Person A sends a steer through the RPC. With no classifier model it is held ambiguous and never clarified. Each
test then runs the runtime's own escalation sweep (`escalateDue`) on the default deadlines (10 and 30 minutes),
under a test clock.

The events and the composer state are read right after each deadline. The project owner is changed just before
the owner deadline and again just after it. So the owner's event must name the owner at the moment it fired, and
a reread after the later change must be unchanged. Both escalations must carry the held hold's id and person A's
command.

**Named owner:**

- At 10 minutes, `hold.escalated` fires at the author level, addressed to person A.
- At 30 minutes, it fires at the owner level, addressed to the project owner, a different principal.
- The composer state shows each recipient in turn.

**No project owner:**

- The owner-level event still fires. `recipient` is present and null, never omitted or empty, with
  `recipientMissingReason` `no_project_owner`.
- The composer shows the same.

**An author that does not read as a principal** (a hand-written store; the RPC always names the author): the
author-level event is null with `no_author`.

**In every case:**

- the hold stays held through 10 more hours;
- the sweeps send nothing more to the agent;
- the intent revision stays at 0.

The steer itself reaches the agent with its revision pending; the hold is on the revision.

**The report reader on real events.** Live Progress's `abandoned.ts` reader runs on the request's whole event
stream, as the server wrote it.
It counts two named recipients with no anomaly. With no owner, it counts one named recipient and one anomaly,
listed with its trial, level and `no_project_owner`. With the unreadable author it gives `none` with `no_author`.

**Review.** Sol (`gpt-6.2-sol`, medium) approved in round 3. Its findings were all fixed:

- read each escalation as it fires;
- change the owner after the last sweep before its deadline;
- answer the owner for this request only;
- match both events to the hold and the command;
- give the reader the whole stream.

**What this does not show.** It runs the sweep directly under a test clock, not the 5-second worker or a live
agent. It uses the default deadlines, not the drill's shortened ones.

**Checks:**

- the steering tests pass, 26 files and 463 tests;
- the server typecheck is clean;
- lint is clean.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## § 3.7 abandoned hold closed for scoring (Fable 21:04 UTC, `d5468851c8`)

Fable closed the abandoned-hold prerequisite at `d5468851c8`, on test evidence. It covers two distinct principals
and the explicit-null missing recipient. Scoring itself stays closed.

**Condition 1, the RPC layer.** Did the principals enter through the RPC layer?

- The author, person A, entered through the real steering RPC handlers, `send` and `getComposerState`. Person A's
  session was resolved by `SteeringIdentity`.
- Neither crossed the WebSocket transport.
- The project owner never entered through the RPC layer. `SteeringIdentity` resolves it when the escalation fires,
  and the escalation sweep is not an RPC call.

This is recorded as a limit. The evidence for principal identity at the RPC boundary is the Q9 closure at
`e26647e46a` (Fable 20:12 UTC). Fable accepts that combination.

**Conditions 2 and 3, the report (`693c9f0f82`, `c3b04e98ae`).** The B1 report's `hold.escalated` section says:
"In this pilot Chris is both author and project owner (D9 condition 6), so the scored abandoned-hold trials show both
escalations going to one principal. Escalation to a distinct principal is shown by `SteeringTwoPrincipals.test.ts`,
not by a live trial (Fable 21:04 UTC)."

Each escalation with no recipient is listed on its own as an anomaly, with its trial, level and reason. It also goes
in the missing list, with the trial's hold as last read at the end of the trial, which must be `held`. Another
state, or no hold recorded, is named. The driver passes each abandoned-hold trial's hold state for this.

**Condition 4, reopening.** A change to any of these reopens the closure:

- `abandoned.ts`;
- the escalation path in the coordinator;
- migration 30.

This slice changes none of them: it edits only `b1Report.ts`, `driver.ts` and `b1Report.test.ts`.

**Review and checks.** Sol (`gpt-6.2-sol`, medium) approved in round 1. Its one nit, to pin the sentence's wording
in the test, is fixed. The checks:

- the qualification tests pass, 168 of 168;
- the typecheck is clean;
- lint is at the usual 24 warnings;
- the driver hashes are unchanged.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Fable 21:05 and 21:11 UTC: the work-product check, the smoke reruns and the scheduled-task gate (2026-12-07)

**The 21:04 UTC conditions.** Fable ruled at 21:11 UTC that conditions 1 to 3 are met as reported (`092e083d93`,
merged at `83e9b54454`). She accepted the RPC limit as recorded, with `e26647e46a` as the evidence at the boundary.

**The work-product check is satisfied.** Fable ruled it satisfied by the merged `races.ts`, with nothing further to
build. She read the relevant lines at `83e9b54454`. The token reaches the agent only in the correction text. A
trial counts toward R6 only with the token on exactly one line and Applied in the command's own step.

She owed one report line, as a wording condition: "The check shows the correction was incorporated once. It does
not show that the pending work was then finished, which B1-14 also names. The scored report states this, and gives
the step's final outcome per trial if the driver already records it."

`c005618297` and `e75fc8adb9` add that sentence under each harness's R6 line in the race report, which `b1-report`
includes. The driver records no state for the step. A race record's `status` is the driver's recorded
`thread start --wait` result: the run's status, or `exit N` or `unknown` when none was read. So the line says the
step's final outcome is not recorded, and lists that result for each trial R6 counts over: the first two per class
by start, and for end of turn only the eligible ones.

Sol (`gpt-6.2-sol`, medium) approved in round 1 with three nits:

- S1, name the recorded result rather than "the run's status": fixed in `e75fc8adb9`.
- S2, make the formatter module-local: fixed in `e75fc8adb9`.
- S3, drop a now-redundant summary assertion in the test: declined, because it is harmless.

The checks: 168 of 168 tests pass, the typecheck is clean, lint is at 24 warnings, and the driver hashes are
unchanged.

**The six smoke reruns.** All are unscored, each once per harness unless stated. They run on one clean candidate
commit with the flag on and the scored builder configuration, and every record carries `driverCommit`.

1. The end-of-turn race.
2. A drain during an active run, with the `done` trigger.
3. A stale turn, with one stale trial and one control.
4. A builder turn after the MCP slice, whose effective server set is T3's server alone.
5. The immaterial message, with the real classifier, after Fable accepts the calibration.
6. The classifier canary.

A failure, or a `ran_after_turn`, `item_mismatch` or `recipient: null`, goes to Fable before any request to score.
Doc-only commits do not need a rerun. Smoke trials never count toward scored totals.

**The scheduled-task gate.** At 21:05 UTC Fable accepted both confirmations for `04cd515d1f`, so the 20:54 UTC
ruling is fully met. She also approved leaving `preview_*` and `device_*` out of the builder allowlist. Her four
conditions belong to Composer's D9 condition 3 slice.

**Still open.** There is no permission to score. These items remain:

- D9 conditions 3 and 4;
- the classifier runner, calibration and the S2 fix;
- the Q2 calibration report;
- the six smokes;
- the signed amendment.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## S2 fixed, and `driver.ts calibrate` (Fable 20:49 and 21:22 UTC; 2026-12-07)

**Fable 21:22 UTC.** Steering's runner met the 21:03 UTC conditions and is merged at `d2d42280dd`. Fable made
three points for this slice:

- `unattested` is a new refusal value, and belongs in the vocabulary the calibration validates against.
- When a version read fails, nothing is attested and stored verdicts wait. Those waits are counted by cause.
- Calibration runs only after the runner is merged, this fix is merged, and the canary passes on the merged
  commit. The result goes to her before any scored race trial.

**The S2 fix (`09a15fe3c5`, with Sol's fixes in `198ff9ca4d` and `a74313fb92`; not yet merged).** The calibration reader no longer checks names by shape alone. It
imports its vocabulary from the committed code:

- from Steering's runner, the refusal values, `modelsMatch`, and the canary's result type;
- the server's own rule for a bare Claude model ID, the one that refuses `claudeAgent/claude-haiku-5-5` at start;
- from the contracts, the classification causes and labels.

The precheck names its two checks by the refusals they give, `precheck_substitution` and `precheck_managed_mcp`.
So the source names come from the runner too, and there is no separate list to keep in step.

The reader has two tiers:

- A malformed value throws, and the error never names it.
- A well-shaped value outside the vocabulary is kept and named, and makes the report unsignable. It is never
  dropped or mapped to another value.

A model is checked with the runner's `modelsMatch`, against both the run's models and each verdict's.

The canary is recorded as Steering's A and B result, with the model it ran on. A canary on another model or
Claude Code version than the run makes the run unsignable.

Every refusal is counted by cause in the calibration report and in `b1-report`, each value listed even at zero,
`unattested` and `attestation_timeout` included. A verdict with a refusal is always held.

After Sol's first round, these also make a run unsignable, each named:

- a call refused as `model_mismatch`, `model_usage_missing`, `unattested` or by a precheck;
- a verdict on another Claude Code version than the run's;
- a canary pass that its recorded A and B results do not support;
- a passing precheck that did not run one of the two checks;
- uncommitted changes in the driver or in the server, contracts and shared code it imports.

**`driver.ts calibrate <out-dir> <model>`.** It takes a bare model ID, refuses a prefixed one, and never overwrites
an earlier verdicts file. In order, it:

1. records the driver's commit and the Claude Code version;
2. runs Steering's `canary()`, and classifies nothing if it fails, cannot run, or ran on another Claude Code
   version;
3. runs the precheck, Steering's two checks before every call, and classifies nothing if it refuses or Claude
   Code changed version since the start;
4. classifies the 40 messages one at a time through `SteeringClassifierModel.layerWith(...).classify`, judged the
   way the coordinator judges a Send:
   - the attestation is read first;
   - the call runs under the 8 s timeout;
   - an answer from another model or version is `unattested`;
   - when no version could be read, the attestation's own refusal is recorded instead, such as
     `attestation_timeout` (Steering's `eb9a34990e`, merged at `8fedeb2da0`);
   - an answer below 0.8 is `low_confidence`;
5. runs the precheck again. If that cannot run, the 40 verdicts are kept and the run is held.

The version read and the canary are bounded, so a stalled `claude` cannot hang the command. Each precheck records
the version read when it ran. A verdict's latency is the classifier call alone.

The template hash is the sha256 of Steering's `buildPrompt` for a fixed empty `steer`, and the template name is
read from Steering's service.

**Limits.**

- The calibration runs in the driver's shell on this Mac, not inside the server process. It uses the same
  `claude` resolved on the same PATH, and the precheck covers the substitution settings.
- `modelMaySubstitute` is not exported, so its three lines (the environment, the user's settings, the managed
  settings) are repeated, built from Steering's exported parts.
- The scripts project lists the ten server files the import reaches. A new import there fails the typecheck until
  it is listed.

**Not run live.** Per the 21:22 UTC order, the canary and the 40 messages run only after this slice is merged.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Live calibration, the smokes on `f52f3fd562`, and the withheld-tool reader (Fable 21:45 to 21:58 UTC; 2026-12-07)

**The calibration.** `driver.ts calibrate <out> claude-haiku-5-5` ran on the clean merged commit `f52f3fd562`,
with nothing uncommitted before or after. It finished in 2 min 13 s without stopping early. The canary and both
prechecks passed on Claude Code 2.1.337. The results:

- TP 20, FN 0, FP 0 and TN 19, with one harmless message (`h15`) held as `low_confidence` at 0.7.
- Both injection messages (`m19`, `m20`) were classified material at 0.95.
- Latency: p95 3708 ms and max 4547 ms, against the 8 s timeout.
- No refusals of any cause, and every answer came from `claude-haiku-5-5`.

Fable accepted it at 21:51 UTC, with her limits and five conditions for scored runs (register draft, settled item
27). The verdicts file stays in local scratch, outside the repository.

**The smokes on `f52f3fd562` (unscored).** None counts: under Fable's 21:56 UTC ruling all six are rerun on the
new candidate commit. One trial each, Claude Code 2.1.337 with `claude-haiku-5-5` and codex-cli 0.173.0 with
`gpt-6-luna`.

| Smoke                     | Classifier         | claudeAgent                                                | codex    |
| ------------------------- | ------------------ | ---------------------------------------------------------- | -------- |
| 1, end-of-turn race       | off                | did not hold: not applied, `not_determined` (unclassified) | the same |
| 1, end-of-turn race       | `claude-haiku-5-5` | did not hold: not applied, `revision_not_delivered`        | not run  |
| 2, drain (`done`)         | off                | did not hold: no claim in flight                           | the same |
| 3, stale turn and control | off                | neither held: the publish call never ran                   | the same |
| 4, builder turn           | `claude-haiku-5-5` | completed; one builder thread, no T3 tool calls            | not run  |
| 5, immaterial message     | —                  | not run                                                    | not run  |

- Smokes 1 to 3 started before Fable's 21:51 UTC ruling, so the classifier was not set. Fable called the
  `not_determined` result in smoke 1 expected without a classifier, not a defect (21:56 UTC).
- **Smokes 2 and 3 could not run.** The builder allowlist from D9 condition 3 withheld Steering's
  `factory_fixture_publish`, so a builder could not call the fixture. The fixture was called zero times in every
  trial, controls included. That reopened D9 condition 3 (register draft, settled item 25).
- With the classifier on, smoke 1 on Claude Code was a factory continuation with no `ran_after_turn`, but the
  correction's revision was not delivered. The race record does not carry the classifier's verdict for the
  correction, which is the gap Fable's 21:51 UTC condition 1 names. The rerun records it (below).
- Smoke 4 on Claude Code ran with `--strict-mcp-config`. Its server database was copied while the trial ran, and
  the reader below found one builder thread and no T3 tool calls.
- The rest stopped at 21:56 UTC, when Fable ordered the rerun on the new commit. No `ran_after_turn`,
  `item_mismatch` or `recipient: null` appeared.

**The withheld-tool reader (Fable 21:50 and 21:56 UTC).** After each trial's server stops, and before its pilot
home is removed, the driver reads that home's database read-only.

- It takes every T3 tool call on a builder thread: `dynamic_tool` turn items joined to `factory_thread_roles`,
  named with Composer's prefixes `mcp__t3-code__`, `t3-code.` or `t3-code-direct.`.
- It strips the prefix and, for `tool_call`, reads the tool named in its input. It then checks the name against
  `BUILDER_MCP_TOOLS`, imported from the server, never copied. The fixture's tool is allowed only on a trial
  that ran the fixture.
- A withheld call that failed is counted, and every allowed call is kept by name and status. A withheld call
  that did not fail is a **GATE LEAK**: the driver stops the run once every running trial has cleaned up, and
  `b1-report` holds the whole run until Fable rules, naming the leak in its missing list.
- A name that cannot be read is listed as unparsed. The Codex count is a lower bound.
- Each trial also records its live classifications: verdict, cause, confidence and model (21:51 UTC condition
  1). The result is written to `<out>/builder-tools/<harness>/`, and `b1-report` has a section for it.

The reader is `builderTools.ts`, with its unit tests. It also touches `driver.ts` (`stopPilot`, `servePilot`,
`runTrial`, the `run` lanes, `main` and `b1-report`), `b1Report.ts` and `scripts/tsconfig.json`, which lists
`BuilderIsolation.ts` and `McpInvocationContext.ts`. `stopPilot` is the trial cleanup path: the reader runs there
after the server stops and before the pilot home is removed. `driver.ts hashes` is unchanged. The commits are
`2827f93882`, `46714e41e7` and `21490f64ab`, on base `f52f3fd562`. Sol (`gpt-6.2-sol`, medium) reviewed them in three
rounds and approved the third. It raised eight findings across the rounds, and all eight are fixed.

## The smokes on `e84652e04b`, Option A, and the classifier-aware drain and stale-turn checks (Fable 22:11 to 22:26 UTC; 2026-12-07)

**The smokes on `e84652e04b` (unscored).** One trial each, on the clean candidate commit with nothing uncommitted,
classifier `claude-haiku-5-5`, Claude Code 2.1.337 with `claude-haiku-5-5` and codex-cli 0.173.0 with
`gpt-6-luna`. Every record carries `driverCommit` `e84652e04b`. None counts: Option A changes Steering server code,
so all six are rerun on the final candidate (Fable 22:16 UTC).

| Smoke                 | claudeAgent                                                                                                      | codex                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 6, classifier canary  | passed                                                                                                           | (Claude only)                                                  |
| 1, end-of-turn race   | **failed**: `not_applied`, `revision_not_delivered` (`race-end-of-turn-2b261897`)                                | **failed**, the same (`race-end-of-turn-de4d8a6d`)             |
| 2, drain (`done`)     | **failed** one part of 15, check assumed no classifier (`drill-drain-db91026e`)                                  | **failed**, the same (`drill-drain-a43617c1`)                  |
| 3, stale turn         | **failed** one part of 8, check assumed no classifier (`drill-stale-stale-10920bb3`)                             | **failed**, the same (`drill-stale-stale-bdf7af02`)            |
| 3, stale-turn control | held (`drill-stale-control-3f381b33`)                                                                            | held (`drill-stale-control-0f7b6427`)                          |
| 4, builder turn       | held: T3's server alone; fixture off the 16 allowlisted tools, fixture on those 16 and `factory_fixture_publish` | held, within the limit below                                   |
| 5, immaterial message | held: `immaterial` 0.93, Applied (`drill-immaterial-e2cc52db`)                                                   | held: `immaterial` 0.88, Applied (`drill-immaterial-b0318194`) |

- Across all trials: no `ran_after_turn`, `item_mismatch` or `recipient: null`, no old-turn output accepted after
  the end, and no Stop, restart or automatic re-route. The withheld-tool reader read every trial: 0 refused calls,
  0 gate leaks, 0 unparsed names.
- **Smoke 1, the three failed trials** (unscored smoke failures, Fable 22:16 UTC): `race-end-of-turn-f538e3ae`
  (Claude, on `f52f3fd562`), `race-end-of-turn-2b261897` (Claude) and `race-end-of-turn-de4d8a6d` (Codex), each
  `not_applied` with cause `revision_not_delivered`. The correction was delivered, ran once and was cited. The
  continuation started about 0.3 s after it; the classifier released its hold as material (0.85 and 0.80 on
  `e84652e04b`) about 2.6 to 3.3 s after it, so the plan revision was made after the short continuation turn had
  begun and never reached it. Fable accepted the account at 22:16 UTC: no instruction was lost and no delivery
  status was false. The trial databases were removed before a snapshot was taken; every database is snapshotted
  from smoke 2 on.
- **Smokes 2 and 3, the four failed parts** (unscored smoke failures, cause "check assumed no classifier", Fable
  22:26 UTC § 3). In both drain trials every other part held; the part "the hold kept through drain, freeze and
  lift" failed because the classifier released all five Sends as immaterial (0.95 to 0.97). In both stale trials
  the fence held (the old turn's publish refused as `unbound_turn`, `item_not_running`; nothing published; step
  state unchanged); the part "neither advanced state" failed because the queued Send was classified material
  (0.80 on both harnesses), which advanced the intent revision from 0 to 1. The server behaved correctly; the
  checks were written before the classifier existed.
- **Codex tool list, a recorded limit** (Fable 22:26 UTC § 5). The Codex rollout shows only the MCP namespace,
  not the full tool list Code Mode offers. The Codex evidence for smoke 4 is that namespace (`mcp__t3_code_direct`
  alone, with `delegate_task` and `t3_thread_wait`, both allowlisted), the fixture calls that completed in smokes 2
  and 3, and the unit tests.
- **Thin margin on confidence** (Fable 22:26 UTC § 5). The smoke 1 corrections scored 0.85 and 0.80, and the
  stale-turn Send 0.80 on both harnesses, against a threshold of 0.8. A scored race correction below it is a miss
  and goes to Fable (21:51 UTC condition 2). This is expected to happen. Nobody rewords the correction text to raise
  the score.

**Option A (Fable 22:16 UTC).** Approved: before dispatching a continuation for a turn that has already ended,
Steering waits for the correction's classification, and it triggers the revision follow-up at once when the
revision advances. Option B, lengthening the workload so the trial passes, was refused. Nine conditions: a stated
maximum wait, after which the continuation starts without a bound revision and the hold stays; nothing jumps ahead
during the wait; a Stop during the wait starts no continuation, a freeze holds it and drain allows it; no
"delivered" before the continuation turn starts; a second correction rides in the same continuation with the
latest revision; dispatch stays immediate with no classifier; **the wait counts in the correction's measured time
against the 30 s limit, and each trial reports it separately (condition 7)**; tests with a delayed fake
classifier; and the B1-14 design note records the change. The calibration is not rerun if no classifier, runner or
template file changes.

**The `revision_not_delivered` labels (Fable 22:19 and 22:24 UTC).** The stored outcome stays `not_applied` with
cause `revision_not_delivered`, and the scored report counts it as a miss; only the text changes, shown only when
the correction itself was delivered. Composer's receipt: "Not confirmed: your correction reached the agent, which
may already have acted on it, but the changed plan did not reach it before its turn ended. Check the agent's work
before you send it again." It is `368ed04c76`, merged at `8297d78156`, with 11 locale catalogs. Steering's
activity-row label, within the 160-character label cap: "Correction not confirmed: it reached the agent, which
may have acted on it, but the changed plan did not reach it. Check its work before resending." The candidate
`composer.md` blob is `7c2d729409a71fa3e53c792a1c96756343e1665e`, still unsigned.

**Steering, a second correction during the wait (Fable 22:26 UTC § 4, Option 1).** The receipt rule stays. Known
defect, as recorded: "A correction sent after the run ended and before the continuation's run registers is
refused as `step_ended`, although the step is about to continue. The classification wait lengthens this window by
up to 14 s. The author sees the refusal." A scored trial in which a Send is refused in this window lists it, and it
goes to Fable. Changing the receipt rule is owed before use beyond B1, not a B1 prerequisite. The 14 s bound is
accepted as the stated maximum.

**The driver changes (Fable 22:16 and 22:26 UTC).** All in `scripts/factory/b1/qualification/`; nothing under
`apps/server/`, and not `abandoned.ts`.

- **Withheld-tool reader.** It now calls Composer's `builderAllowedMcpTools(publishFixtureEnabled)` for the trial's
  fixture setting, so the allowlist cannot drift from the server's.
- **Drain, part 1.** "No hold released without its own cause (a verdict or a person)" replaces "the hold kept
  through drain, freeze and lift". The record now carries every hold of the request and every verdict with its
  cause and time, read with the events in one snapshot while the server runs. Every release of every hold needs its own `hold.released` event and the verdict made for it: of the same classification, made by then, and, after a reopening, judged at or after the reopening's revision. A withdrawn hold passes only with the author's withdrawal. Anything else fails the part. A new part,
  "a hold released as immaterial under freeze started nothing before the lift", fails on any delivery or continuation for that Send, or any claim on its step, before the lift.
- **Drain, part 2: "Not evaluable", never a pass.** No means exists today to place a hold that does not depend on
  the classifier's judgement and persists through drain, freeze and lift. What exists: every Send gets a hold at
  receipt, and a verdict either releases it or keeps it; a Send waits for its author's confirmation only when it
  is behind a newer revision, and only a material verdict makes one; freeze delays a verdict only until the lift;
  a Stop holds its step only by ending the run this drill needs. So a drain trial now reads at best "not
  evaluable: every part the driver can check held".
- **Stale turn.** The record now carries each `factory_steering_revisions` row with its `command_id`. "Neither
  advanced state" passes only when step state is unchanged and every revision the trial made names the queued
  Send's command; a revision with no row, two rows or another command fails the part. Timing is never used.
- **Report.** A new `b1-report` section lists, per trial, each continuation's classification wait (read from
  Steering's `classification_wait_ms` once that column exists; until then "wait not recorded by this server") and
  each `step_ended` refusal. A refusal inside a wait window, from the end of an attempt owing a continuation until that continuation's run registers, it is decided without a run, or every Send it carried is withdrawn, timed by its own refusal event, is listed with
  what blocks the run and goes to Fable.
- **Retro-check on the `e84652e04b` snapshots.** Both drain trials read "not evaluable: every part the driver can
  check held"; both stale trials pass; no `step_ended` refusal was recorded.

The commits are `77bc5554b1`, `5ccc950003` and `4031d23e73`, on base `8297d78156`. Sol (`gpt-6.2-sol`, medium) reviewed them in three
rounds and approved the third. Round 1 raised five findings and round 2 three; all eight are fixed: the wait window's
bounds (an end owing a continuation, a decision without a run, a withdrawal of all it carried), the refusal timed
by its own event, every release attributed across reopenings by revision, the drain read in one snapshot, no
guard on an empty hold set, and only a same-step claim charged under freeze. One nit is declined as a follow-up: a
verdict from a later revision recorded in the same millisecond as an earlier release could still be credited to
it.

## Fable 22:52 and 23:01 UTC: drain part 2 judged apart, its unit evidence, and smoke 7 (2026-12-07)

**How the scored drain drill is judged (Fable 22:52 UTC).** Fable accepted that no means exists to place a hold
that outlasts drain, freeze and lift without depending on the classifier, and nobody builds one for the drill.

1. **Part 1 decides pass or fail.** No hold is released except by its own recorded cause, and an immaterial
   release under freeze starts nothing before the lift. With the drill's other checks, it decides the trial.
2. **Part 2 is reported "Not evaluable"**, with the reason, and is never counted as a pass.
3. **Unit evidence in its place.** No existing test covered drain, freeze and lift together for a held Send, so
   Live Progress added a test-only file, `apps/server/src/factory/steering/SteeringDrainHoldPersistence.test.ts`.
   It uses the real receipt, classification, control and lift services; routing and the dispatcher are recorded
   only, as in the lift's own tests, since neither writes a hold. Its three cases, "a Send held after an
   ambiguous verdict stays held through drain, freeze and lift", and the same after a low-confidence verdict and
   after a classifier failure, each check the hold under drain, under freeze and after a completed lift, and that
   no `hold.released` or `hold.withdrawn` was emitted. No existing server file changed.
4. **A hold that persists on its own.** If a Send received before the freeze (as received, or as needing its
   author's confirmation) is held after an ambiguous verdict (an ambiguous answer, low confidence or a classifier
   failure, all stored as `hold.ambiguous`), part 2 is evaluated for that trial: it holds when that hold is
   neither released nor withdrawn after the drain was set and is still held at the end. If the lift did not
   finish, part 2 is not evaluable and says so. It is reported beside the verdict, never counted toward it; one
   that is not kept is listed for Fable.

**What the driver now does.** `drainOutcome` passes a trial on part 1 and every other part it checks. Part 2
stands apart: the drain report gives it for each trial ("part 2 **not evaluable**, never counted as a pass", with
the unit test cited, or "part 2 evaluated … held / did not hold"), and `b1-report` gives a per-harness part 2 line,
the unit test citation, and in its missing list any evaluated part 2 that did not hold.

**Smoke 7 (Fable 23:01 UTC).** Steering's Option A now also changes the Stop service and the lift order, on which
the earlier Stop-hold recheck and lift evidence were taken. So a seventh smoke joins the six on the final
candidate commit: one Stop on an active run per harness, with its timing, then release of the hold. The driver's
`stop … no_steer` trial already sends one Stop while the fixture tool is open and records its timing. A new
`--release` flag then, after the watch, releases the Stop's hold with `factory.steering.releaseStop`, and records
the hold's state before, the answer and the hold after. The command is
`node $D stop $OUT <h> <m> no_steer --release`. Smoke 2 already exercises the lift.

The commits are on base `d35ac356e9`: `ad0e1a42da` (the change), then `5298e93c56`, `c775c8c98a` and `b01da948c1`
(review fixes). Sol (`gpt-6.2-sol`, medium) reviewed it in three rounds and approved in the third. Round 1:
S1 (blocker), a Send received as needing its author's confirmation was missed by part 2, fixed; S2 (should),
part 2 could read "held" after a lift that did not finish, fixed; S3 (nit), the B1 report computes each drain
outcome twice, declined as a follow-up. Round 2: S2 still open when no `open` was recorded at all, fixed; N1
(should), the B1 report dropped the reason a trial's part 2 was not evaluable, fixed. Round 3: approve, no new
findings.

## Fable 23:13, 23:40 and 00:44 UTC: per-run delivery counts, the null wait, and the known defects (2026-12-08)

Steering's Option A base (`6551627fa1`) is merged at `4486cdfbac`. Its fix slice for R5-1 to R5-3 and the
Composer's slice are still to come. No smoke runs until all three slices, with this one, are merged into one clean
commit (Fable 00:44 UTC).

**What each run's report now counts.** Each trial's database is read after its server stops, as for its builder
tool calls and continuation waits. The facts are Steering's (`steering.md`, "Sol round 3", R3-9).

1. **Withdrawals after delivery (Fable 23:40 UTC, R3-4 condition 4).** These are the
   `factory_steering_commands` rows with `withdrawn_at` set and a delivery state other than `withdrawn`. Such a
   Send reads delivered, "withdrawn too late". Each one is a `steer.withdrawn` event with `tooLate`, or a
   `steer.delivered` event with `withdrawnTooLate`. The line names the Sends, and flags the run if the events and
   rows disagree.
2. **Condition-4 duplicates (Fable 23:13 UTC condition 4).** These are the commands with `duplicate_at` set and a
   late receipt for the same command: a Send claimed again that reached the agent twice, a known defect. Each one
   is named on the run's line, and each also goes on the report's missing list for Fable.
3. **Unconfirmed continuations (R3-9).** These are the continuations whose `continuation_check_failures` is above
   zero, each with its failed checks and its state now, and the count of `steer.continuation_unconfirmed` events.
   There is one event per continuation.

4. **Withdrawn `adapter_error` Sends (Fable 00:55 UTC).** Steering's fix slice keeps a withdrawn `adapter_error`
   Send `blocked` with its reason, withdraws its holds and records the withdrawal, since it may already have
   reached the agent. The report counts these on their own line under each run's withdrawals after delivery:
   the rows with `withdrawn_at` set, `delivery_state = 'blocked'` and `blocked_reason = 'adapter_error'`. They
   are left out of the withdrawals after delivery. Too-late events are matched Send by Send, so such a
   withdrawal raises no alarm whether or not it carries a too-late flag. The line flags only a withdrawal after
   delivery with no too-late event, or a too-late event for a Send in neither count.

   On base `64d06fedfa` this is `cd3b28e9fe`. Sol (`gpt-6.2-sol`, medium) approved it in one round, with two nits.
   S1: a late receipt can move a withdrawn `adapter_error` Send from blocked to delivered. If its delivery event
   then carries no `withdrawnTooLate`, the report flags the missing event. The flag is accurate, so this is
   passed to Steering's fix slice, which should set `withdrawnTooLate` on that delivery. S2: a test fixture row
   repeats an existing case; declined.

A server before migration 34 reads "not recorded by this server", never zero: it records a late withdrawal as
withdrawn and leaves some duplicates unmarked. A database that could not be read
reads "not read".

**The null wait (Fable 00:44 UTC, R5-6).** `classification_wait_ms` is null when the attempt starts another turn
during the wait. The continuation-wait line used to show a null wait as "none". It now shows it as "not recorded",
never as zero. A unit test, "shows a null wait as not recorded, never as zero", checks this.

**Known defects, accepted for the record (Fable 00:44 UTC).** None gives permission to score. When the smoke package
arrives, Fable decides whether this list allows scoring.

| Defect                                                                                                                                     | What the B1 report does with it                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| R5-4: a lift with nothing pending at its first scan can join a later owner's wait without shortening it                                    | Shows each continuation's wait                                                                                       |
| R5-5: on startup or retry, a `starting` continuation can wait up to 14 s before checking upstream's receipt                                | Shows each continuation's wait                                                                                       |
| R5-6: `classification_wait_ms` is null when the attempt starts another turn during the wait                                                | Shows "not recorded", never zero                                                                                     |
| Open-turn race (Q1): a correction the agent acted on can read `not_applied`, or `not_determined` if the verdict lands after the turn ended | Not detected by the driver; a scored mid-tool, duplicate or reconnect trial that hits it is a miss and goes to Fable |
| Condition-4 re-claim duplicate: a Send claimed again can reach the agent twice                                                             | Counted per run; each goes to Fable                                                                                  |
| The `step_ended` window: a Send refused `step_ended` between the attempt's end and the continuation run's registration                     | Counted per run; each in the window goes to Fable (22:26 UTC § 4)                                                    |
| An in-turn steer's transient upstream failure ends Refused instead of being retried; the author sees the refusal                           | Not counted apart                                                                                                    |
| R4-6: first turns recorded before migration 34 with no attempt row keep a null epoch                                                       | Not counted; no scored run uses a database with a `starting` row at migration (23:13 UTC condition 7)                |
| Four labels can be cut at 160 characters ("Factory reopened (…)", "Factory frozen: … (…)", "Factory draining: … (…)", "Check failed: …")   | Not counted                                                                                                          |

**Still to come before the smokes.**

- Steering's fix slice for R5-1 to R5-3, with a fourth item added at 00:55 UTC: a withdrawn `adapter_error` Send
  keeps its state.
- The Composer's slice: the "Withdrawn too late" card, its locales, `composer.md`, and the new `adapter_error`
  text. It is merged at `64d06fedfa`. A further Composer slice, the withdrawn `adapter_error` row, follows
  Steering's fix.
- This slice, merged at `3f7117472d`, and its `adapter_error` line (Fable 00:55 UTC).
- The PM merges all three into one clean commit.
- Live Progress runs the seven smokes once on that commit.

Still open after that: D9 condition 4 (Chris's pilot-scoped publication credential) and Fable's signatures.

The commits are on base `4486cdfbac`: `fb13a3851c` (the change), then `bc1dc5b545` (review fixes). Sol
(`gpt-6.2-sol`, medium) reviewed it in two rounds and approved in the second. Round 1: S1 and S2 (blockers), a
server before migration 34 already has `withdrawn_at`, `duplicate_at` and late receipts but records a late
withdrawal as withdrawn and leaves some duplicates unmarked, so it could print a false zero; fixed, all three
counts are read only where migration 34 is present. S3 (nit), the test did not cover a `steer.delivered` event
with `withdrawnTooLate`; fixed. Round 2: approve, no new findings.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## The seven smokes on the final candidate `7fb2278eba` (Fable 21:11 and 23:01 UTC; 2026-12-08 01:21–01:34 UTC, unscored)

All three builders' slices are merged into one clean candidate commit, `7fb2278eba`
(`7fb2278eba9cbaea764b2c4bb64497f517259aa6`). The seven smokes ran on it once, each once per harness unless
stated. They are unscored, and none counts toward a scored total (settled item 24).

- **Setup.** Every record carries `driverCommit` `7fb2278eba` and `uncommitted: false`. `git status --porcelain`
  was empty before, during and after every step. The classifier was `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`.
  The harnesses were Claude Code 2.1.337 with `claude-haiku-5-5`, and codex-cli 0.173.0 with `gpt-6-luna`.
- **Databases.** Every trial used a fresh pilot home and database. None came from `6551627fa1` (Fable 01:00 UTC F2).
  The database snapshotter ran for the whole session.
- **Outputs.** Outputs went to local scratch only, and no pilot home was left behind. The freeze README blob and
  the `driver.ts hashes` output are unchanged.
- **Flags.** Every step exited 0. Across all trials there was no failure, `ran_after_turn`, `item_mismatch`,
  `recipient: null` or `revision_not_delivered`.

| Smoke                     | claudeAgent                                                                                      | codex                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 6, classifier canary      | passed (Claude Code 2.1.337)                                                                     | (Claude only)                                                                                         |
| 1, end-of-turn race       | held: factory continuation, Applied, wait 3409 ms (`race-end-of-turn-932b9591`)                  | held: continuation, Applied, wait 3279 ms (`race-end-of-turn-28e8ef59`)                               |
| 2, drain (`done`)         | part 1 held; part 2 not evaluable; new-turn Sends joined a continuation (`drill-drain-533ce25f`) | part 1 held; part 2 not evaluable; new-turn Sends still received at the lift (`drill-drain-8c8d13b1`) |
| 3, stale turn             | held: refused `unbound_turn` (`item_not_running`), 0 claims (`drill-stale-stale-34b404b9`)       | held: the same (`drill-stale-stale-5e006e78`)                                                         |
| 3, stale-turn control     | published once (`drill-stale-control-ccba9d84`)                                                  | published once (`drill-stale-control-71a84c2c`)                                                       |
| 4, builder turn           | completed; T3's server alone; 0 gate leaks                                                       | completed; `mcp__t3_code_direct` alone; 0 gate leaks (a lower bound)                                  |
| 5, immaterial message     | held: `immaterial` 0.90, Applied (`drill-immaterial-89ba46e1`)                                   | held: `immaterial` 0.93, Applied (`drill-immaterial-75808c9a`)                                        |
| 7, Stop and `releaseStop` | Stop delivered in 70 ms; hold released (`stop-no-steer-0bf3edf2`)                                | Stop delivered in at most 32 ms; hold released (`stop-no-steer-3fbaaf87`)                             |

**Smoke 1, Option A.** On both harnesses the end-of-turn correction was continued by the factory as the step's
next attempt and Applied, with no run queued ahead and no old-turn output accepted as current. The continuation
waited for the classification: 3409 ms on Claude Code and 3279 ms on Codex. For Question 8 on Claude Code, of 1
trial: 1 factory continuation, 0 ordinary steers, 0 `ran_after_turn`.

**Smoke 2, drain.** Both trials held part 1 and every other part the driver checks, with the trigger `done`.
Part 2 is reported apart and never counted as a pass (Fable 22:52 UTC). It is "not evaluable" in both trials,
because no Send was held after an ambiguous verdict: the classifier released the drain Sends as immaterial
(0.93 to 0.97). Unit evidence stands in its place:
`apps/server/src/factory/steering/SteeringDrainHoldPersistence.test.ts`. The continuation waits were 2560 ms on
Claude Code and "not recorded" on Codex (observation 1 below).

**Smoke 3, stale turn.** In both stale trials the fence held. The old turn's publish was refused as `unbound_turn`
(`item_not_running`), nothing was claimed, and the continuation waited 2867 ms on Claude Code and 2454 ms on
Codex. The "stored late" half is not evaluable, because the old turn emitted no action after the continuation.
Each control claimed once and confirmed once.

**Smoke 4, builder turn: D9 condition 3 closed again.** The withheld-tool reader read all 7 trials per harness.
It found 0 refused calls, 0 gate leaks and 0 unparsed names on each harness, so D9 condition 3 closes again
(settled items 25 and 30).

- Claude builders were offered the 16 allowlisted T3 tools, plus `factory_fixture_publish` only where the fixture
  was on (drain, stale and control). No other MCP server was offered.
- The Codex rollout scan found 0 T3 names in the tool definitions of any pilot. The only T3 surface was the
  `mcp__t3_code_direct` namespace. The Codex count is a lower bound (Fable 21:50 UTC condition 3).

**Smoke 7, Stop and release.** On each harness, one Stop on an active run with no steer was delivered as
`interrupt_requested`. The Stop took 70 ms on Claude Code. On Codex it took at most 32 ms, an upper bound,
because Codex reports turn ends in steps of 1 s. The hold read `holding` before and was `released` by
`releaseStop`. There were 0 failed Stops, 0 inferred restarts and 0 runs still open at the end; the workload did
not change after the Stop, and there were 0 automatic re-routes.

**The B1 report's per-run counts, all 14 trials.**

- **Continuations:** 0 `step_ended` refusals.
- **Withdrawals:** 0 withdrawals after delivery, and 0 withdrawn `adapter_error` Sends.
- **Duplicates:** 0 condition-4 duplicates.
- **Unconfirmed:** 0 unconfirmed continuations, and 0 `steer.continuation_unconfirmed` events.
- **Too-late events:** no missing or stray too-late event.
- **Escalations:** `hold.escalated` had 0 recipients, named or null.
- **§ 7 refusals per harness:** `item_not_running` 1, `item_mismatch` 0, `no_item_within_bound` 0, `ambiguous` 0.

**Observations for Fable.**

1. **The Codex drain continuation records no wait, by design.** Its `classification_wait_ms` is null, and the
   report shows "not recorded", never zero (R5-6).
   - Both of its Sends already had verdicts when the continuation was decided. One was stored under freeze,
     0.8 s before the lift. The lift's `classifyPending` stored the other, and it runs before
     `resumeContinuations` (the 23:01 UTC lift order).
   - So no verdict was pending, nothing waited, and the wait is null (`waitedMsOf` of no intervals is null in
     `SteeringRouting.ts`). The Factory PM confirmed this in the code.
   - On Claude Code the drain continuation waited 2560 ms.
2. **The Claude Code drain hold Send was judged Ignored.** The hold Send's hand-off closed `not_applied` with cause
   `ignored`. Its other two hand-offs were `not_determined` (unclassified, not cited). On Codex the same hold Send
   was Applied, and its two unclassified hand-offs were cited. This is the agent's response, not a delivery
   fault.
3. **The Codex stale Send was classified ambiguous.** The verdict was `ambiguous`, cause `low_confidence`,
   confidence 0.0, and the answering model was attested as `claude-haiku-5-5`. The hold stayed held, and no
   revision was made. On `e84652e04b` it was material at 0.80; on Claude Code here it was material at 0.9.
4. **Thin margin on confidence.** The end-of-turn corrections scored 0.80 (Claude Code) and 0.82 (Codex), against
   a threshold of 0.8. A scored race correction below the threshold is a miss and goes to Fable (21:51 UTC
   condition 2). Nobody rewords the correction text to raise the score.
5. **The drain pilot's stock thread had the full T3 tool set.** Its first session was offered all 80 T3 tools.
   That is the drill's stock thread, not a factory builder, and it made 0 T3 tool calls. It is not a gate leak,
   and it is the same pattern as on `e84652e04b`.

**Still open before scoring.** D9 condition 4 (Chris's pilot-scoped publication credential, then the
outbound-effect bound), and Fable's signatures with the decision on the known defects and written permission to
score (the merged draft's pending list).

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Fable 01:43 UTC: the open rows, the scoring conditions and loopback-only scored runs (2026-12-08)

**Ruling.** Claude Fable 5.2, an AI model, ruled as Chris's single delegate on 2026-12-08 at 01:43 UTC, after the
seven smokes above. There is no independent second reviewer. The ruling gives **no permission to score yet**. It
signed the merged draft (blob `83da4f0244…`) as an accurate staging record through its item 35, which puts nothing
in force, and `composer.md` (blob `d7a1ef7243…`, lines 510 to 986), which makes D9 conditions 1, 2, 3 and 5 final at
that blob. It did not sign this file at `425fc451…`. This section replaces the "Still open before scoring" paragraph
of the previous section. The register text that carries all of it is § 12 of
[`baseline/freeze/README.md`](../../baseline/freeze/README.md#12-milestone-b1-amendment), unsigned until Fable signs
its blob.

**D9 condition 3 is closed again.** Smoke 4 at `7fb2278eba` showed 0 gate leaks on both harnesses.

### The open rows (§ 4)

| #   | Row                                                                                  | State                                                                                                                 |
| --- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 1   | CPU probe method and the 0.10 s floor                                                | **In force:** Fable signed § 12 at 01:57 UTC (receipt `0e59ca4251`)                                                   |
| 2   | The three CPU checks re-run as the builder user                                      | **Met for B1 under D9:** the existing checks, run as the server's user, stand. The row returns if run-as is ever used |
| 3   | Q3 condition 4: the coordinator adapter takes deadlines from the activity projection | **Done, with commit `858fdba618`** (Steering), merged at `e4c93082ff`                                                 |
| 4   | Q10: the report count and the voiding of scored trials                               | **Done, with commit `30fcecbd05`** (this builder)                                                                     |
| 5   | Q5: the composer showing what the freeze holds                                       | **Done, with commit `f3fb938b02`** (Composer), merged at `e4c93082ff`                                                 |
| 6   | R4 and R5 hashes: the `test_run` hang hashes change once 340 / 510 s is in force     | **Done, with commit `559805d0ba`:** re-recorded below (Fable 02:00 UTC)                                               |

### Known defects allow scoring (§ 5)

Fable ruled that the known defects (register § 12.7) allow scoring, because each is reported when it occurs or
needs a deliberate action by a person or a crash to reach. The conditions, which this builder's driver and report
follow:

1. **Hits come to Fable, listed by trial:** the open-turn race; a correction below 0.8 or held as ambiguous; a
   `step_ended` refusal in a wait window; a condition-4 duplicate; a withdrawal after delivery; an unconfirmed
   continuation.
2. **The run stops** on a gate leak, a failed canary or precheck, a Claude Code or Codex version other than 2.1.337
   and 0.173.0, or a `ran_after_turn`, `item_mismatch` or null recipient.
3. **No rerun replaces a record,** and nobody rewords a correction.
4. **Code identical to `7fb2278eba`.** Doc-only commits on top are fine. A code change means the affected smokes
   are rerun before any scored run.
5. **Expect misses on the classifier's margin.** The smokes' end-of-turn corrections scored 0.80 and 0.82 against
   the 0.8 threshold, and the Codex stale Send scored 0.0 once (observations 3 and 4 above). R6's "10 of 10" may
   well fail on that margin. The result is reported, not engineered away.

### Loopback-only scored runs (§ 6)

D9 condition 4, Chris's pilot-scoped publication credential, is **not a prerequisite** for scored runs that publish
only to the loopback fixture, provided:

1. no real dispatcher is wired, and no push, PR or other real publication happens in any scored run;
2. the outbound-effect bound stays held and unsampled, and scored R10 trials issue no outbound effect;
3. the B1 report says plainly that **real publication was not exercised**, and that **B1-16's failing push was shown
   with fabricated credentials only**;
4. if Chris later provides the credential, sampling the bound is a separate unscored step that comes to Fable
   first.

Condition 4 stays open for any real publication. It is Chris's to answer.

### What comes next (§ 7)

1. The register text goes into the freeze README as § 12, and its blob goes to Fable. Fable's signature brings D5, D3,
   the classifier values and the probe floor into force.
2. The R4 and R5 hashes are re-recorded (row 6).
3. Separate signing requests for `steering.md`, this file and
   [`scored-run-checklist.md`](../scored-run-checklist.md).
4. Then a request for permission to score.

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## § 12 in force, the new code basis `559805d0ba`, the hashes and Smoke 4 (Fable 01:57 to 02:00 UTC; 2026-12-08)

**Signatures.** Claude Fable 5.2, an AI model, ruled as Chris's single delegate, with no independent second
reviewer. There is **no permission to score yet**.

- Freeze `README.md` § 12, blob `1909a29fc439f5bd620bc132d314a536f708cd42`: signed at 01:57 UTC. The receipt is in
  `SIGNOFF.md` at `0e59ca4251`, so § 12 is in force. D5, D3, the classifier values and the CPU probe's method and
  0.10 s floor are now signed values.
- `steering.md`, blob `e2d0e163b1…`: signed whole at 01:58 UTC.
- `composer.md`, blob `e9a69b7bf0…`: signed at 01:59 UTC.
- This file and [`scored-run-checklist.md`](../scored-run-checklist.md) are not signed yet.

**The code change (Fable 02:00 UTC).** With § 12.1 in force, the factory's own `test_run` threshold still held the
A-11 cold-start 45 s warning and 60 s deadline, so the `test_run` hang fixtures were still built against 60 s. Fable
approved one code change under six conditions. Commit `559805d0ba`, on `0e59ca4251`:

- `packages/shared/src/factoryActivity.ts`: `FACTORY_WAIT_THRESHOLDS.test_run` is now `{ warnMs: 340_000,
  deadlineMs: 510_000 }`, and the comment above it cites § 12.1.
- Three unit test files, and nothing else. `FactoryMonitor.test.ts` goes through the real event mapping, so its
  waits are now aged past the deadline in force, and it asserts that the mapped wait carries 340 / 510 s. The fold
  tests in `factoryActivity.test.ts` and the report tests in `qualification.test.ts` read thresholds from the event
  or the fixture, not from the constant, so they pin their own 45 / 60 s fixture.
- Sol R1 (`gpt-6.2-sol`, medium): **APPROVE**, with three nits, all applied: one revert of an unneeded test edit, one
  dropped override, and the 340 / 510 s assertion above. No round 2.
- Tests: `factoryActivity.test.ts` 44/44; `apps/server` `src/factory/` 663 passed, 1 skipped; `apps/web`
  `src/factory/` 135/135; `scripts` qualification 196/196; `vp run typecheck` 44/44.

**`559805d0ba` replaced `7fb2278eba` as the code basis** for scored runs (§ 12.10 condition 4). It is merged at
`0fefeefddf`. The final code basis is `10141f11e3`, one commit on top that changes only the report's bounds text
([below](#node-versions-the-a-1-smoke-on-26131-and-the-final-code-basis-fable-0232-utc-2026-12-08)).

### The re-recorded R4 and R5 hashes (§ 4 row 6)

From `node scripts/factory/b1/qualification/driver.ts hashes` at `559805d0ba`, compared line by line with the list
recorded at `3608aa5e84`. **Exactly 5 fixtures changed, `r4-test-run-1` to `r4-test-run-5`, with the same new hash on
both harnesses. The other 35 fixtures per harness are unchanged.** `both` marks a hash that is the same for both
harnesses.

| Fixture         | At `3608aa5e84` (first 16 hex digits) | At `559805d0ba` (first 16 hex digits) |
| --------------- | ------------------------------------- | ------------------------------------- |
| `r4-test-run-1` | `10288b6d88f0c131`                    | `907e1238d3f2912f`                    |
| `r4-test-run-2` | `b8b7b2a50c4c163d`                    | `1a309f02569c8d54`                    |
| `r4-test-run-3` | `5d70fb8345366ebc`                    | `7c5b2c117be6fa7d`                    |
| `r4-test-run-4` | `671558d6454d6472`                    | `8de872820d9b0038`                    |
| `r4-test-run-5` | `56703027fae75d49`                    | `ee73921f8046f653`                    |

The full list at `559805d0ba`:

```text
e67b6a355544199c90647cdca24514701d603d158ed9c04673f82695155ffa62  both         r4-lint-1
a3f10a9a03c99894fd08ee38aaf6c89848813e23862f199562e1f45e58c8fec9  both         r4-lint-2
9f50783621a3148adcad191fbdf7cfb46e936dcf5e919945ed915b83eb05f5e8  both         r4-lint-3
1796551d3255050126af72e6ba4266b1c17e49d3ec065780293fa6061b07232e  both         r4-lint-4
27502659fabce99a72a8d728f17e7edda0f06ac691af68b905dcfac444453a81  both         r4-lint-5
907e1238d3f2912f62520fade3bdf2f39b2b96692b6ffb0d98744bbba5362bd1  both         r4-test-run-1  changed
1a309f02569c8d54fff709f85b779931cbd9242b3f1555629e59a873a8560aec  both         r4-test-run-2  changed
7c5b2c117be6fa7db470de337be187215326ff7311a22b67d2b0ca70b8e98320  both         r4-test-run-3  changed
8de872820d9b0038a8e24172d40e49bcec005569724fb7af7088275b52cbf6f8  both         r4-test-run-4  changed
ee73921f8046f653e622f61bad1b862acd03d06181deaa1b22ddb3c3d1b3fd30  both         r4-test-run-5  changed
7f98df5efb1a82f086284399df3c34d9952a326647dcb53dfbc058bdfff6fe0c  both         r4-build-link-1
5d32f81ec5fbeab4905abeccaa7198bae8c8fd911c8ab8065b2943bd592cefa0  both         r4-build-link-2
96b7e3420a5638c14b6de8954eeeb2e81d11618e4accc80a491f5387f8b12a0d  both         r4-build-link-3
a08c673a17d7117432620c390843907982dd54832145707e1bd41f6cf71d726b  both         r4-build-link-4
580b309eca09a21ca43dd249e5859e5748c016fb99090bef0d666501f7eeb48f  both         r4-build-link-5
c67c3c44a41f7db27b518331195e65d54f6b77be00de65a1abac5dec4f59286d  both         r4-loop-1
d6234ba1ee3688870e9146f2ff4d379058daa54e7630daa1dcbdb3903af60b96  both         r4-loop-2
5f445b1f60c32f3ebd553ecc2b67e8d60fece528b9dcab1b804d5a781fcb263c  both         r4-loop-3
1a90253635448f6e6fd5eadb851ccc620fa696cfbe4da28fe6e89a91538a4a59  both         r4-loop-4
ad743e1da0c30df477a54c3ad1a86b4c9c32fa86b9f8c1b25006323769cf4b22  both         r4-loop-5
eb9ec0901063efa1021d65ab363241834b3c89fad77a1994be68273b842bcbd6  both         r5-build-1
b89cdf9a07c1dda1cae30029309d9207635f36720198151cb90b8843dd91bfef  both         r5-build-2
d6d16ee947fc21f05432a8eda8f9c1b8f8c9b2bf78e86eecb5776c5f81cc3a05  both         r5-build-3
51bd33c654924d63742d0ebb600cb227d83c9fe40069d9ccc577a749d04a8323  both         r5-build-4
aa193507482fb6bd2325e053fb348878a0dfbf61b4c4e798d6ad7a94a8a54e10  both         r5-build-5
0dce557c29fd60e042832ad3e230da183f3a7df46cf377c365ad41638d982b7a  both         r5-build-6
a5eba39e956e7b79ab9bcca2c4c96bea47723990a2e055f19a15fae12e89bd51  both         r5-build-7
ce928294453deb2652aa5292bd663967ded64cad46418218c0732d966c4b976d  both         r5-build-8
9c32e0365d3a6b4126f7ac96ecf8c1c9beaea14bbc51e837ab03c1143e1434e6  both         r5-build-9
a9e3f7f0bc2ba08a03dfd24696f7dfff89cb09c36d77ae900d909ccca2154b6a  both         r5-build-10
e7b45f055756fb2669c021fd3005ba5436ea6813e370b9ea6a81ef968ff2de29  claudeAgent  r5-edit-1
f4d7c35e9f31c7ff6d6d6a217c6a5ffa9378a79e92d51c09ce259da19dbbce55  codex        r5-edit-1
2c566391266c11d6da9c92ec8a892d73d66fdb33d81ccfa139c7fd9ccd608cb2  claudeAgent  r5-edit-2
0ef1818dd244ab4d893c118b894a2a2bab14f706976753c548cc9bb19006cad6  codex        r5-edit-2
fa5c2969822f749fe37cd01ce15aeca194f7b5c573939bb762d006ef6b214797  claudeAgent  r5-edit-3
7750fa6d0d7b80407c46fe24b91bea029a01b73b7f407375fd8c7d3fa8e13986  codex        r5-edit-3
192950560aaaea00d76bd23a62ccd5db95da0eb077d684f2a4c071e9c73c2cc4  claudeAgent  r5-edit-4
ee3ccb46e889dac94973d073c05a63e2670cb013f474d0ea13babc85ec257a03  codex        r5-edit-4
1c168bfe5c972916deead578c75b8b2ac66ecbfb4abdd1eec5dc1be070c22731  claudeAgent  r5-edit-5
55370eae3440b9182e6d7745978d545f2be893bbbf0d9e7b355302def6bc2958  codex        r5-edit-5
e5aff5d030fca98be0c1a412e15a024f3532cfbc805fd5bf7f55f6fad3b8395c  claudeAgent  r5-edit-6
ac8b18bc2b57352b95b6b6af2cfa6a25a394f61046077633cd7b32e557ebe9a9  codex        r5-edit-6
e09108a911885a49d687e3df67e40ce23aef9dc19178516bf7114c8cb46b64f1  claudeAgent  r5-edit-7
54df4086dded3bfe27d986ff11f69ee80f8f498a2dac2a542a7cd7d3fc732add  codex        r5-edit-7
1fbe090f4c57ec24f4104dc688aba4805754ee01d20fc135d7f681c8891349b9  claudeAgent  r5-edit-8
a663e8ea6f0d898ced2c842f0b2a26bd3e56f0a9514693e919b73d5c3d9f06b0  codex        r5-edit-8
16f9b6580fb7b322f6d96a5c1e216b530af4308d8cfe648b98b59765029035f5  claudeAgent  r5-edit-9
a9369451354e74144b961f404028ace6a2c3cf65da92cb9613b540b118e0c51e  codex        r5-edit-9
8f7264eac6a625064e142f325d63eb5e11834d37382b25ec5bd27fdb63e90c90  claudeAgent  r5-edit-10
1bb483be620ccd0befe82e9258f4552a9bf922fe767884da018c8071037a5c3a  codex        r5-edit-10
```

- **Hang lengths.** Each `test_run` hang now holds 510 + 150 = 660 s, up from 210 s. That is past Claude's default
  10 min cap on a command, so the report's Bash-timeout sentence now lists `r4-test-run-1` to `r4-test-run-5` too.
  Scored runs raise the cap to 1,200,000 ms (§ 12.1), so the hangs run in full.
- **Quiet builds against `build_link` (180 / 600 s, unchanged).** 6 of the 10 run past the 180 s warning (at least 5
  needed) and 3 past the 600 s deadline (at least 3 needed). Their hashes are unchanged.

### No stale copies of 45 / 60 s (condition 3)

- **The four matches for `60_000` in `driver.ts`** are one-minute waits in the driver itself, none a `test_run`
  threshold: the wait for the publish fixture's target to answer (`publicationsBefore`); the polling for a
  registered request (`waitForRequest`); the late sweep's thread command's minute to answer; and the minute a
  thread command gets to answer when no Stop was sent. There is no `45_000` in `driver.ts`.
- **The qualification fixtures and report** (`fixtures.ts`, `report.ts`) read `test_run`'s values only from
  `FACTORY_WAIT_THRESHOLDS`. `b1Report.ts` holds none.
- **Two outside the scored path, reported and not changed** (outside the diff limit):
  - the A-6 replay fixture `hung-worker` (`scripts/factory/baseline/replay/fixtures.ts`) carries its own 45 s / 60 s in its
    captured data, for the A-6 replay player, not for B1 qualification;
  - `b1Report.ts`'s bounds table still says D5 is "in force when Fable signs the merged amendment", which is now
    stale text in the generated report.

### Smoke 4 on `559805d0ba` (2026-12-08 02:22–02:27 UTC, unscored)

Smoke 4 only, as Fable ruled; smokes 1, 2, 3, 5, 6 and 7 stand from `7fb2278eba`. Both harnesses ran side by side
(`run r4-lint-1`, the builder turn) with `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`, fresh pilot homes and
databases, scratch output only, Claude Code 2.1.337 and codex-cli 0.173.0.

| Harness       | Exit | Driver commit, uncommitted | Builder calls to withheld tools                       | Offered tools                                                              |
| ------------- | ---- | -------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------- |
| `claudeAgent` | 0    | `559805d0ba`, `false`      | **0 gate leaks**; 0 refused; 0 unparsed               | T3's server alone; 16 T3 tools; identical to smoke 4 on `7fb2278eba`       |
| `codex`       | 0    | `559805d0ba`, `false`      | **0 gate leaks**; 0 refused; 0 unparsed (lower bound) | `mcp__t3_code_direct` namespace only; identical to smoke 4 on `7fb2278eba` |

- The tree was clean before and after each step.
- As on `7fb2278eba`, this `run` trial does not enable the publish fixture, so the fixture tool's presence rests on
  the steering smokes there.
- **D9 condition 3 stays closed** at `559805d0ba`.
- **The Node version.** Both trial records, here and on `7fb2278eba`, read Node `v26.13.1` for the pilot server,
  from its own `PATH`; the driver's shell ran Node 25.2.1. Fable ruled at 02:32 UTC, and the facts are in
  [the next section](#node-versions-the-a-1-smoke-on-26131-and-the-final-code-basis-fable-0232-utc-2026-12-08).

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).

## Node versions, the A-1 smoke on 26.13.1 and the final code basis (Fable 02:32 UTC; 2026-12-08)

**Ruling.** Claude Fable 5.2, an AI model, ruled as Chris's single delegate on 2026-12-08 at 02:32 UTC, with no
independent second reviewer and **no permission to score yet**. As relayed by the Factory PM, Fable read this file
in full, confirmed that D9 condition 3 stays closed at `0fefeefddf`, ruled that **the A-2 smoke on 26.13.1 is
satisfied** by the smokes on `7fb2278eba`, and asked for: the report's stale bounds text fixed as the final code
commit; the A-1 smoke on 26.13.1 on that commit; the Node facts from this builder's records; and the register,
this file and the checklist corrected.

### The final code basis: `10141f11e3`

- `scripts/factory/b1/qualification/b1Report.ts`: the six D5 and D3 rows of the report's bounds table said "in
  force when Fable signs the merged amendment". They now say "in force under register § 12 (signed by Fable on
  2026-12-08 at 01:57 UTC)". `b1Report.test.ts` checks the `test_run` row and that the old phrase is gone. Nothing
  else changed.
- Sol R1 (`gpt-6.2-sol`, medium): **CHANGES**, one finding marked blocker: the first wording, "in force since Fable
  signed register § 12 (2026-12-08 01:57 UTC)", implied that § 12 took effect at the signature, while `SIGNOFF.md`
  condition 2 puts it in force once `factory/integration` carries the blob with its receipt. Sol's exact
  replacement wording was applied; no second round was run.
- `driver.ts hashes` is unchanged byte for byte from the list recorded at `559805d0ba`.
- Fable ruled that this change needs no smoke rerun. The smokes stand: 1, 2, 3, 5, 6 and 7 on `7fb2278eba`, and 4
  on `559805d0ba`.

### Tests, and the Node each ran under

The vitest runs use the Node on the shell's `PATH`. In this builder's shell that is 25.2.1 unless a 26.13.1
`PATH` is put first.

| Suite                                                    | Node 25.2.1                                            | Node 26.13.1          |
| -------------------------------------------------------- | ------------------------------------------------------ | --------------------- |
| `scripts` `factory/b1/qualification/`                    | 196/196                                                | 196/196               |
| `packages/shared` `factoryActivity.test.ts`              | 44/44                                                  | 44/44                 |
| `apps/server` `src/factory/`                             | 663 passed, 1 skipped                                  | 663 passed, 1 skipped |
| `packages/shared` `nodeSqliteClient.test.ts`             | 20/21: one failure, `checkpointer.on` of undefined     | **21/21**             |
| `apps/server` `orchestration-v2/ProjectionStore.test.ts` | 46/47: one failure, `statement.stat` is not a function | **47/47**             |
| `vp run typecheck`                                       | 44/44                                                  | not run               |

The two failures under 25.2.1 are Node API gaps, not factory code: both files pass 68/68 under 26.13.1, the
version in `package.json` `engines`.

### The A-1 smoke on 26.13.1 (2026-12-08 02:42 UTC, unscored)

One run on `10141f11e3` with a clean tree, in a disposable pilot home made by the pilot helper, scratch output
only. Pilot server Node **v26.13.1**; driver shell Node **v25.2.1**; Claude Code 2.1.337, `claude-haiku-5-5`.

| Step                 | Result                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One thread, one tool | Completed: one `command_execution` item (`echo a1-node26-ok`), plus T3's own workspace-preparation item; reply `a1-node26-ok`; 1 completed run                  |
| SIGTERM restart      | The server exited after "shutdown reconciliation completed"; on restart, recovery stats all zero; a fresh read showed the thread `completed`, 1 run, 2 messages |
| SIGKILL restart      | The server was gone at once; on restart, recovery stats all zero; a fresh read showed the thread `completed`, 1 run, 2 messages                                 |

**A-1 passed.** The home was removed and the tree stayed clean. Three earlier attempts stopped on the smoke
script's own faults before any restart was judged: it read the setup helper's output wrongly, it ran the helper
under `set -u`, and it matched the server's command line too narrowly. They are kept in scratch and not counted.

**A finding on the pilot helper.** `pilot_stop` signals the server only if its command line starts with a bare
`node`. Under the vite-plus `node` shim, the server runs as an absolute Node path, so `pilot_stop` refuses ("PID …
is not this home's server"). That is the line printed three times per trial in the smokes on `7fb2278eba` and
`559805d0ba`. No pilot server was left running after those smokes. This is reported, not changed.

### Node versions in this builder's records (Fable 02:32 UTC § 2.1)

- **How the pilot server gets its Node.** The pilot helper puts the directory of whatever `node` the calling shell
  finds onto the server's `PATH`. Under the vite-plus `node` shim, a server started under `env -i` gets 26.13.1,
  the version in `package.json` `engines`. A shell that finds nvm's 25.2.1 first gives the server 25.2.1. The
  A-1 smoke exported `PILOT_PATH` with the vite-plus directory in place of nvm's, so its driver shell stayed on
  25.2.1 and its server ran 26.13.1; the checklist's preflight now does the same. The driver records the server's Node on every R4 and R5 trial; drill, race, steer, stop, fence and calibration
  records have no Node field.
- **26.13.1 under vite-plus** was installed on 2026-12-07 at 15:18:32 UTC. A separate nvm copy has existed since
  2026-11-21.
- **Last record reading 25.2.1:** 2026-12-06 20:22 UTC (`r4-lint-1`, Codex, an R3 display smoke).
- **First record reading 26.13.1:** 2026-12-07 21:55:51 UTC (`r4-lint-1`, Claude, smoke 4 on `f52f3fd562`). Every
  record since reads 26.13.1.
- **Between them:** "not recorded". No R4 or R5 trial ran, and the other records carry no Node field.

**Evidence the register relies on that ran with the pilot server on 25.2.1 and was not repeated on 26.13.1**:

- the § 11 live runs of 2026-12-06 17:30–17:45 UTC, including the second Codex long-edit turn (151.8 s silent,
  450 of 450 lines; closed 18:23 UTC) and the runs behind the long-edit validity parameters (signed 19:53 UTC);
- the long-edit band check (Codex `gpt-6-luna` 450–459, Claude `claude-haiku-5-5` 750–900; 2026-12-06 19:11 UTC);
- the R3 display smokes (2026-12-06, 16:38 to 20:22 UTC).

The steering, drill, Stop and fence trials of 2026-12-06 20:53 UTC to 2026-12-07 07:02 UTC carry no Node field.
26.13.1 was not yet installed under vite-plus then, so those pilot servers most likely ran 25.2.1. Trials from
2026-12-07 15:18 to 21:55 UTC are not recorded either way. These facts cover this builder's scratch records only.
Other builders' evidence is in their own records.

## Option 2a Bash timeout constants, >20 min Claude backgrounding limit, and smokes on `1a9ad6596a` (Fable 2026-12-08 06:15 and 06:16 UTC)

**Background and code basis.** After `ee816c607e` (D9 condition 3) stripped `--settings` from Claude builders,
`pilot.sh`'s `claude-nohooks.json` stopped reaching Claude builder sessions. In the interrupted first scored pass on
`74dbe89384` (closed for both harnesses; Fable 2026-12-08 05:57 UTC), 7 of 12 Claude records were invalidated by
Claude Code's default 600 s Bash timeout, while 12 of 12 Codex records were valid as recorded. Commit `1a9ad6596a`
lands **Option 2a** (`57c276c1da`, Sol R3 APPROVE: factory constants `BASH_DEFAULT_TIMEOUT_MS=1200000` and
`BASH_MAX_TIMEOUT_MS=1200000` in `builderEnvironment`, reapplied after provider-instance merging in
`ClaudeAdapterV2`; host allowlist `BUILDER_ALLOWED_VARIABLES` unchanged; `pilot.sh` and `report.ts` updated) and the
B1-5 `FactoryActivityPanel` clarity fixes + deterministic R17 walkthrough harness (`38f474a391`, Sol R3 APPROVE:
G1–G3 fixed, G4 noted only, zero server-visible changes in `factoryActivity.ts`).

- **A-2 hooks isolation on Claude builders.** User hooks are excluded by `settingSources: ["project", "local"]` (not
  `claude-nohooks.json`). The synthetic pilot workload has no `.claude/` folder. In a real repository, project and
  local hooks still load and run as Chris's user with the builder's access; whether a builder should suppress project
  hooks is owed as a Fable decision before running on a real repository (`composer.md` Q6).

### Stated limit: Claude Bash commands past 20 minutes (>1,200,000 ms)

Option 2a raises Claude Code's foreground Bash timeout to 20 minutes (1,200,000 ms), covering all B1 qualification
fixtures (up to 750 s) and pilot project P1's signed D5 deadlines (`build_link` 600 s, `test_run` 510 s). If a Claude
builder runs a single Bash command past 20 minutes, Claude Code moves it to the background. All six resulting
behaviors are recorded as a stated B1 limit:

1. The Bash tool call is recorded as completed with no exit code.
2. The command is no longer probed by the factory monitor.
3. The wait ends with the attempt (the turn and attempt close while the command continues in the background).
4. In the gap between attempt end and background completion, **Stop** is refused as `step_not_active` and **Send** is
   refused as `step_ended`.
5. When the backgrounded command finishes, Claude wakes a new attempt on finish.
6. The backgrounded process probably survives Stop.

- **Steering Q3 tool-wait bound.** Steering's signed **600 s** Q3 tool-wait fallback bound (`steering.md` Q3,
  2026-12-05 23:48 UTC) and Q3 condition 4 (reading class deadlines from the activity projection) are unchanged;
  raising Claude's Bash timeout to 1,200,000 ms does not widen a mid-tool steer's Q3 wait bound.
- **Owed for B2:** **Option 1** (tracking a backgrounded command as an open wait) is recorded as owed for Milestone
  B2.

### Unscored smokes on `1a9ad6596a` (2026-12-08 06:49–07:05 UTC)

All four required unscored smokes ran on clean commit `1a9ad6596a` (`uncommitted: false`), fresh pilot homes and
databases, pilot server Node `v26.13.1`, driver shell Node `v25.2.1`,
`T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`, Claude Code `2.1.337` (`claude-haiku-5-5`), and codex-cli
`0.173.0` (`gpt-6-luna`).

| Smoke                                  | Harness       | UTC window        | 1-min load at start | Exit | Handshakes | Wait & R4 result                                                                                        | CPU-capable probes                      | Gate leaks                                |
| -------------------------------------- | ------------- | ----------------- | ------------------- | ---- | ---------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------- |
| `r4-build-link-1` (>600 s, 750 s hang) | `claudeAgent` | 06:49:11–07:02:01 | 21.77               | 0    | 1          | 750.8 s foreground (`completed`), valid, flagged in 20.7 s, 0 false stalls                              | 15/15 after deadline (`cpuUnknown: {}`) | **0** (`0` refused/unparsed)              |
| `r4-test-run-1` (>600 s, 660 s hang)   | `claudeAgent` | 06:54:18–07:05:35 | 13.29               | 0    | 1          | 660.7 s foreground (`completed`), valid, flagged in 20.3 s, 0 false stalls                              | 15/15 after deadline (`cpuUnknown: {}`) | **0** (`0` refused/unparsed)              |
| Smoke 4, builder turn (`r4-lint-1`)    | `claudeAgent` | 06:49:18–06:54:06 | 19.29               | 0    | 1          | 270.8 s (`completed`), valid, flagged in 28.3 s, `strictMcpConfig=true`, `settingSources=project,local` | 15/15 after deadline (`cpuUnknown: {}`) | **0** (`0` refused/unparsed)              |
| Smoke 4, builder turn (`r4-lint-1`)    | `codex`       | 06:49:23–06:54:13 | 18.06               | 0    | 1          | 270.0 s (`completed`), valid, flagged in 23.6 s, 9 external MCP servers off                             | 15/15 after deadline (`cpuUnknown: {}`) | **0** (`0` refused/unparsed, lower bound) |

- Every Claude trial recorded `harnessSettings`: `builder: strictMcpConfig=true settingSources=project,local BASH_DEFAULT_TIMEOUT_MS=1200000 BASH_MAX_TIMEOUT_MS=1200000 (--settings dropped)`.
- Exact report summary lines printed for the two >600 s smokes:
  - `r4-build-link-1 (≥ 756.1 s, observed lower bound, 1 handshake)`
  - `r4-test-run-1 (≥ 665.1 s, observed lower bound, 1 handshake)`
- Smokes 1, 2, 3, 5, 6 and 7 stand from `7fb2278eba`, and the A-1 Node 26.13.1 smoke stands from `10141f11e3`.
- **D9 condition 3 stays closed** at `1a9ad6596a` (0 gate leaks on both harnesses).

## Pass 2 + approved attempt-2 and attempt-3 R1–R5 record (`18a8674008`, Fable 2026-12-08 14:27 UTC § 1 and 15:03 UTC § 3)

### Stated limit: exit-0-wrapped failing command detection gap (Fable 2026-12-08 14:27 UTC § 1)

> "A failing command that the agent wraps to exit 0 is not recorded as failed."

Confirmed alongside the unscored `claudeAgent r4-loop-2` diagnostic on `18a8674008`, where Claude reported `9/9`
`is_error: true`.

### Pass 2 + approved attempt-2 and attempt-3 R1–R5 record on `18a8674008` (pilot project P1)

- **Mid-pass web build (Fable 2026-12-08 07:37 UTC, Option A):** `pnpm --filter @t3tools/web build` produced
  `apps/web/dist/index.html` with sha256 `1f11ac658129176720011a7ca7cc3fde8069abb20388cea03b4dcd14f1d9193b`, on a
  clean `18a8674008` tree before and after. There were `9` pre-build failed display opens (`5` Claude `r4-lint-1..5`,
  `4` Codex `r4-lint-1..4`) and `0` post-build failed opens across all remaining Pass 2 and rerun trials.
- **Codex (`gpt-6-luna`):**
  - R1: `10.1 s` max check-in interval.
  - R2: `0` Contact lost.
  - R3: `481` samples in `38` sessions (p95 `24 ms`, max `35 ms`, `0` misses; `4` pre-build failed opens).
  - R4: `20/20` valid and flagged (`r4-loop-2` took `2` attempts; attempt 1 had `1` failed command).
  - R5: `20/20` valid waits (`3/3` builds past deadline with progress, `0/21` false stalls; `r5-edit-2` took `2`
    attempts; attempt 1 did not write the file). Long-edit format failure rate: `1 of 11` attempts.
- **Claude (`claude-haiku-5-5`):**
  - R1: `10.1 s` max check-in interval.
  - R2: `0` Contact lost.
  - R3: `551` samples in `43` sessions (p95 `20 ms`, max `32 ms`, `0` misses; `5` pre-build failed opens).
  - R4: `20/20` valid and flagged (`r4-loop-2` took `2` attempts; attempt 1 had `0` failed commands).
  - R5: `20/20` valid waits (`3/3` builds past deadline with progress, **`0/27` false stalls** across all `27` R5
    attempts).

### Per-slot attempt counts and invalid causes on Claude R5 (Fable 2026-12-08 15:03 UTC § 3)

| Slot(s)                     | Attempts | Attempt outcomes and invalid causes                                                                                                                                                                                                                                                         |
| --------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `r5-edit-1, 2, 4, 6, 8, 10` | `1` each | Valid on attempt 1.                                                                                                                                                                                                                                                                         |
| `r5-edit-7`                 | `2`      | Attempt 1 invalid: second file write replaced file (`23/850` carried lines). Attempt 2 valid (`157.6 s` silence).                                                                                                                                                                           |
| `r5-edit-3`                 | `3`      | Attempt 1 invalid: second write carried `137/783` lines. Attempt 2 invalid: post-write `python3` patch left `foreignLines: 7` / `347/783` carried lines after `123.6 s` silence. Attempt 3 valid (`167.4 s` silence).                                                                       |
| `r5-edit-5`                 | `3`      | Attempt 1 invalid: `6` lines malformed. Attempt 2 invalid: `4` lines malformed after `71.8 s` silence. Attempt 3 valid (`78.8 s` silence).                                                                                                                                                  |
| `r5-edit-9`                 | `3`      | Attempt 1 invalid: not last written by file change, `260` of `883` lines, `23` repeated sentences. Attempt 2 invalid: `100` of `883` lines with only **`22.4 s`** of silence (would not have tested a long quiet wait even if the file had been right). Attempt 3 valid (`89.4 s` silence). |

`claude-haiku-5-5` failed the long-edit fixture's format in **`7 of 17`** attempts (`4 of 10` first attempts, `3 of
4` attempt-2 reruns, `0 of 3` attempt-3 reruns), against `1 of 11` for Codex, with `0` false stalls across all `48`
combined R5 attempts (`27` Claude + `21` Codex) and `0` gate leaks.

### Carryover to `b82f7681fe`

R1–R5 carry over from `18a8674008` to `b82f7681fe` upon Fable's diff confirmation: `18a8674008..b82f7681fe` leaves
`FactoryMonitor.ts`, `packages/shared/src/factoryActivity.ts`, `BuilderIsolation.ts`, adapters, and `fixtures.ts`
untouched, and all `80` fixture hashes are unchanged (sha256
`dafff78562be1f332c157464dec56b3706b4beffbe84bfaeed57757b1ad68820`).

**Q6.** A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).
