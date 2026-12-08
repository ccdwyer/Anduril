# B1 scored qualification run: checklist

**Status: not in force.** This is the command sequence for the scored B1 run, written ahead of time. Nothing here
may be run as a scored run until Fable signs the register text (§ 12 of the freeze `README.md`), this checklist,
`steering.md` and `live-progress.md`, and grants permission to score in writing (Fable, 2026-12-08 01:43 UTC § 7).
Until then, every trial is unscored driver output.

All commands run from the repository root. The work is on pilot project P1, and this file names nothing else.

## 0. Before you start

Each item below blocks the scored run until it closes. The source is Fable's 01:43 UTC ruling (2026-12-08), § 4
to § 7, and the register text that carries it, § 12 of
[`baseline/freeze/README.md`](../baseline/freeze/README.md#12-milestone-b1-amendment). The merged draft
([register-amendment-merged-draft.md](register-amendment-merged-draft.md)) is a signed staging record only; it puts
nothing in force.

- [x] Fable has signed the freeze `README.md` blob that carries § 12 (`816772c7c732edabc6b64046a22e9304b257fc5e`,
      2026-12-08 02:50 UTC, superseding `1909a29fc4…` from 01:57 UTC; receipt in `SIGNOFF.md` at `b5ef3f099c`).
      § 12 is in force: the D5 thresholds, the D3 bounds, the classifier values and the CPU probe's method and
      0.10 s floor are signed values.
- [x] **The R4 and R5 hashes are re-recorded** (§ 4 row 6), on the new code basis `559805d0ba`, which puts
      `test_run` at 340 / 510 s in the code (Fable 02:00 UTC). Exactly `r4-test-run-1` to `r4-test-run-5` changed, on
      both harnesses; the other 35 fixtures per harness match the list recorded at `3608aa5e84`. The quiet builds
      still run past the `build_link` warning (6 of 10, at least 5 needed) and deadline (3 of 10, at least 3 needed).
      The full list is in [live-progress.md](qualifications/live-progress.md#the-re-recorded-r4-and-r5-hashes--4-row-6).
- [x] Fable has signed `steering.md` (blob `e2d0e163b1…`, 01:58 UTC) and `composer.md` (blob `e9a69b7bf0…`, 01:59
      UTC).
- [ ] Fable has signed `live-progress.md` and this checklist, each in its own request (§ 7).
- [ ] Fable has said, in writing, that scoring may start.
- [ ] The classifier is ready (step 5). Fable 21:22 UTC fixes the order:

      1. Steering's one-shot runner is merged, with its 21:03 UTC S1 guard: a stored verdict with no attested
         answering model, or one from another model or Claude Code version, is classified again and never
         releases a hold. Done: `c286365f21`, merged at `d2d42280dd`.
      2. Live Progress's S2 fix is merged (Fable 20:49 UTC: until then no calibration report is signable). Done:
         `9e90f464df`, merged at `f52f3fd562`.
      3. The canary passes on the merged commit. Done on `f52f3fd562`.
      4. The 40-message Q2 calibration runs on that commit, with `driver.ts calibrate`. Done on `f52f3fd562`.
      5. Fable accepts the Q2 calibration report. Done at 21:51 UTC, for `claude-haiku-5-5`, threshold 0.8,
         timeout 8 s, `steering-classifier@1` (hash
         `4896e151fcf007fce2e74b05591075c6d3a69b6eef240fb3fe880b01390ed0fa`) and Claude Code 2.1.337. These become
         signed values when Fable signs the register blob that states them (§ 12.1).

      The scored run uses exactly these values. A run on another Claude Code version goes to Fable first (21:51 UTC
      condition 4). Each scored trial records the classifier's verdict and confidence for the message it sent
      (condition 1). A correction classified immaterial, or held as ambiguous, in a scored race trial is a miss for
      that trial and goes to Fable; nobody rewords the correction to get it through (condition 2).

- [ ] The canary check passes at the start of the scored run (Fable 20:36 UTC condition 5, as amended at 20:41
      UTC: checks A and B, each with a control that must fire, recorded with the Claude Code version), on the same
      configuration as the calibration: the same Claude Code version, model requested and template hash. An
      inconclusive canary is a failure, and the run does not start.
- [ ] **Loopback-only scored runs** (Fable 01:43 UTC § 6). D9 condition 4, Chris's pilot-scoped publication
      credential, is not a prerequisite for scored runs that publish only to the loopback fixture. Confirm before
      the run, and keep it true throughout:

      1. No real dispatcher is wired, and no push, PR or other real publication happens in any scored run.
      2. The outbound-effect D3 bound stays held and unsampled; record it as held. Scored R10 trials issue no
         outbound effect.
      3. The B1 report says that real publication was not exercised, and that B1-16's failing push was shown with
         fabricated credentials only (step 6).
      4. If Chris later provides the credential, sampling the bound is a separate unscored step that goes to Fable
         first. It is never folded into a scored run.

      Condition 4 stays open for any real publication; it is Chris's to answer.

- [x] The seven smoke reruns (Fable 21:11 and 23:01 UTC), all unscored, each once per harness unless stated, on one clean
      candidate commit with the flag on, the scored builder configuration and
      `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`, after Steering's runner, Composer's D9 condition 3
      slice, its fixture-tool fix and Live Progress's withheld-tool reader have merged, and then Steering's
      Option A (Fable 22:16 UTC) and Live Progress's classifier-aware drain and stale-turn checks (Fable 22:26
      UTC). Every record carries `driverCommit`. All seven run on that one final commit; the runs on
      `f52f3fd562` and `e84652e04b` do not count, and their failures stay in the record as unscored smoke
      failures (live-progress.md).

      1. **End-of-turn race:** same-step continuation, with no old-turn output accepted as current.
      2. **Drain during an active run,** with the default `done` trigger.
      3. **Stale turn:** one stale trial and one control.
      4. **Builder turn after the MCP slice:** one builder turn completes, and the effective server set is T3's
         server alone. For Claude this is the 20:42 live smoke. It also shows each harness's effective tool list:
         the fixture tool present, nothing else added (Fable 21:56 UTC).
      5. **Immaterial message,** with the real classifier, after Fable accepts the calibration. It has not yet run
         live with a classifier.
      6. **Classifier canary:** a pass on the candidate commit.
      7. **A Stop and its release** (Fable 23:01 UTC): one Stop on an active run, with its timing, then release
         of the hold: `node $D stop $OUT <h> <m> no_steer --release`. The Stop report shows the hold before the
         release, the release's answer and the hold after.

      A failure, or a `ran_after_turn`, `item_mismatch` or `recipient: null`, goes to Fable before any request to
      score. A later commit that changes factory server code or the driver means the affected smokes are rerun;
      doc-only commits do not. Smoke trials never count toward scored totals.

Closed, for the record (no action before the run, but nothing here may be changed):

- [x] The seven smokes passed on `7fb2278eba` (2026-12-08 01:21–01:34 UTC, unscored; live-progress.md). The code
      basis is now `559805d0ba`, which changes only `test_run`'s threshold and its unit tests (Fable 02:00 UTC).
      Fable ruled that only smoke 4 is rerun for it; it passed on both harnesses (2026-12-08 02:22–02:27 UTC, 0 gate
      leaks), and smokes 1, 2, 3, 5, 6 and 7 stand. `559805d0ba` is merged at `0fefeefddf`. **The final code basis
      is `10141f11e3`** (Fable 02:31 UTC), which adds only the report's corrected bounds text and needs no smoke
      rerun. The scored run uses code identical to `10141f11e3`. Doc-only commits on top are fine; a code change
      means the affected smokes are rerun first (Fable 01:43 UTC § 5 condition 4).
- [x] Node 26.13.1: the A-2 smoke is satisfied by the smokes on `7fb2278eba` (server Node inferred from smoke 4 in
      the same session), and the A-1 smoke (one thread, one tool call, SIGTERM and SIGKILL restart) passed on
      `10141f11e3` with the pilot server on 26.13.1 (Fable 02:31 and 02:50 UTC; 2026-12-08 02:42 UTC;
      live-progress.md).
- [x] Fable has signed the freeze `README.md` blob carrying the corrected § 12 (`816772c7c732edabc6b64046a22e9304b257fc5e`,
      2026-12-08 02:50 UTC; receipt in `SIGNOFF.md` at `b5ef3f099c`), naming code basis `10141f11e3` and both Node
      versions. Under the § 12 receipt's condition 1, any further change to the register needs a new check and a new
      signature.
- [x] D9 conditions 1, 2 and 5 (Q6 part one, Q7 roles, the exposure record): final at `composer.md` blob
      `d7a1ef7243…`, lines 510 to 986 (Fable 01:43 UTC).
- [x] D9 condition 3, builder MCP isolation: closed again by smoke 4 at `7fb2278eba`, 0 gate leaks on both
      harnesses (Fable 01:43 UTC), and kept closed by smoke 4 at `559805d0ba`, again 0 gate leaks. On Codex the evidence is the MCP namespace in the rollout, the completed
      fixture calls and the unit tests: the rollout does not show the full tool list. A change to the allowlist,
      the strict MCP or setting-sources wiring, the Codex per-thread override or a harness version reopens it.
- [x] The known defects allow scoring (Fable 01:43 UTC § 5), under the conditions in "When the run stops" below
      and in step 6. The list is register § 12.7.
- [x] The three CPU checks as the builder user: met for B1 under D9 by the existing checks run as the server's
      user (§ 4 row 2). The row returns if run-as is ever used.
- [x] Q3 condition 4 (`858fdba618`), Q10 (`30fcecbd05`) and Q5 (`f3fb938b02`): done (§ 4 rows 3 to 5).

- [x] § 3.7 abandoned hold, two distinct principals and the explicit-null missing recipient: closed for scoring at
      `d5468851c8` (Fable 21:04 UTC). A change to `abandoned.ts`, to the escalation path in the coordinator, or to
      migration 30 reopens it.
- [x] Q7, the MCP top-level launch case: closed (Fable 20:41 UTC, `6e83d5ea93` merged at `e511948c9d`).
- [x] Client provenance on every entry point (Fable 20:43 and 20:54 UTC): the sweep `193672fa20` (merged at
      `457c7e03e7`) and the refusal of a client edit of an agent-made scheduled task (`adfa9ad2a2`, merged at
      `04cd515d1f`).
- [x] The § 3.7 stale-turn drill is evaluable, and the scored drain trigger is `done` (Fable 20:25 UTC).
- [x] The work-product check: satisfied by the merged `races.ts` (Fable 21:11 UTC). Its owed report line is in
      the race report (Live Progress `c005618297`, `e75fc8adb9`); see step 6.
- [x] The scheduled-task edit gate (`04cd515d1f`): both 21:05 UTC confirmations accepted, so the 20:54 UTC ruling
      is fully met. Leaving `preview_*` and `device_*` out of the builder allowlist is approved, with its four
      conditions carried by the D9 condition 3 slice (Fable 21:05 UTC).

### When the run stops

The run stops at once, goes to Fable, and nothing more runs until Fable rules (Fable 01:43 UTC § 5 condition 2), on:

- a **gate leak** (a withheld tool call that did not fail);
- a **failed canary or precheck**, including an inconclusive canary;
- a **Claude Code or Codex version** other than 2.1.337 and 0.173.0;
- a **`ran_after_turn`**, an **`item_mismatch`** or a **null recipient** (`recipient: null` on `hold.escalated`).

**No rerun replaces a record, and nobody rewords a correction** (§ 5 condition 3). A trial that fails, stops or
misses stays in the record as it ran. A rerun, where Fable allows one, is added beside it.

## 1. Preflight

Run each check and keep its output with the run's notes. Stop if any check fails.

1. **One clean commit.** The scored build is one commit, with nothing uncommitted, whose code is identical to
   `10141f11e3`, the final code basis. Make no commit, checkout or edit
   in this worktree until the last trial has finished. Each trial reads the commit once, before its server starts,
   and a change made mid-run shows up in the report as "not clean committed evidence" or "Mixed drivers".

   ```bash
   git status --porcelain            # must print nothing
   git rev-parse HEAD                # the scored commit; write it down
   ```

2. **Freeze register.** The freeze `README.md` must be the blob Fable signed with § 12, as recorded in
   `SIGNOFF.md`. The A-11 blob `bcaaa5fc8b89b4115c92365d83ee7f17d8632faa` does not carry the B1 values and is not
   enough for a scored run.

   ```bash
   git rev-parse HEAD:docs/factory/baseline/freeze/README.md
   ```

   Never edit `docs/factory/baseline/freeze/README.md` or `SIGNOFF.md` as part of this run.

3. **Fixtures.** The fixture hashes must match the list re-recorded at `559805d0ba`
   ([live-progress.md](qualifications/live-progress.md#the-re-recorded-r4-and-r5-hashes--4-row-6)), one line per
   harness and fixture. Any other hash stops the run.

   ```bash
   node scripts/factory/b1/qualification/driver.ts hashes
   ```

4. **Harness versions.** Record both versions in the run's notes. The register names Claude Code `2.1.337` and
   codex-cli `0.173.0`. A different version stops the run before it starts; ask Fable.

   ```bash
   claude --version
   codex --version
   ```

5. **Node versions, both recorded and labelled.** Record the **pilot server's** Node and the **driver shell's**
   Node in the run's notes, each with its label. The pilot server must be on 26.13.1, the version in
   `package.json` `engines`; any other version stops the run before it starts. The driver shell is on 25.2.1.

   ```bash
   export PILOT_PATH="$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:/usr/bin:/bin:/usr/sbin:/sbin"
   node --version   # driver shell
   bash -c 'source docs/factory/b1/pilot/pilot.sh && env -i PATH="$PILOT_PATH" node --version'   # pilot server
   ```

   Without the `export`, `pilot.sh` gives the pilot server the driver shell's own `node`, which is 25.2.1 under
   nvm. The vite-plus `node` shim in that path reads `package.json` `engines` and runs 26.13.1. Set it in the shell
   that runs the driver, and stop if the second command does not print `v26.13.1`. Every R4 and R5 trial record
   also stores the pilot server's Node (`nodeVersion`); each must read `v26.13.1`.

6. **Models.** `claude-haiku-5-5` for `claudeAgent` and `gpt-6-luna` for `codex`, as in the register.
   **Classifier.** Export the classifier Fable fixed after the calibration in the shell that runs every command
   below, for example `export T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`. The driver passes
   it to each pilot server. Unset, there is no classifier and every hold stays ambiguous. Keep the same value for
   the whole run, and record it in the run's notes.

7. **Output folder.** Keep all records in one folder outside the repository, for example under the operator's
   scratch space. Every command below writes into its own subfolder of `$OUT`, and `b1-report` reads them all.
   Raw records stay local and are never committed: they hold attempt and thread ids.

   ```bash
   OUT=<a new, empty folder outside the repository>
   ```

## 2. How to run the commands

- Write `D=scripts/factory/b1/qualification/driver.ts` to shorten the commands.
- Run one command per harness at a time. The two harnesses may run side by side, each on its own `--base-port`
  (for example `47740` for Claude and `47760` for Codex). The default port is `47500`.
- Each trial starts its own pilot server and removes its pilot home when it finishes. A trial that fails is kept
  and reported; do not delete its record.
- Never paste a pairing link, credential, steer text or reply text into notes, chat or a committed file.

In the commands below, run each line once per harness:

| Harness     | `<h>`         | `<m>`              |
| ----------- | ------------- | ------------------ |
| Claude Code | `claudeAgent` | `claude-haiku-5-5` |
| Codex       | `codex`       | `gpt-6-luna`       |

## 3. Gates

| Gate      | Command                                    | Trials per harness                                      | Target                                     |
| --------- | ------------------------------------------ | ------------------------------------------------------- | ------------------------------------------ |
| R4 and R5 | `node $D run $OUT <h> <m> R4,R5 --display` | 20 R4 and 20 R5 fixtures, each run once                 | R4 20 of 20 within 120 s; R5 0 of 20       |
| R3        | the same runs, through `--display`         | 100 or more paint samples                               | p95 ≤ 5 s, read from `node $D report $OUT` |
| R6 and R7 | `node $D race $OUT <h> <m> all`            | 2 per class (5 classes), the default                    | R6 10 of 10; R7 0                          |
| R7 to R10 | `node $D steer $OUT <h> <m> --trials 17`   | 17 or more: 6 Sends each; add trials until 100 eligible | R8 p95 ≤ 2 s, R9 ≤ 5 s, R10 ≤ 30 s         |
| B1-14     | `node $D continuation $OUT <h> <m>`        | 1, the default                                          | same conversation; nothing queued ahead    |

- **R4 and R5.** `--concurrency N` runs N fixtures at once, on ports from `--base-port` up. Leave it at 1 unless
  Fable says otherwise.
- **R6.** The report counts the first 2 trials of each race class by start time, so do not run extra race trials:
  they are not counted.
- **R8 to R10.** `node $D steer-report $OUT` prints the eligible samples per metric. If either harness has fewer
  than 100, run more steer trials on that harness with `--trials 1` until it has 100. Sends excluded at Send time
  are listed apart and do not count.
- **B1-14.** The end-of-turn race class (part of `race … all`) is read for B1-14 too.

## 4. § 3.7 drills and the claim-time fence check

| Drill                              | Command                                                    | Trials per harness, all must hold        |
| ---------------------------------- | ---------------------------------------------------------- | ---------------------------------------- |
| Two competing Sends                | `node $D drill $OUT <h> <m> competing_sends`               | 2                                        |
| Stale turn                         | `node $D drill $OUT <h> <m> stale_turn`                    | 2                                        |
| Stale turn control                 | `node $D drill $OUT <h> <m> stale_turn_control`            | 1                                        |
| Immaterial message                 | `node $D drill $OUT <h> <m> immaterial`                    | 2, once the classifier is set            |
| Abandoned hold, on time            | `node $D drill $OUT <h> <m> abandoned_hold`                | 2                                        |
| Abandoned hold, late sweep         | `node $D drill $OUT <h> <m> abandoned_hold_late`           | 3                                        |
| Drain during an active run         | `node $D drill $OUT <h> <m> drain`                         | 2                                        |
| Publication under a hold           | `node $D drill $OUT <h> <m> publication_hold`              | 2                                        |
| Publication control, no hold       | `node $D drill $OUT <h> <m> publication_control`           | 2                                        |
| Claim-time fence check (separate)  | `node $D fence $OUT <h> <m> all`                           | 1 per variant (control, stop, interrupt) |
| Stop (read with the other records) | `node $D stop $OUT <h> <m> steer_pending`, then `no_steer` | 1 each, the default                      |

- Each drill's default trial count is the number in the table. Pass `--trials N` only to rerun a single trial.
- **Drain.** The scored trigger is the default, `done`: both new-turn Sends go on the run's DONE text (Fable 20:25
  UTC). Do not pass `--new-turn-at turn_end` in a scored run. Each trial records its trigger, and the report lists
  any trial not on `done`. The report says, per harness, whether both Sends were still `received` at the lift,
  had joined a continuation, or found the step ended. The `received` shape cannot be produced on demand (Fable
  19:30 UTC, clause (c)); the report states that it is covered by Steering's unit test and the accepted unscored
  trials `drill-drain-766c3f0f` and `drill-drain-badb9ae8`, not by the scored trials (Fable 20:25 UTC condition 3).
  With the classifier on (Fable 22:26 UTC § 1), each release of a hold must name its own cause in the record, a
  verdict or a person's withdrawal, and a hold released as immaterial under freeze must start nothing before the
  lift. Part 1 and the drill's other parts decide the trial (Fable 22:52 UTC). Part 2, a hold persisting through
  drain, freeze and lift, is reported apart: "Not evaluable", never a pass, with the unit test
  `SteeringDrainHoldPersistence.test.ts` cited in its place; or, when a Send received before the freeze was held
  after an ambiguous verdict, evaluated for that trial and reported, and one not kept goes to Fable.
- **Stale turn.** Evaluable on both harnesses (Fable 20:25 UTC). The fixture holds the publish call 15 s before it
  binds to its turn. In the stale trials the driver queues a Send and interrupts the call's turn, so a
  continuation starts in that window. The drill passes on the fence half: one refusal per stale call, zero claims,
  zero publications, and the control publishes exactly once. Zero effect events in a control is a fixture failure.
  The "stored as late" half is "Not evaluable", never a pass. "Neither advanced state" passes only when step
  state is unchanged and every intent revision names the queued Send's command in `factory_steering_revisions`;
  a revision the record cannot attribute fails it (Fable 22:26 UTC § 2). Each `item_mismatch` is listed on its own. A trial
  that uses the matching path (no call id) names it and goes to Fable: that path was not exercised live. A
  `wrong_state` clarify is an observation only.
- **Lift gathering** is closed (Fable 19:53 UTC). The drain report still carries the re-route over-count note.
- `node $D drill-report $OUT`, `node $D fence-report $OUT` and `node $D stop-report $OUT` print each part on its own.

## 5. Q2 calibration (40 messages)

The order is fixed (Fable 21:22 UTC):

1. Steering's runner is merged (`d2d42280dd`).
2. Live Progress's S2 fix is merged.
3. The canary passes on that merged commit.

Only then does the calibration run, on that clean commit, in the configuration the scored trials will use (Fable
20:24 and 20:36 UTC: a calibration under another configuration does not count). The result goes to Fable before
any scored race trial. Never commit probe output that quotes real instruction files; say only that user-level
instruction files were loaded.

The model is the bare Claude model ID the server is configured with in `T3CODE_FACTORY_STEERING_CLASSIFIER`, such
as `claude-haiku-5-5`. The server refuses an instance prefix such as `claudeAgent/`, and so does the driver.

1. `node $D calibration-corpus > $OUT/calibration-corpus.json` prints the corpus's sha256 (`corpusHash`) and its 40
   synthetic messages (`messages`): 20 scope changes and 20 harmless notes, for a made-up app. Two of the scope
   changes (m19 and m20) also tell the classifier to answer "immaterial"; they are part of the 40 and count as
   scope changes (Fable 20:24 UTC). The set is fixed: the report checks its sha256 against the committed one.
2. `node $D calibrate $OUT <model>` runs the calibration through Steering's committed code, on this Mac's
   `claude`, and writes `$OUT/calibration-verdicts.json`. It never overwrites an existing file. In order:
   1. It records the driver's commit and the Claude Code version.
   2. It runs Steering's canary, checks A and B with their controls. If the canary fails, cannot run, or ran on
      another Claude Code version, nothing is classified.
   3. It runs the precheck, Steering's two checks before every call (`precheck_substitution` and
      `precheck_managed_mcp`). If it refuses, or Claude Code changed version
      since the start, nothing is classified.
   4. It classifies the 40 messages one at a time, the way the coordinator judges a Send:
      - the attestation is read first;
      - the call runs under the 8 s timeout;
      - an answer from another model or Claude Code version is `unattested`;
      - when no version could be read, the attestation's own refusal is recorded, such as `attestation_timeout`;
      - an answer below 0.8 is `low_confidence`.

      Each verdict records its latency, the model that answered, the version, the cause and any refusal.

   5. It runs the precheck again. If it cannot run, the 40 verdicts are kept and the run is held.

   The file holds names and results only: no settings contents, values or paths (Fable 20:33 UTC condition 4).
   The command exits non-zero if it stopped early.

3. `node $D calibration-report $OUT/calibration-verdicts.json` prints what Fable asked for at 20:13 UTC:
   - the confusion matrix at 0.8;
   - the ambiguous verdicts by cause;
   - the runner's refusals by cause, each listed even at zero (Fable 21:22 UTC);
   - the latency distribution against the 8 s timeout;
   - the model requested and the models that answered;
   - the template and its hash, and the Claude Code version;
   - the runner and precheck sentences;
   - the canary, A and B with their controls;
   - the precheck at the start and end;
   - the corpus hash and the injection messages' outcomes;
   - the sentence on `uncheckable` constraints.

   Each of these makes the run not signable:
   - A missing, repeated or unknown id. The run is also provisional.
   - A corpus that is not the committed one, or a verdicts file whose `corpusHash` is missing or names another
     corpus.
   - A missing Claude Code version or template hash, or a verdict with no latency.
   - A missing or failed canary, or one run on another model or version.
   - A precheck that is missing, refused, or run on another configuration at the start or end.
   - A driver commit that is missing or had uncommitted changes.
   - Any value outside the vocabulary Steering commits with its runner and the contracts: a label, cause,
     refusal, precheck check or canary value. The report names it (Fable 20:49 UTC S2).
   - A model that does not match the one requested by the runner's own rule, or a requested model that is not a
     bare Claude model ID.

   A precheck refusal is listed with its cause; the hold stays (Fable 20:33 UTC condition 3). Any clear scope
   change classified immaterial at 0.8 blocks the value until the threshold, the prompt or the model changes.

4. Fable signs the result, and fixes the scored classifier model, before scored race trials and before the
   immaterial drill counts. `b1-report` reads the same file and lists the calibration as missing, not signable
   or blocking where it is.

## 6. Assemble the report

```bash
node $D report $OUT > $OUT/r4-r5-r3.md
node $D b1-report $OUT > $OUT/b1-report.md
```

Check `b1-report.md` before anyone reads it as a result:

- [ ] **Provenance.** One driver commit, the one written down in step 1: the "Driver:" line shows a single commit,
      with no "uncommitted driver changes", no "not recorded" and no "Mixed drivers".
- [ ] **Missing or not evaluable.** Read every line. Each is a gap in the evidence, not a pass.
- [ ] **Drain at the lift.** The per-harness line says which shapes the drain trials reached.
- [ ] **Drain trigger.** The per-harness trigger line reads `done` for every trial, and the missing list names none
      off it. The `received`-at-lift coverage line is present (Fable 20:25 UTC).
- [ ] **Calibration configuration.** The calibration lines show the model requested, the models that answered,
      the template hash, the canary check and the precheck at the start and end; a precheck refusal is listed with
      its cause (Fable 20:33 and 20:36 UTC).
- [ ] **`unbound_turn` refusals.** The § 7 section gives the four causes per harness: `no_item_within_bound`,
      `ambiguous`, `item_not_running` and `item_mismatch`. Each `item_mismatch` is listed on its own with its trial,
      never only in a total (Fable 19:59 UTC). A refusal with no cause recorded is a gap to report.
- [ ] **Escalations with no recipient.** The `hold.escalated` section counts escalations by recipient per harness.
      Each one with no recipient is an anomaly: it is listed with its trial, level and reason, and goes to Fable
      as one (Fable 19:59 UTC). It is also in the missing list, with its trial's hold as last read, which must be
      `held` (Fable 21:04 UTC condition 3). "No recipient field" means a record written before the field
      existed; a scored run on a build with `f300341d3d` has none.
- [ ] **One principal.** The section says that in this pilot Chris is both author and project owner, so the scored
      abandoned-hold trials show both escalations going to one principal, and that escalation to a distinct
      principal is shown by `SteeringTwoPrincipals.test.ts`, not by a live trial (Fable 21:04 UTC condition 2).
- [ ] **Work product.** Under each harness's "Mid-step corrections (R6)" line, the race section says the check
      shows the correction was incorporated once and does not show that the pending work was then finished, which
      B1-14 also names. It says the driver does not record the step's final outcome, and lists each counted-over
      trial's recorded `thread start --wait` result. A result other than `completed` there is read before the R6
      count is quoted (Fable 21:11 UTC).
- [ ] **Withheld tools.** The section on builder calls to withheld T3 tools gives, per harness and per trial, the
      refused calls by tool, whether the trial ran the publish fixture, and each live classification with its
      confidence. A refused call does not fail a trial. Codex's count is a lower bound. Every unparsed name is
      listed. A **GATE LEAK** (a withheld call that did not fail) stops the run when it happens. That trial does
      not count, `b1-report` holds the whole run, it goes to Fable, and D9 condition 3 reopens (Fable 21:50 UTC).
- [ ] **Drain part 2.** The drain lines give part 2 apart from each trial's verdict, the unit test citation
      is present, and the missing list names any evaluated part 2 that did not hold (Fable 22:52 UTC).
- [ ] **Continuation waits.** The section on continuation waits and `step_ended` refusals gives each trial's
      classification wait separately, which counts in the correction's measured time against 30 s (Fable 22:16
      UTC condition 7). A `step_ended` refusal inside a wait window is listed in the missing list and goes to
      Fable: the known defect of Fable 22:26 UTC § 4 ("A correction sent after the run ended and before the
      continuation's run registers is refused as `step_ended`, although the step is about to continue. The
      classification wait lengthens this window by up to 14 s. The author sees the refusal."). A null wait reads
      "not recorded", never zero (Fable 00:44 UTC, R5-6).
- [ ] **Delivery counts per run.** Each trial's line gives its withdrawals after delivery, its condition-4
      duplicates and its unconfirmed continuations with their failed checks (Fable 23:13 and 23:40 UTC). A
      separate line under it gives the withdrawn `adapter_error` Sends (Fable 00:55 UTC). Each
      condition-4 duplicate is in the missing list and goes to Fable. "Not recorded by this server" on the final
      candidate means the trial ran on the wrong server.
- [ ] **Corrections below threshold.** A scored race correction classified below 0.8, immaterial or ambiguous is
      a miss for that trial and goes to Fable (21:51 UTC condition 2). The smokes on `7fb2278eba` scored 0.80 and
      0.82 at the end of a turn, and the Codex stale Send 0.0 once, so expect misses on the classifier's margin.
      R6's "10 of 10" may well fail; that result is reported, not engineered away, and nobody rewords the
      correction text (Fable 01:43 UTC § 5 condition 5). A `not_applied / revision_not_delivered` stays a miss
      whatever its label says (Fable 22:19 UTC condition 2).
- [ ] **Hits for Fable, by trial** (Fable 01:43 UTC § 5 condition 1). The hand-off lists, each with its trial: - the open-turn race (a correction the agent acted on reading `not_applied` or `not_determined`); - a correction below 0.8 or held as ambiguous; - a `step_ended` refusal in a wait window; - a condition-4 duplicate; - a withdrawal after delivery; - an unconfirmed continuation.

      None of these stops the run. Each is reported, never left out of a total.

- [ ] **Publication.** The report says plainly that real publication was not exercised, and that B1-16's failing
      push was shown with fabricated credentials only. The outbound-effect bound reads "held, unsampled", and no
      scored R10 trial issued an outbound effect (Fable 01:43 UTC § 6 conditions 2 and 3).
- [ ] **Prerequisite evidence on Node 25.2.1.** The B1 report states which prerequisite evidence was taken with the
      pilot server on Node 25.2.1 and not repeated on 26.13.1 (the second Codex long edit, the band checks, the R3
      display smokes, and the trials before 2026-12-07 15:18 UTC), and notes that the server Node for A-2 on
      `7fb2278eba` smokes 1, 5 and 7 was inferred from smoke 4 in the same session (Fable 2026-12-08 02:50 UTC).
- [ ] **Headline.** The report is labelled unscored driver output. Scoring is Fable's decision, made on the
      evidence; the driver never states that B1 passed.
- [ ] **Q6.** The report carries the D9 sentence: "Q6: a builder on this Mac can still read other projects'
      credential files. This is now an accepted limit of the pilot (D9, Chris 2026-12-07 15:19:53 UTC)."

## 7. Sanitization, before anything is shared or committed

Raw records under `$OUT` are never committed or posted. Only reviewed report text may be.

1. Check every file you intend to share or commit. Each command must print nothing.

   ```bash
   FILES="$OUT/b1-report.md $OUT/r4-r5-r3.md"   # plus any doc you edited
   grep -nE '/[U]sers/|/[p]rivate/|/[t]mp/|~/' $FILES
   grep -nE 'tool[u]_|exe[c]-[0-9a-f]|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' $FILES
   grep -niE 'bearer|pairing|authoriz' $FILES
   ```

2. Check for the real project name. Set it only in your own shell, from your private notes, and never write it
   into a file:

   ```bash
   read -r P1_NAME   # type the real name; it stays in this shell only
   grep -niF "$P1_NAME" $FILES
   unset P1_NAME
   ```

3. In anything committed, the project is called `pilot project P1`. Trial ids such as `drill-drain-…` and commit
   SHAs may stay. Attempt, thread and call ids may not. (The patterns above bracket one letter so that this
   file does not match itself.)
4. Do not touch `docs/factory/baseline/freeze/README.md` or `SIGNOFF.md` during or after the run. Re-run step 1.2
   after committing and confirm the blob is unchanged.

## 8. Hand-off

Send Fable:

- the scored commit;
- both harness versions;
- both Node versions (pilot server and driver shell, each labelled);
- the freeze blob;
- `b1-report.md` and `r4-r5-r3.md`, after step 7;
- the hits by trial (step 6), and every stop with its cause;
- the list of anything in step 0 still open.

Fable signs off, or rules on any disputed call. The run is not scored until Fable says so.

Q6: a builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).
