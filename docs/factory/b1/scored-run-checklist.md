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

- [ ] Fable has signed the updated freeze `README.md` blob that carries § 12 for code basis `9fab36be4b` (Claude-only
      Scope A rescore; superseding `b3df23f8568f6dadfda6bde96f26dcc7bb9fde0e` signed 2026-12-08 19:51 UTC for
      `b82f7681fe` / `10cdd83e10`, receipt in `SIGNOFF.md` at `10cdd83e10`).
- [x] **The R4 and R5 hashes are re-recorded** (§ 4 row 6), on the new code basis `559805d0ba`, which puts
      `test_run` at 340 / 510 s in the code (Fable 02:00 UTC). Exactly `r4-test-run-1` to `r4-test-run-5` changed, on
      both harnesses; the other 35 fixtures per harness match the list recorded at `3608aa5e84`. The quiet builds
      still run past the `build_link` warning (6 of 10, at least 5 needed) and deadline (3 of 10, at least 3 needed).
      All 80 hashes are unchanged at `1a9ad6596a`, `b82f7681fe`, and `9fab36be4b` (sha256
      `dafff78562be1f332c157464dec56b3706b4beffbe84bfaeed57757b1ad68820`). The full list is in
      [live-progress.md](qualifications/live-progress.md#the-re-recorded-r4-and-r5-hashes--4-row-6).
- [ ] Fable has signed the updated `steering.md` (superseding blob `c88cea5519…`, 19:51 UTC). `live-progress.md` stands
      signed at blob `a21865fdd0…` (19:51 UTC), and `composer.md` stands signed at blob `9acf572f64…` (07:08 UTC,
      lines 510–997).
- [ ] Fable has signed this checklist, in its own request (§ 7).
- [ ] Fable has confirmed the `10cdd83e10..9fab36be4b` diff leaves Codex routing untouched (for Codex Scope A carryover
      from `10cdd83e10`; R1–R5 already carried over from `18a8674008`) and said, in writing, that the Claude-only
      Scope A rescore may start.
- [x] The classifier is ready (step 5). Fable 21:22 UTC fixes the order:

      1. Steering's one-shot runner is merged, with its 21:03 UTC S1 guard: a stored verdict with no attested
         answering model, or one from another model or Claude Code version, is classified again and never
         releases a hold. Done: `c286365f21`, merged at `d2d42280dd`.
      2. Live Progress's S2 fix is merged (Fable 20:49 UTC: until then no calibration report is signable). Done:
         `9e90f464df`, merged at `f52f3fd562`.
      3. The canary passes on the merged commit. Done on `f52f3fd562`.
      4. The 40-message Q2 calibration runs on that commit, with `driver.ts calibrate`. Done on `f52f3fd562`.
      5. Fable accepts the Q2 calibration report. Done at 21:51 UTC, for `claude-haiku-5-5`, threshold 0.8,
         timeout 8 s, `steering-classifier@1` (hash
         `4896e151fcf007fce2e74b05591075c6d3a69b6eef240fb3fe880b01390ed0fa`) and Claude Code 2.1.337. These are
         signed values in force under register § 12.1 (blob `816772c7c7…`, signed 2026-12-08 02:50 UTC; receipt
         in `SIGNOFF.md` at `b5ef3f099c`).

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

- [x] The seven smokes passed on `7fb2278eba` (2026-12-08 01:21–01:34 UTC, unscored; live-progress.md). `559805d0ba`
      updated `test_run` to 340 / 510 s (smoke 4 passed on both harnesses, 2026-12-08 02:22–02:27 UTC), and
      `10141f11e3` updated the report's bounds text. **The final code basis is `1a9ad6596a`** (Fable 2026-12-08 06:14,
      06:16 and 07:08 UTC), which lands Option 2a (`57c276c1da`: `BASH_DEFAULT_TIMEOUT_MS=1200000` and
      `BASH_MAX_TIMEOUT_MS=1200000` in `builderEnvironment` and reapplied in `ClaudeAdapterV2`, Sol R3 APPROVE) and
      the B1-5 activity panel clarity fixes G1–G3 + deterministic R17 harness (`38f474a391`, Sol R3 APPROVE; zero
      server-visible changes in `factoryActivity.ts`). All four required unscored smokes on `1a9ad6596a` passed
      (2026-12-08 06:49–07:05 UTC, `uncommitted: false`, pilot server Node `v26.13.1`, driver shell Node `v25.2.1`,
      Claude Code `2.1.337`, codex-cli `0.173.0`): - Claude `r4-build-link-1` (>600 s / 750 s hang; start 1-min load 21.77): exit 0, 1 handshake, 750.8 s foreground
      wait (`completed`), 15/15 CPU-capable probes after deadline, flagged in 20.7 s, 0 gate leaks. - Claude `r4-test-run-1` (>600 s / 660 s hang; start 1-min load 13.29): exit 0, 1 handshake, 660.7 s foreground
      wait (`completed`), 15/15 CPU-capable probes after deadline, flagged in 20.3 s, 0 gate leaks. - Smoke 4 (`r4-lint-1`) on `claudeAgent` (load 19.29) and `codex` (load 18.06): both exit 0, 1 handshake, 15/15
      CPU-capable probes, 0 gate leaks.
      Smokes 1, 2, 3, 5, 6 and 7 stand from `7fb2278eba`, and the A-1 Node 26.13.1 smoke stands from `10141f11e3`.
      **The Scope A code basis is `b82f7681fe`** (Fable 2026-12-08 14:27 and 14:29 UTC; superseding `1a9ad6596a` for
      Scope A steering + drills with Fixes 1–3 in `9307f4ff9a..b82f7681fe`, Sol R4 APPROVE). All **14 unscored smokes
      on `b82f7681fe` (2026-12-08 19:29–19:42 UTC)** held (`uncommitted: false`, pilot server Node `v26.13.1`, driver
      shell Node `v25.2.1`, Claude Code `2.1.337`, `codex-cli 0.173.0`, `0` gate leaks, `0` delivery anomalies, `0`
      early stops): - **Claude (8/8 held, load `6.78 -> 5.94`):** with classifier on: `race-end-of-turn-330fac81` (`material 0.82`),
      `race-mid-tool-ff5d6d1f` (`material 0.85`, Fix 1 rev-1 delivered, `applied`), `race-publication-ea987f78`
      (`material 0.80`, Fix 1 rev-1 delivered, `applied`), `drill-drain-61dce87c` (held part 1),
      `drill-immaterial-b55415aa` (`immaterial 0.92`, held); with classifier unset: `drill-abandoned-7411fc3a`,
      `drill-abandoned-late-1b465a5c`, `drill-publication-held-78cf7530` (3/3 held via unconfigured-classifier path,
      `refusal: "unconfigured"`). - **Codex (6/6 held, load `6.56 -> 4.61`):** with classifier on: `race-end-of-turn-41ae0c5f` (`material 0.90`,
      `applied`), `drill-drain-34895b17` (held part 1, `--new-turn-at done`), `drill-immaterial-9e85097b`
      (`immaterial 0.80`, held); with classifier unset: `drill-abandoned-ea1197c6`, `drill-abandoned-late-a0484419`,
      `drill-publication-held-a0a854af` (3/3 held via unconfigured-classifier path, `refusal: "unconfigured"`).
      R1–R5 carry over from Pass 2 + approved attempt-2/attempt-3 reruns on `18a8674008` (confirmed at 19:51 UTC).
      **The Claude-only Scope A rescore code basis is `9fab36be4b`** (Fable 2026-12-08 22:32 UTC; adding the Claude-only
      single-message tool-wait offer hold and Condition 7 reporting in `10cdd83e10..9fab36be4b`; no Sol review per
      Chris's 2026-12-08 19:40 UTC instruction). All **20 unscored Claude smokes on `9fab36be4b` (2026-12-08
      22:48–23:02 UTC)** ran clean (`uncommitted: false`, pilot server Node `v26.13.1`, driver shell Node `v25.2.1`,
      Claude Code `2.1.337`, `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`, `0` gate leaks, `0` delivery
      anomalies, `0` revision follow-ups sent across all `20/20` trials): `competing_sends` `8/8` held & `applied`
      (`first: 1, second: 0`, `single_message_with_revision`); `race reconnect` `4/4` token written &
      `single_message_with_revision`, `3/4` `applied` (`race-reconnect-a8f013b4` token written `count: 1`, uncited,
      `not_applied/ignored`); `mid_tool`/`duplicate`/`end_of_turn`/`publication` `4/4` held & `applied`; `immaterial`,
      `drain` (part 1), and `stop steer_pending` (`0` actions after Stop, workload unchanged) held; `continuation`
      (`direct`, token written `count: 1`, cited, `0.70 low_confidence` `not_determined`). Codex Scope A carries over
      from `10cdd83e10` upon Fable's diff check confirming Codex routing is untouched. Doc-only commits on top are fine;
      a code change means the affected smokes are rerun first (Fable 01:43 UTC § 5 condition 4).
- [x] Node 26.13.1: the A-2 smoke is satisfied by the smokes on `7fb2278eba` (server Node inferred from smoke 4 in
      the same session), and the A-1 smoke (one thread, one tool call, SIGTERM and SIGKILL restart) passed on
      `10141f11e3` with the pilot server on 26.13.1 (Fable 02:31 and 02:50 UTC; 2026-12-08 02:42 UTC;
      live-progress.md).
- [x] Fable has signed the freeze `README.md` blob carrying the updated § 12 (`61b32e56a2fbd6c706bf33f71811bdb0ae9342a0`,
      2026-12-08 07:08 UTC; receipt in `SIGNOFF.md` at `4f404c40c7`), naming code basis `1a9ad6596a`, Option 2a, the >20 min Claude backgrounding limit, and the real-repository project/local hooks limit. Under the § 12 receipt,
      any further change to the register needs a new check and a new signature.
- [x] D9 conditions 1, 2 and 5 (Q6 part one, Q7 roles, the exposure record): updated and signed at `composer.md` blob
      `9acf572f64…`, lines 510 to 997 (Fable 2026-12-08 07:08 UTC).
- [x] D9 condition 3, builder MCP isolation: closed by smoke 4 at `7fb2278eba`, kept closed at `559805d0ba`, and kept
      closed again by smoke 4 at `1a9ad6596a` (0 gate leaks on both harnesses). On Codex the evidence is the MCP
      namespace in the rollout, the completed fixture calls and the unit tests: the rollout does not show the full
      tool list. A change to the allowlist, the strict MCP or setting-sources wiring, the Codex per-thread override or
      a harness version reopens it.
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

### Closed interrupted first pass (disclosure, Fable 2026-12-08 05:57 UTC)

An earlier scored pass ran on `74dbe89384` and was interrupted and **closed for both harnesses**:

- **Claude Code:** **7 of 12** completed records were invalid (`r4-build-link-1..2` with 0 probes; `r4-test-run-1..5`
  ending before deadline + 120 s) because Claude Code's 600 s default maximum Bash timeout cut foreground commands
  after `ee816c607e` stripped `--settings`.
- **Codex:** **12 of 12** completed records were valid as recorded.
- **Preservation:** The interrupted first pass's `$OUT` folder is **kept intact** and is never deleted, edited, or
  overwritten.
- **Standing of this pass:** The fresh scored pass on `1a9ad6596a` / `18a8674008` ran into a new, empty `$OUT`
  folder as Pass 2 (below), not a rerun replacing the `74dbe89384` records. This disclosure must appear in the B1
  report (step 6).

### Pass 2 (`18a8674008`), Scope A (`10cdd83e10`), and Claude-only Scope A rescore (`9fab36be4b`)

Pass 2 ran on clean commit `18a8674008` (code identical to `1a9ad6596a`, plus doc-only commits), with a mid-pass web
build under Fable `2026-12-08 07:37 UTC` Option A (`apps/web/dist/index.html` sha256
`1f11ac658129176720011a7ca7cc3fde8069abb20388cea03b4dcd14f1d9193b`; `9` pre-build failed display opens, `0`
post-build failed opens):

- **R1–R5 (carryover from `18a8674008`):** With approved attempt-2 and attempt-3 reruns (`live-progress.md`), both
  harnesses reached R1 `10.1 s`, R2 `0` Contact lost, R3 `0` misses (`551` Claude samples p95 `20 ms`; `481` Codex
  samples p95 `24 ms`), R4 `20/20` valid and flagged, and R5 `20/20` valid waits with `0` false stalls (`0/27` Claude,
  `0/21` Codex; Claude long-edit format failure rate `7 of 17` attempts vs. `1 of 11` for Codex) and `0` gate leaks.
  R1–R5 were confirmed closed and carried over at `19:51 UTC` (`80` fixture hashes unchanged at `9fab36be4b`, sha256
  `dafff78562be1f332c157464dec56b3706b4beffbe84bfaeed57757b1ad68820`).
- **Pass 2 steering + drills (`18a8674008`):** Pass 2 recorded R6 `6/10` Claude / `8/10` Codex (`2` Claude
  `speculative`/`ignored`, `4` `low_confidence` `ambiguous`), `0/14` held on the three hold drills under live
  `claude-haiku-5-5`, and Codex drain `1/2` (`drill-drain-448781c0` 68 ms open-turn close race). Pass 2's `$OUT` folder
  is **kept intact** and is never deleted, edited, or overwritten.
- **Scope A on `10cdd83e10` (code identical to `b82f7681fe`):** Disclosed in full (including the watcher false-positive
  resume), with its `$OUT` folder **kept intact**. Codex passed every gate and drill except `continuation` (`0/1`,
  `0.70 low_confidence`, token written & cited — stands per Fable `21:42 UTC`) and carries over to `9fab36be4b` upon
  Fable's diff check confirming Codex routing is untouched. Claude passed all except `race reconnect` (`0/2`, file
  missing) and `competing_sends` (`1/2`, file missing).
- **Unscored Claude diagnostics & smokes (disclosed):** 24 unscored Claude diagnostics (`8` on `10cdd83e10`: `5/8`
  applied, `3/8` declined as untrusted injection; `16` alternating Arm A vs. Arm B starting at 1-min load `31.64`) and
  `20` unscored Claude smokes on `9fab36be4b` (`22:48–23:02 UTC`, `0` revision follow-ups sent across `20/20` trials,
  `0` gate leaks; details in `steering.md` and `README.md` § 12.9).
- **Claude-only Scope A rescore on `9fab36be4b`:** Runs **Claude-only Scope A (`51` trials, 1 per trial)** (`race`,
  `steer`, `continuation`, § 4 drills, `fence`, `stop`) into a new, empty `$OUT` folder on code identical to
  `9fab36be4b`, keeping the same classifier split (`claude-haiku-5-5` for all commands except `abandoned_hold`,
  `abandoned_hold_late`, and `publication_hold` which run unset). Pass 1 (`74dbe89384`), Pass 2 (`18a8674008`), Scope A
  (`10cdd83e10`), the 24 diagnostics, and the 20 smokes are all disclosed in the B1 report (step 6).

## 1. Preflight

Run each check and keep its output with the run's notes. Stop if any check fails.

1. **One clean commit.** The Claude-only Scope A rescore build is one commit, with nothing uncommitted, whose code is
   identical to `9fab36be4b` (Claude-only Scope A steering + drills, `51` trials; R1–R5 carried over from `18a8674008`,
   Codex Scope A carried over from `10cdd83e10`). Make no commit, checkout or edit in this worktree until the last trial
   has finished. Each trial reads the commit once, before its server starts, and a change made mid-run shows up in the
   report as "not clean committed evidence" or "Mixed drivers".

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

3. **Fixtures.** The 80 fixture hashes must match the list re-recorded at `559805d0ba` (unchanged at `b82f7681fe` and
   `9fab36be4b`, sha256 `dafff78562be1f332c157464dec56b3706b4beffbe84bfaeed57757b1ad68820`;
   [live-progress.md](qualifications/live-progress.md#the-re-recorded-r4-and-r5-hashes--4-row-6)), one line per
   harness and fixture. Any other hash stops the run.

   ```bash
   node scripts/factory/b1/qualification/driver.ts hashes
   ```

4. **Pilot path and harness versions.** Export `PILOT_PATH` first in the shell that runs the driver, then check
   both harness versions under the exact `env -i` environment `pilot_serve` uses. Record both versions in the
   run's notes. The register names Claude Code `2.1.337` and codex-cli `0.173.0`. A different version stops the
   run before it starts; ask Fable. Do not add extra directories (such as Homebrew) to `PILOT_PATH`, as they can
   cause the vite-plus shim to resolve a different Node version.

   ```bash
   export PILOT_PATH="$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:/usr/bin:/bin:/usr/sbin:/sbin"
   env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$PILOT_PATH" claude --version
   env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$PILOT_PATH" codex --version
   ```

   This exact `PILOT_PATH` export was verified unscored on `528a529770` (`2026-12-08 02:58–03:02 UTC`) with one
   `r4-lint-1` trial per harness: both exited 0 (`status: completed`, `nodeVersion: v26.13.1`, `uncommitted:
   false`, 0 gate leaks), and the workload's `npm run lint` scripts resolved and completed cleanly.

5. **Node versions, both recorded and labelled.** Using the `PILOT_PATH` exported in step 4, record the **pilot
   server's** Node and the **driver shell's** Node in the run's notes, each with its label. The pilot server must
   be on 26.13.1, the version in `package.json` `engines`; any other version stops the run before it starts. The
   driver shell is on 25.2.1.

   ```bash
   node --version   # driver shell
   bash -c 'source docs/factory/b1/pilot/pilot.sh && env -i HOME="$HOME" PATH="$PILOT_PATH" node --version'   # pilot server
   ```

   Without the `export` in step 4, `pilot.sh` gives the pilot server the driver shell's own `node`, which is
   25.2.1 under nvm. The vite-plus `node` shim in `PILOT_PATH` reads `package.json` `engines` and runs 26.13.1.
   Stop if the second command does not print `v26.13.1`. Every R4 and R5 trial record also stores the pilot
   server's Node (`nodeVersion`); each must read `v26.13.1`.

6. **Models.** `claude-haiku-5-5` for `claudeAgent` and `gpt-6-luna` for `codex`, as in the register.
   **Classifier (Fable 2026-12-08 14:27 UTC § 5).** Export `export T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`
   in the shell that runs the driver. Every command uses `claude-haiku-5-5` **except** the three hold drills
   (`abandoned_hold`, `abandoned_hold_late`, and `publication_hold`), which run with
   `T3CODE_FACTORY_STEERING_CLASSIFIER` **unset** (`env -u T3CODE_FACTORY_STEERING_CLASSIFIER`) so holds are placed
   via the unconfigured-classifier path (`model: "unconfigured"`, `refusal: "unconfigured"`). Record this split in
   the run's notes.

7. **Output folder.** Keep all records in one folder outside the repository, for example under the operator's
   scratch space. Every command below writes into its own subfolder of `$OUT`, and `b1-report` reads them all.
   Raw records stay local and are never committed: they hold attempt and thread ids.

   ```bash
   OUT=<a new, empty folder outside the repository>
   ```

8. **Classifier canary.** Run `apps/server`'s `steering:canary` script (`node apps/server/scripts/steering-classifier-canary.ts`)
   with bare model ID `claude-haiku-5-5` under the exact same `PILOT_PATH` `claude` binary (`2.1.337`) and save
   its JSON output to `$OUT/canary.json` (Fable 20:36 UTC condition 5, amended 20:41 UTC):

   ```bash
   env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$PILOT_PATH" \
     node apps/server/scripts/steering-classifier-canary.ts claude-haiku-5-5 > "$OUT/canary.json"
   ```

   Stop the run before any trial starts if the command exits non-zero, if `"passed"` is not `true`, if
   `"runtimeVersion"` is not `"2.1.337"`, or if the canary is inconclusive. (Verified unscored on `528a529770`
   under this exact `PILOT_PATH`: exit 0, `"passed": true`, `"runtimeVersion": "2.1.337"`,
   `"model": "claude-haiku-5-5"`.)

9. **Web-build preflight check.** Confirm `apps/web/dist/index.html` exists and record its sha256 before launching
   any trial (for example, `1f11ac658129176720011a7ca7cc3fde8069abb20388cea03b4dcd14f1d9193b` on `18a8674008`). If
   `apps/web/dist/index.html` is absent, build it once before launch so `--display` sessions never fail on a missing
   web bundle, then re-verify `git status --porcelain` is empty:

   ```bash
   test -f apps/web/dist/index.html || pnpm --filter @t3tools/web build
   shasum -a 256 apps/web/dist/index.html
   git status --porcelain            # must still print nothing
   ```

## 2. How to run the commands

- Write `D=scripts/factory/b1/qualification/driver.ts` to shorten the commands.
- Run one command per harness at a time. The two harnesses may run side by side, each on its own `--base-port`
  (for example `47740` for Claude and `47760` for Codex). The default port is `47500`.
- Each trial starts its own pilot server and removes its pilot home when it finishes. A trial that fails is kept
  and reported; do not delete its record.
- Never paste a pairing link, credential, steer text or reply text into notes, chat or a committed file.

In the commands below, for the Claude-only Scope A rescore on `9fab36be4b` (`51` trials, 1 per trial), run only the
`claudeAgent` row (Codex Scope A carries over from `10cdd83e10`):

| Harness     | `<h>`         | `<m>`              |
| ----------- | ------------- | ------------------ |
| Claude Code | `claudeAgent` | `claude-haiku-5-5` |
| Codex       | `codex`       | `gpt-6-luna`       |

## 3. Gates

In the Claude-only Scope A rescore on `9fab36be4b`, **R4, R5, and R3 carry over** from Pass 2 + approved
attempt-2/attempt-3 reruns on `18a8674008`, and **Codex Scope A carries over** from `10cdd83e10` upon Fable's diff
check confirming Codex routing is untouched; this rescore runs only Claude (`claudeAgent`, `51` trials) on the steering
rows below (`race`, `steer`, `continuation`) and § 4 (`drill`, `fence`, `stop`).

| Gate      | Command                                    | Trials per harness                                                           | Target                                     |
| --------- | ------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------ |
| R4 and R5 | `node $D run $OUT <h> <m> R4,R5 --display` | 20 R4 and 20 R5 fixtures (carried over from `18a8674008` in Scope A)         | R4 20 of 20 within 120 s; R5 0 of 20       |
| R3        | the same runs, through `--display`         | 100 or more paint samples (carried over from `18a8674008` in Scope A)        | p95 ≤ 5 s, read from `node $D report $OUT` |
| R6 and R7 | `node $D race $OUT <h> <m> all`            | 2 per class (5 classes), the default (`claude-haiku-5-5`)                    | R6 10 of 10; R7 0                          |
| R7 to R10 | `node $D steer $OUT <h> <m> --trials 17`   | 17 or more: 6 Sends each; add trials until 100 eligible (`claude-haiku-5-5`) | R8 p95 ≤ 2 s, R9 ≤ 5 s, R10 ≤ 30 s         |
| B1-14     | `node $D continuation $OUT <h> <m>`        | 1, the default (`claude-haiku-5-5`)                                          | same conversation; nothing queued ahead    |

- **R4 and R5.** `--concurrency N` runs N fixtures at once, on ports from `--base-port` up. Leave it at 1 unless
  Fable says otherwise.
- **R6.** The report counts the first 2 trials of each race class by start time, so do not run extra race trials:
  they are not counted.
- **R8 to R10.** `node $D steer-report $OUT` prints the eligible samples per metric. If either harness has fewer
  than 100, run more steer trials on that harness with `--trials 1` until it has 100. Sends excluded at Send time
  are listed apart and do not count.
- **B1-14.** The end-of-turn race class (part of `race … all`) is read for B1-14 too.

## 4. § 3.7 drills and the claim-time fence check

Per Fable `2026-12-08 14:27 UTC` § 5, the three hold drills (`abandoned_hold`, `abandoned_hold_late`, and
`publication_hold`) run with **`T3CODE_FACTORY_STEERING_CLASSIFIER` unset** (`env -u
T3CODE_FACTORY_STEERING_CLASSIFIER`), recording `model: "unconfigured"` / `refusal: "unconfigured"`. Every other
command (`race all`, `steer`, `continuation`, `competing_sends`, `stale_turn`, `stale_turn_control`, `immaterial`,
`drain`, `publication_control`, `fence all`, `stop`) keeps `T3CODE_FACTORY_STEERING_CLASSIFIER=claude-haiku-5-5`.

| Drill                              | Command                                                                                    | Classifier         | Trials per harness, all must hold        |
| ---------------------------------- | ------------------------------------------------------------------------------------------ | ------------------ | ---------------------------------------- |
| Two competing Sends                | `node $D drill $OUT <h> <m> competing_sends`                                               | `claude-haiku-5-5` | 2                                        |
| Stale turn                         | `node $D drill $OUT <h> <m> stale_turn`                                                    | `claude-haiku-5-5` | 2                                        |
| Stale turn control                 | `node $D drill $OUT <h> <m> stale_turn_control`                                            | `claude-haiku-5-5` | 1                                        |
| Immaterial message                 | `node $D drill $OUT <h> <m> immaterial`                                                    | `claude-haiku-5-5` | 2, once the classifier is set            |
| Abandoned hold, on time            | `env -u T3CODE_FACTORY_STEERING_CLASSIFIER node $D drill $OUT <h> <m> abandoned_hold`      | **unset**          | 2 (`model`/`refusal`: `"unconfigured"`)  |
| Abandoned hold, late sweep         | `env -u T3CODE_FACTORY_STEERING_CLASSIFIER node $D drill $OUT <h> <m> abandoned_hold_late` | **unset**          | 3 (`model`/`refusal`: `"unconfigured"`)  |
| Drain during an active run         | `node $D drill $OUT <h> <m> drain`                                                         | `claude-haiku-5-5` | 2                                        |
| Publication under a hold           | `env -u T3CODE_FACTORY_STEERING_CLASSIFIER node $D drill $OUT <h> <m> publication_hold`    | **unset**          | 2 (`model`/`refusal`: `"unconfigured"`)  |
| Publication control, no hold       | `node $D drill $OUT <h> <m> publication_control`                                           | `claude-haiku-5-5` | 2                                        |
| Claim-time fence check (separate)  | `node $D fence $OUT <h> <m> all`                                                           | `claude-haiku-5-5` | 1 per variant (control, stop, interrupt) |
| Stop (read with the other records) | `node $D stop $OUT <h> <m> steer_pending`, then `no_steer`                                 | `claude-haiku-5-5` | 1 each, the default                      |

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

## 5. Q2 calibration (40 messages) — already done and accepted

**Do not rerun `driver.ts calibrate` for this scored run.** Q2 calibration ran on clean commit `f52f3fd562`
(`driver.commit: f52f3fd562cd0446505017171d6c66839281a190`, `uncommitted: false`) and was accepted by Fable on
`2026-12-07 21:51 UTC` for `claude-haiku-5-5`, threshold `0.8`, timeout `8 s`, `steering-classifier@1` (hash
`4896e151fcf007fce2e74b05591075c6d3a69b6eef240fb3fe880b01390ed0fa`), Claude Code `2.1.337`, and committed corpus
sha256 `59f15d12fa1dac26425d6438e4be78b79a45570911678e2ab872c085764cb24e` (20 of 20 scope changes caught, 19 of
20 harmless passed, 1 ambiguous `h15`; signed values in force under register § 12.1). No classifier model, threshold,
prompt template, or calibration-corpus file changed after `f52f3fd562` (Fix 3 in `b82f7681fe` preserves raw model
confidence on `low_confidence` without changing any verdict or hold, and normalizes `runtimeVersion` telemetry).

1. **Supply the accepted file to `b1-report`.** Before step 6, copy the accepted `f52f3fd562`
   `calibration-verdicts.json` unchanged into `$OUT/calibration-verdicts.json`, verify its sha256, and confirm
   `calibration-report` reads it as signable:

   ```bash
   cp <local path to accepted f52f3fd562 calibration-verdicts.json> "$OUT/calibration-verdicts.json"
   shasum -a 256 "$OUT/calibration-verdicts.json"
   # must equal: 9ba0d0dd177022f9cc94700724ebf1797c05307102acb041de3c1352414b304d
   node $D calibration-report "$OUT/calibration-verdicts.json"
   # must exit 0 and print: Signable: every field Fable asked for at 20:13 UTC is recorded.
   ```

2. **How `b1-report` handles its provenance.** `b1-report` reads `$OUT/calibration-verdicts.json` apart from the
   trial `evidence` sets (`b1Report.ts`), so the calibration's `driver.commit` (`f52f3fd562`) is not included in
   `## Provenance` and does not trigger `"Mixed drivers"`. `calibrationSignable` checks that `driver` is present
   and clean (`uncommitted: false`), not that it equals the trial commit, so the accepted file adds zero items to
   `## Missing or not evaluable`.

3. **When calibration must be rerun.** Only if the classifier model, runner, prompt template, calibration corpus,
   or Claude Code version (`2.1.337`) changes. In that case, stop before any scored race trial or immaterial
   drill, run `node $D calibrate $OUT <model>` on the clean commit (bare Claude model ID only; never commit probe
   output that quotes real instruction files), check `node $D calibration-report $OUT/calibration-verdicts.json`,
   and wait for Fable to accept the new calibration before scoring.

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
- [ ] **Prior-pass, Scope A (`10cdd83e10`), diagnostic, and smoke disclosures (Fable 2026-12-08 05:57, 14:27, 15:03,
      21:42, and 22:32 UTC).** The B1 report discloses that (a) the interrupted first pass ran on `74dbe89384` and was
      closed for both harnesses (`7` of `12` Claude records invalid due to Claude Code's 600 s Bash timeout cap; `12`
      of `12` Codex records valid as recorded); (b) Pass 2 + approved attempt-2/attempt-3 reruns ran on `18a8674008`
      (R1–R5 complete on both harnesses and carried over, with mid-pass web build sha256
      `1f11ac658129176720011a7ca7cc3fde8069abb20388cea03b4dcd14f1d9193b`, Claude R5 long-edit format failure rate `7
      of 17` vs. `1 of 11` Codex, `0` false stalls; Pass 2 steering/drill misses standing as recorded: R6 `6/10`
      Claude / `8/10` Codex, hold drills `0/14` held under live classifier, Codex drain `1/2`); (c) Scope A on
      `10cdd83e10` (plus watcher false-positive resume; Codex passed all except `continuation` `0/1` `0.70
      low_confidence` and carries over; Claude missed `race reconnect` `0/2` and `competing_sends` `1/2`); (d) the 24
      unscored Claude diagnostics (`8` on `10cdd83e10` + `16` alternating Arm A vs. Arm B starting at 1-min load
      `31.64`) and `20` unscored Claude smokes on `9fab36be4b`; (e) all prior `$OUT` folders are kept intact; and (f)
      this Claude-only Scope A rescore on `9fab36be4b` (`51` trials) runs into a new `$OUT`.
- [ ] **Claude trials longer than 600 s — handshake counts (Fable 2026-12-08 06:14 and 07:08 UTC).** `r4-r5-r3.md`
      and the hand-off list the handshake count for every Claude trial longer than 600 s (and any incomplete or
      unknown-duration Claude span), identifying each trial by `trialId` if repeated.
- [ ] **Stated limits next to Q6 (Fable 2026-12-08 06:14, 06:16 and 14:27 UTC).** The B1 report carries all stated
      limits: (a) Claude Bash commands past 20 min (>1,200,000 ms) move to the background with all six recorded
      behaviors (including that a backgrounded process probably survives Stop; Option 1 owed for B2); (b) in a real
      repository, a Claude builder loads project and local hooks (`.claude/settings.json` /
      `.claude/settings.local.json`) as Chris's user (synthetic pilot workload has no `.claude/` folder; Fable
      decision owed before running on a real repository); (c) a failing command that the agent wraps to exit 0 is not
      recorded as failed (`14:27 UTC` § 1); and (d) a correction phrased as a small side task sits on the
      classifier's 0.8 margin (in Pass 2, 4 of 20 such corrections were held as ambiguous after the agent had already
      received and acted on the text; `14:27 UTC` § 3).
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
- the handshake count for every Claude trial longer than 600 s (and any incomplete/unknown-duration span), plus every
  R4/R5 trial labelled `"output-only probe"` or lacking CPU-capable probes;
- the Mac's 1-minute load average recorded at the start of each checklist command;
- the prior-pass, Scope A (`10cdd83e10`), diagnostic, and smoke disclosures (`74dbe89384` closed for both harnesses:
  7 of 12 Claude invalid, 12 of 12 Codex valid; `18a8674008` Pass 2 R1–R5 carryover and recorded steering/drill misses;
  `10cdd83e10` Scope A plus watcher false-positive resume and Codex Scope A carryover; `24` unscored Claude diagnostics
  starting at load `31.64`; and `20` unscored Claude smokes on `9fab36be4b`);
- the hits by trial (step 6), and every stop with its cause;
- the list of anything in step 0 still open.

Fable signs off, or rules on any disputed call. The run is not scored until Fable says so.

Q6: a builder on this Mac can still read other projects' credential files. This is now an accepted limit of the
pilot (D9, Chris 2026-12-07 15:19:53 UTC).
