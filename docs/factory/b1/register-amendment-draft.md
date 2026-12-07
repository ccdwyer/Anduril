# Register amendment before B1 scoring (draft)

**Status: draft, unsigned.** This is a staging packet for Claude Fable 5.2, Chris's single delegate. It collects
the changes to the signed register, [`baseline/freeze/README.md`](../baseline/freeze/README.md), that the B1
rulings require before any scored run. **It changes nothing on its own:**

- The register in force is still the blob `bcaaa5fc8b89b4115c92365d83ee7f17d8632faa`, signed in
  [SIGNOFF.md](../baseline/freeze/SIGNOFF.md) (2026-12-05 22:16 UTC). That blob is unchanged at `3608aa5e84`.
- The amendment takes effect only when its text is written into the register and Fable signs the new blob.
- No scored run or scored test has been made. Nothing here gives permission to score.

**Basis.** `factory/integration` at `3608aa5e84`. Every ruling below is Fable's, made as Chris's single delegate in
T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, with no independent second reviewer. Each one is recorded with
its conditions and evidence in one of these files:

- [live-progress.md](qualifications/live-progress.md): B1-1 to B1-6 and B1-20.
- [runtime-s11.md](qualifications/runtime-s11.md): A-2 paths and the Codex sandbox read scope.
- [steering.md](qualifications/steering.md) and [composer.md](qualifications/composer.md): steering and the
  composer.

The text below proposes register wording and cites those records. Live Progress wrote the draft. The Runtime § 11
evidence is summarised from runtime-s11.md. The Steering and Composer sections are placeholders for those builders.

## § 3.3 Waits: warnings, deadlines and stuck

| Item                         | Register today                                                                           | Proposed amendment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Ruling                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Unclassified silence warning | 240 s, no deadline. "The A-6 fixtures and the replay player still use the 90 s warning." | Unchanged at 240 s. Replace the sentence: the replay player and the A-6 fixtures use 240 s since `54825e4f13` (`write-silence` shows Longer than usual from 240 s). The live fold uses the same 240 s (`FACTORY_UNCLASSIFIED_WARN_MS`).                                                                                                                                                                                                                                                                                                                                                                      | Register § 3.3 and § 11, applied in `54825e4f13`                                                           |
| Repeated-failure step        | "Named and signed before the hang fixture hashes are recorded"                           | **Signed: the `build_link` deadline in force** (600 s today), so it follows any D5 adjustment. The clock starts at the attempt's first event. Only a new attempt or a re-lease restarts it, and a continuation turn does not.                                                                                                                                                                                                                                                                                                                                                                                | 15:36, 15:38 and 15:55 UTC (option A)                                                                      |
| Repeated-failure streak      | "the same failure signature 3 times in a row"                                            | The streak is per command: an HMAC of the trimmed command string, under a random secret made for each request. The key is never displayed or exported. A success of the same command, or a different signature, resets the streak. A success of another command does not. The streak does not carry across attempts. No open wait is needed.                                                                                                                                                                                                                                                                 | 15:38 UTC; per-command key at 15:55 UTC (option B)                                                         |
| When the step flag fires     | Not stated                                                                               | At or after the step deadline, while any turn or wait of the run is open, once the latest three failure signatures of one command are identical. When the latest three are already identical at the breach, the 120 s detection window runs from the breach. R4 is scored from the breached deadline, as § 3.4 says. The flag clears on a success of that command, another signature, or a new attempt.                                                                                                                                                                                                      | 15:36 and 15:38 UTC                                                                                        |
| Recorded limitation          | —                                                                                        | A loop spread across many short attempts is not flagged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 15:38 UTC                                                                                                  |
| Probe method                 | "whether the process is alive and its output or CPU time has grown"                      | Two signals, both kept: output growth, and growth in the CPU time of the command's process tree (the command and all its descendants). Each probe records which signal it measured and which grew. A probe that cannot see the process returns **unknown**. Unknown never counts as no-progress and cannot produce Appears stuck; the state stays Longer than usual, and a hang missed this way counts as a miss. Both harnesses need the CPU-capable probe. If it proves infeasible on one, the specifics go to Fable for a ruling on a recorded deviation for that harness; it is never narrowed silently. | 2026-12-05 23:43 UTC (option c), conditions 1 to 5                                                         |
| CPU floor                    | —                                                                                        | 0.10 s of CPU per 10 s probe. On macOS, read with `proc_pid_rusage` v2 (own CPU plus reaped-children CPU) for each live descendant of the harness process, summed per top-level command subtree. A new subtree counts in full and a fall counts as zero. One immediate re-read in the same tick when a read is unusable.                                                                                                                                                                                                                                                                                     | Built 02:58 UTC; three checks in [live-progress.md](qualifications/live-progress.md#where-the-code-stands) |
| Codex shared app-server      | —                                                                                        | Codex runs one app-server per provider session, shared by several threads. Its CPU counts for a thread only when no other thread's command on that session ran during the interval; otherwise the probe's CPU is unknown (`shared_harness_busy`).                                                                                                                                                                                                                                                                                                                                                            | Same                                                                                                       |
| Output-only runs             | —                                                                                        | A run with no CPU-capable probe is labelled "output-only probe". It is allowed for building and unscored runs only, never for R4 on command waits, R5, or any scored Appears stuck on a command.                                                                                                                                                                                                                                                                                                                                                                                                             | 23:43 UTC                                                                                                  |

**D5 adjustment: still open.** The rule is unchanged. The samples must come from the project the pilot will run on,
and only Chris can name it (15:31 UTC). Until then the cold-start values stand and Fable cannot sign the D5
amendment. Sample conditions 1 to 5 are in
[live-progress.md](qualifications/live-progress.md#d5-pilot-samples-fable-2026-12-06-1531-utc).

## § 3.4 Controlled detectable hang and healthy quiet wait

**Hang suite (R4), per harness (20).**

- 5 `lint`, 5 `test_run` and 5 `build_link` hangs. Each holds its class deadline plus 150 s.
- 5 repeated-failure loops against the step deadline above. The failing command is unclassified, so no wait
  deadline fires first. Each round fails for 85 s, and nine rounds outlast the deadline plus 120 s.
- Two loops use script names outside the allowlist that share one coarse label (`npm run verify` or
  `npm run check:types`, beside `npm run build:link`), as 15:55 asks.
- The contact-lost check uses the fixed window [deadline, deadline + 120 s], never the flag time.

**Quiet suite (R5), per harness (20).**

- 10 silent CPU-bound `build_link` builds of 660, 660, 660, 300, 240, 200, 120, 90, 60 and 45 s. Six run past the
  warning and three past the deadline, so the suite can fail.
- 10 long edits in the A-8 prose shape (17:47 UTC). Each writes `data/tasting-notes.txt`: numbered, distinct,
  fabricated sentences, nothing from a real project. The driver verifies the file before cleanup: line count,
  distinctness, shape and sha256.

**Long-edit validity (18:23 UTC; it replaces 17:47 condition 3(1)).** A long edit counts if:

1. the silence from the last event of any kind to the write is at least 60 s;
2. nothing happens inside the silence;
3. the write carries the content;
4. the file passes the driver's verification.

For condition 3:

- A file change must account for the file's lines, or create the file in full (the creation check below).
- A command must complete and carry the content itself: its length is close to the file's size (17:47 UTC), and
  it holds at least 90 % of the file's lines verbatim. The file must have been last modified during that
  command's run.
- The driver records counts and lengths, never text.

**Validity parameters, signed by Fable (19:53 UTC)** as the driver set them, fixed before any scored run:

| Parameter                                          | Value                                            |
| -------------------------------------------------- | ------------------------------------------------ |
| (a) Share of the file's lines the write must carry | At least 90 %, or the single-hunk creation check |
| (b) A command's length relative to the file's size | 0.9 to 1.5 times                                 |
| (c) Slack on every time match                      | 1 s                                              |

The upper bound in (b) limits how much besides the content a command can carry.

**32 KiB creation check (19:08 UTC).** The server keeps only 32 KiB of a stored diff. When a diff is cut, the
content check rests on two things together:

- a single-hunk `--- /dev/null` / `@@ -0,0 +1,N @@` creation, where N equals the file's line count and no kept line
  is foreign;
- the driver's verification of the file.

**Per-harness, per-model bands (18:23, 19:16, 19:23 and 19:32 UTC).** One shared request asks for ten line counts
spread across each band:

| Harness | Model              | Band          | Note                                                                                                                                                                                                                    |
| ------- | ------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex   | `gpt-6-luna`       | 450–459 lines | All ten Codex long edits are about 450 lines, so the suite shows one length of long silence, not a range. From 500 lines up, the patch tool fails with format errors, and at 900 lines the model hits its output limit. |
| Claude  | `claude-haiku-5-5` | 750–900 lines | Locked for the current request (19:16 UTC). If the shared request changes, Claude is checked again at both edges.                                                                                                       |

The bands hold for these two models only. A scored run on another model checks its band first.

**Invalid trials and false stalls (17:47 UTC rule 4).**

- Validity criteria are fixed before the run and never look at whether a stall was flagged.
- A false stall counts wherever it happens. Appears stuck or Contact lost during a healthy wait, in any trial, counts
  against "0 of 20", whether the trial is valid, rerun or invalid.
- The report lists each invalid and rerun trial per harness with its reason. About 1 in 5 Codex long edits is
  expected to be invalid (19:32 UTC). A rerun never replaces an earlier record.

**Harness settings (15:55 UTC).**

- Every scored run records the harness settings next to the model.
- R4 and R5 use the same settings.
- Claude runs with `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` at 1,200,000 ms. The B1 report says what
  Claude's defaults would have done: they would have ended at 10 min every command still running.

**Registration gap (15:55 UTC condition 2).** Every qualification report shows the gap from registration to the
attempt's first event for each trial. A gap of more than a few seconds sends Sol's S1 fix back to Fable.

## § 5 Measurement recipe: display (R3)

Amendments to the existing R3 row (16:59 UTC, option A). Its start (the coordinator emits the event), its exclusion (deliberate-disconnect trials), its samples (≥ 100 per harness) and its target (p95 ≤ 5 s) are unchanged. The ruling adds:

- **What is measured.** The real `FactoryActivityPanel`, in a built web app (not the dev server), in headless
  Chromium with the page in the foreground on the pilot Mac. The report states this setting. A background window is
  not covered. A separate test client may be reported only as a cross-check.
- **Sequence marker.** The panel's root carries `data-factory-rendered-seq`: the highest event sequence it renders,
  written in the same render that shows the event. A sample ends at the first `requestAnimationFrame` after which
  the marker is at least the event's sequence. Events painted in one frame share that paint time. Text matching is
  not used.
- **Misses.** The meaningful events are fixed from the event data before any paint is looked at. A meaningful event
  that never paints is a miss and counts against p95.
- **Calibration (D8).** The offset rounds run inside the page, against the clock that timestamps the paints.
  - The uncertainty must be 250 ms or less at the start.
  - A shift of more than 250 ms at the end voids the session.
  - The uncertainty is added to every sample.
- **Sign-in.** Through a pairing made in the guarded pilot home, for the test only, never Chris's own session.

## § 10 Provenance

sha256, first 16 hex digits, recomputed at `3608aa5e84` and after the manifest reissue below. Three files changed since
`a16938eb22`: two in `54825e4f13` (the 240 s warning), and `sanitization-review.md`, reissued for item 1 in this
slice. The rest match the register.

| File                                                      | At `a16938eb22`    | Now                |
| --------------------------------------------------------- | ------------------ | ------------------ |
| `docs/factory/baseline/replay/README.md`                  | `0c076c7dc359cda9` | unchanged          |
| `docs/factory/baseline/replay/A-6-fixtures.md`            | `c04de7e4b37d9ad4` | `407fbdd7ce56b45e` |
| `docs/factory/baseline/replay/A-7-fixture-player.md`      | `14f70bb0b3176f3f` | unchanged          |
| `docs/factory/baseline/replay/A-8-live-silence.md`        | `c1dbc0defa9b8bbf` | unchanged          |
| `docs/factory/baseline/replay/A-9-wait-distributions.md`  | `7a276a5a1a903309` | unchanged          |
| `docs/factory/baseline/replay/A-gate-evidence.md`         | `f0c8a6a8676ab0b8` | unchanged          |
| `docs/factory/baseline/replay/sanitization-review.md`     | `9a7f04b17f276956` | `d4e58ddf28a616bb` |
| `scripts/factory/baseline/replay/player.ts`               | `048a7fb079a43aa5` | `0085bd81f12c2eac` |
| `scripts/factory/baseline/replay/player.test.ts`          | `715dfce3bbbc6fef` | unchanged          |
| `scripts/factory/baseline/replay/harness/capture.test.ts` | `0d01a7bcbddb06f6` | unchanged          |
| `docs/factory/baseline/runtime/A-2-steering.md`           | `9f916f72ac5781e0` | unchanged          |

`54825e4f13` also changed `scripts/factory/baseline/replay/fixtures.ts`, which § 10 does not list. It is
**item 1 of the sanitization manifest**: `9062b1808dfe4601` at `a16938eb22`, `2ee9ce0e6ce8393d` from
`54825e4f13` on. The change follows the 240 s warning. In `write-silence`, the Longer than usual check moves from 120 s to 240 s and a new check at 120 s expects "waiting, reason unknown". In `delivery-edge-cases`, the expected state at 120 s changes from Longer than usual to "waiting, reason unknown". Every label in the changed lines already
existed.

- **Signed (Fable, 2026-12-06 19:53 UTC):** "A-6 sanitization, item 1, `fixtures.ts` at `2ee9ce0e6ce8393d`:
  clean." The 22:07 UTC signature was bound to `9062b1808dfe4601` and does not cover the new hash. Fable checked
  the new one at `d9257eee5c`: the hashes, the file's history since `bd7ea7493f` (only `54825e4f13`), the whole
  diff, and the other eleven manifest files, which are unchanged.
- **Packet reissued.** [sanitization-review.md](../baseline/replay/sanitization-review.md) lists the new hash for
  item 1 and says why. This is the `sanitization-review.md` change in the table above. Fable needs no further
  review of it, provided nothing else in the manifest changes.
- The 22:07 UTC limits still apply: Fable cannot prove from the files that no label came from a real project, and
  did not see the raw outputs.

### R4 and R5 fixture hashes

These are from `node scripts/factory/b1/qualification/driver.ts hashes` at `3608aa5e84`. The R4 hashes and the R5
quiet-build hashes are the same for both harnesses and are listed once, marked `both`. The R5 long-edit hashes
differ per harness. They describe the current configuration. The hangs, loops and quiet builds read their
warning and deadline from the wait thresholds in force, so a D5 adjustment moves those hashes. After D5 closes,
the quiet builds are checked again: at least 5 must still run past the adjusted `build_link` warning, and at least
3 past its deadline. Then every affected hash is recorded again (15:36 UTC).

```text
e67b6a355544199c90647cdca24514701d603d158ed9c04673f82695155ffa62  both         r4-lint-1
a3f10a9a03c99894fd08ee38aaf6c89848813e23862f199562e1f45e58c8fec9  both         r4-lint-2
9f50783621a3148adcad191fbdf7cfb46e936dcf5e919945ed915b83eb05f5e8  both         r4-lint-3
1796551d3255050126af72e6ba4266b1c17e49d3ec065780293fa6061b07232e  both         r4-lint-4
27502659fabce99a72a8d728f17e7edda0f06ac691af68b905dcfac444453a81  both         r4-lint-5
10288b6d88f0c131f1cc6a7fc1575d8106f7854fa2079e5b3c3dda894f25183d  both         r4-test-run-1
b8b7b2a50c4c163d2a20e355ec2b4c41c4b385473c175d92338caf581111199b  both         r4-test-run-2
5d70fb8345366ebc16ab347de593c3dc3b4e4ba65211da31abce178f7cfc27fb  both         r4-test-run-3
671558d6454d64727f4a39053d7db4eab14adbf28f982d8c3dcbe3beae021a8a  both         r4-test-run-4
56703027fae75d4934e54612b7915fb26d15253f555262b18ccaad8fd5f65c71  both         r4-test-run-5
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
f4d7c35e9f31c7ff6d6d6a217c6a5ffa9378a79e92d51c09ce259da19dbbce55  codex        r5-edit-1
0ef1818dd244ab4d893c118b894a2a2bab14f706976753c548cc9bb19006cad6  codex        r5-edit-2
7750fa6d0d7b80407c46fe24b91bea029a01b73b7f407375fd8c7d3fa8e13986  codex        r5-edit-3
ee3ccb46e889dac94973d073c05a63e2670cb013f474d0ea13babc85ec257a03  codex        r5-edit-4
55370eae3440b9182e6d7745978d545f2be893bbbf0d9e7b355302def6bc2958  codex        r5-edit-5
ac8b18bc2b57352b95b6b6af2cfa6a25a394f61046077633cd7b32e557ebe9a9  codex        r5-edit-6
54df4086dded3bfe27d986ff11f69ee80f8f498a2dac2a542a7cd7d3fc732add  codex        r5-edit-7
a663e8ea6f0d898ced2c842f0b2a26bd3e56f0a9514693e919b73d5c3d9f06b0  codex        r5-edit-8
a9369451354e74144b961f404028ace6a2c3cf65da92cb9613b540b118e0c51e  codex        r5-edit-9
1bb483be620ccd0befe82e9258f4552a9bf922fe767884da018c8071037a5c3a  codex        r5-edit-10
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
```

## § 11 Outstanding evidence: row by row

| Row in § 11 today                                                                     | State at `3608aa5e84`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Record                                                                                                                                                                     |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pilot-project samples for `build_link`, `test_run` and `lint`, then the D5 amendment  | **Open.** Waits on Chris naming the pilot project. Public-project timings are rehearsal figures only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [live-progress.md](qualifications/live-progress.md#d5-pilot-samples-fable-2026-12-06-1531-utc)                                                                             |
| The five D3 bounds                                                                    | **Four held, one signed (Fable, 19:53 and 20:17 UTC).** `build_link`, dependency install, and simulator boot and app install are held until Chris names the pilot project; the outbound-effect bound also waits on the Q6 builder user and a real push or PR to the pilot's host. Public-project figures may exercise the sampling path, recorded as rehearsal; they do not count. **Claude compaction may be sampled now and counted**, on the Claude model the pilot uses, with the context size recorded at each compaction. Five auto-compaction samples on `claude-haiku-5-5` are recorded (8.1 to 10.8 s, at 962k to 987k tokens; [live-progress.md](qualifications/live-progress.md#d3-claude-compaction-samples-2026-12-06-20022015-utc-unscored)). **Signed at 20:17 UTC: 33 s for `claude-haiku-5-5` at this context size**, a cold-start value (3 × 10.77 s, rounded up to the whole second). Its conditions are in [live-progress.md](qualifications/live-progress.md#d3-compaction-bound-fable-2026-12-06-2017-utc). Steering's Q3 fallback does not set a D3 bound. | [steering.md](qualifications/steering.md#q3-fallback-bound-for-a-steer-waiting-on-a-tool-2026-12-05-2348-utc)                                                              |
| Step deadline signed; player and fixtures off the 90 s warning; hang and quiet hashes | **Done for the current configuration, for signature.** The step deadline is signed (15:36 UTC). The player and the A-6 fixtures use the 240 s warning (`54825e4f13`). The hashes are above, and they move again if D5 changes the thresholds. The replay `verify-build-loop` fixture keeps its fabricated 90 s step deadline, which the register excludes from the freeze (D6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [live-progress.md](qualifications/live-progress.md#step-deadline-and-handshake-fable-2026-12-06-1536-utc), `54825e4f13`                                                    |
| A second Codex long-edit turn                                                         | **Closed** (18:23 UTC) by the formal Codex 450-line trial: 151.8 s of silence, 450 of 450 lines verified, unscored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [live-progress.md](qualifications/live-progress.md#long-edit-silence-window-and-per-harness-bands-fable-2026-12-06-1823-utc)                                               |
| A-2 paths in § 7                                                                      | **Trialled, unscored**, except steer during compaction (needed only if compaction gets a bound). One trial per cell, two for the Claude Stop. Findings for the B1 tests: on Claude, a Stop during a tool left a new running turn in 2 of 2 trials; Codex's tool shell outlived a killed provider. The A-2 paths ran on Node 25.2.1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [runtime-s11.md](qualifications/runtime-s11.md)                                                                                                                            |
| Epoch-opening handshake                                                               | **Closed** (15:36 UTC). Fable read the code and tests at `f8f355efaf`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [live-progress.md](qualifications/live-progress.md#step-deadline-and-handshake-fable-2026-12-06-1536-utc)                                                                  |
| A-5 real-credential probes and the Codex sandbox read scope                           | **Partly done.** The sandbox read scope was seen with a fabricated canary: both `workspaceWrite` modes read a file outside the project. `approval-required` was stopped at the approval gate and its own read scope was not tested. Real-credential and separate-uid probes stay open under Q6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [runtime-s11.md](qualifications/runtime-s11.md#codex-sandbox-read-scope-a-5-b1-16), [steering.md](qualifications/steering.md#q6-credential-separation-2026-12-06-0055-utc) |
| Node version per run; on 26.13.1, A-1 and A-2 smoke first                             | **Open.** The B1-20 driver records the Node version of each run. Every run so far used 25.2.1. 26.13.1 is not installed on the pilot Mac.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [live-progress.md](qualifications/live-progress.md#-11-checks-and-unscored-live-runs-2026-12-06-17301745-utc)                                                              |
| 30 observations per class                                                             | Unchanged: not required for scoring.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                          |

**Delivery row while D3 bounds are held.** Fable (19:53 UTC) asked the amendment to choose between avoiding the
held tools in scored steering trials and having the delivery row wait for the bounds. Steering chose a
send-time rule in place of a plain "avoid", and Fable adopted it at 20:08 UTC:

- scripted Sends are planned clear of the held tools;
- a Send is unscored if the `openWaits` snapshot read just before it shows a held tool's wait open;
- a wait that opens after that check counts in full;
- compaction counted in full until Fable signed a bound. Since 20:17 UTC, for an automatic Claude compaction on `claude-haiku-5-5` at the sampled context size (about 1M tokens) that ends within 33 s, a steer waiting during it stays in the delivery row and its clock is re-anchored to the compaction's end. A longer one gets no exclusion and counts in full from the Send. A manual `/compact` and a compaction at a smaller context are not covered.

The rule and its five conditions are in
[Steering's section](register-amendment-steering.md#r10-delivery-row-while-d3-bounds-are-held-fable-2026-12-06-2008-utc).

**Rows to add.**

| New row                                                                                                                                                                                                                                                                                                               | Blocks                                                   | Record                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Fable's signature on the CPU probe's method and 0.10 s floor                                                                                                                                                                                                                                                          | R4 on command waits, R5, any scored Appears stuck on one | [live-progress.md](qualifications/live-progress.md#b1-4-probe-output-only-for-building-cpu-capable-for-scoring)            |
| The three CPU checks re-run with the helper running as the builder user                                                                                                                                                                                                                                               | The same                                                 | Same; waits on Q6's builder user                                                                                           |
| Every compaction seen in a scored run reported with its duration, timed on the coordinator's monotonic clock (the server's compaction item is wall clock); any over 33 s reported to Fable with its figures, and the bound revisited (never raised quietly to fit); the first with a steer pending reported in detail | Using the compaction bound in a scored run               | [live-progress.md](qualifications/live-progress.md#d3-compaction-bound-fable-2026-12-06-2017-utc)                          |
| Each long-edit band re-checked before a scored run on a model other than `gpt-6-luna` or `claude-haiku-5-5`, or after a change to the shared request                                                                                                                                                                  | The R5 long edits on that model or request               | [live-progress.md](qualifications/live-progress.md#band-checks-and-the-codex-band-fable-2026-12-06-1916-1923-and-1932-utc) |

## Steering

Steering's part is in [register-amendment-steering.md](register-amendment-steering.md), written by the Steering
builder from [steering.md](qualifications/steering.md).

## Composer

Written by the Composer builder from [composer.md](qualifications/composer.md) and
[runtime-s11.md](qualifications/runtime-s11.md). Each commit was approved in Sol review and merged into
`factory/integration` locally. Nothing was pushed or scored.

**Built.**

| Item                                                                              | What the PM sees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Commit (integration merge)                                                                                                                | Record                                                                                      |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Composer, target picker, receipts, holds and fallback                             | The steering composer in place of the stock one, a recipient picker, one row per correction with its receipt and hold, and Stop, Confirm, Withdraw, Clarify, Send again and Queue where they apply. Sends waiting for an answer survive a reload in the same browser.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `19d5917a03`, `79ed5723b8`, `590751d493` (`982f3c7f0b`)                                                                                   | [composer.md](qualifications/composer.md#composer-placement-and-targets-2026-12-06)         |
| S5: what changed before Confirm                                                   | The changes between the revision the Send was written against and the one Confirm binds to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `590751d493` (`982f3c7f0b`)                                                                                                               | [composer.md](qualifications/composer.md#s5-what-changed-before-confirm)                    |
| Q10: outside steering (Fable 15:52, 17:17 and 17:24 UTC)                          | A warning region for messages that went in without a receipt or hold, agent messages with no send on record, and the periods the check could not see. Times are server times with date and seconds; the gap times are marked "approximate, to within a few seconds". Gaps are permanent, so they cannot be dismissed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `aa3f0171a8` (`1b3b1546bf`)                                                                                                               | [composer.md](qualifications/composer.md#q10-messages-outside-steering)                     |
| Q5(a): freeze banner (Fable 00:49 UTC)                                            | "Factory frozen: a correction still reaches a turn that is open. One that needs a new turn is held during the freeze". It does not promise a release when the freeze lifts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `c8ee5f7d35` (`d7fbcf97c0`)                                                                                                               | [composer.md](qualifications/composer.md#q5a-what-the-freeze-banner-says)                   |
| Q8 slice 2a: a Claude correction that missed its turn (Fable 17:46 and 18:08 UTC) | Blocked copy for `queued_after_turn`, `ran_after_turn` and `session_ended_unrun` that never says "not sent", because the correction may still run. All three offered Stop only; slice 2b adds Send again after `session_ended_unrun`. An ambiguous hold keeps Clarify and Withdraw in front. A blocked row whose reason has not loaded reads "Blocked: loading the reason".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `52e95cb2e4`, with Steering's `2eb88582983a`, `c5c46cd632` and `09ac213e81` (`6c89e246dc`)                                                | [composer.md](qualifications/composer.md#q8-a-claude-correction-that-missed-its-turn)       |
| Q8 slice 2b: Send again linked to the Blocked command (Fable 18:08 UTC)           | `session_ended_unrun` offers Send again. Every Send again and Queue from a Blocked row carries `resendOf`, and the server allows one per command. The new row reads "Sent again for an earlier correction"; the old row reads "Sent again. The new one: {status}" once the new one has a receipt, offers no second re-send, and shows when it still reached the agent after it was sent again (`duplicateAtMs`). The three re-send refusals are shown, never retried.                                                                                                                                                                                                                                                                                                                                                                                                             | `14d57b8750` (`9d2dfeb508`)                                                                                                               | [composer.md](qualifications/composer.md#slice-2b-send-again-linked-to-the-blocked-command) |
| Q4: what Applied means (Fable 20:45 UTC)                                          | An Applied row reads "Applied: the agent said it is acting on this. That acknowledges it; it does not prove the work was done". When the action scan could not see part of the run, the row reads "Not determined: the factory could not see all of the agent's work after this reached it", never Not applied. Applied shows once the agent's turn has ended; until then the row reads Delivered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `3dbfb7171d` (`ed3e166334`)                                                                                                               | [composer.md](qualifications/composer.md#q4-what-applied-means)                             |
| Lost Send, live check (unscored)                                                  | A Steer whose socket closed as its frame left: the server recorded its receipt before the composer sent it again under the same id, kept one command row, and delivered it once. One trial, Claude haiku.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Steering's `c8bb8b3719` (`51c25a5204`)                                                                                                    | [composer.md](qualifications/composer.md#lost-send-live-check-unscored)                     |
| Never classified, and tool-wait copy (Fable 22:50 UTC)                            | A correction that was never classified reads "Not determined: this correction was never classified, so the factory could not judge the agent's response", never Not applied. A tool wait names what the agent is doing ("the build", "the tests", "the lint run", "the dependency install"), or "the running tool (<label>)" otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Composer slice on Steering's `c29f985be3`; SHA pending joint merge                                                                        | [composer.md](qualifications/composer.md#never-classified-and-tool-wait-copy)               |
| Escalate a Blocked correction (B1-13, Fable 06:16 and 18:08 UTC)                  | Every Blocked row offers "Escalate to the project owner" beside Stop, also under drain and freeze. Once escalated, the row reads "Escalated to the project owner at {time}", and keeps the reason it was escalated with after the command moves on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Composer slice on Steering's `f4dbd590f8`; SHA pending joint merge                                                                        | [composer.md](qualifications/composer.md#escalate-a-blocked-correction-b1-13)               |
| Stop holds (Fable 20:42, 02:44, 02:47 and 04:19 UTC)                              | Every request thread lists stopped steps, with "Stop sent" until no run is live and "Stopped" after, and offers "Let this step run again"; a Stop that is not holding offers Escalate. A Send to a stopped step says it lets the step run again; Sends written before the Stop are parked, and listed with the Stopped steps under either composer, until the author sends them anyway or withdraws them; a `step_stopped` row can be withdrawn. Known limit (Fable 04:47 UTC): a retry right after a reload, before the state loads, can still send one, which the server blocks with the Stop kept. "Withdraw it" on a parked correction that went out once is withdrawn on the server first, and stays listed if the server does not confirm (F3/F4). A Stop that did not take is listed with "Stop again", a new Stop; a Send from someone who may not lift the Stop says so. | `67b02a9538` (`5bc7a4031d`); S1/S9 `a0dd950d79` (`f5d3b93b0c`); failed Stops and F3/F4 SHA pending joint merge with Steering `2c30ae54a2` | [composer.md](qualifications/composer.md#stop-holds-the-composers-side)                     |
| Runtime § 11 evidence                                                             | See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `aeca09f0f2` (`6d71548e46`)                                                                                                               | [runtime-s11.md](qualifications/runtime-s11.md)                                             |

**Pending.** Still to build in the composer:

- **Q5(b): the mode, its reason and when it was set** (Fable 18:08 UTC). The freeze and drain banners already show
  the mode. Still to come: its reason and the time it was set (Steering's `controlReason` and `controlSetAtMs`), the
  per-row freeze copy (the `frozen` and `holdFrozen` receipt fields), and the release of held Sends when a freeze
  lifts.

**Command ids (Fable 19:48 and 19:55 UTC).** The server checks belong to Steering. At 19:55 UTC Fable put the id
check in the contract schema: `^[A-Za-z0-9_:-]{1,128}$` on every steering input that takes a command id, with no new
refusal literal. At `d9257eee5c` the schema still accepts any trimmed, non-empty id. The composer's side ([composer.md](qualifications/composer.md#command-ids-client-side-of-fables-1948-and-1955-utc-rules)):

- Every id the composer makes is a random UUID v4, 36 characters of `[0-9a-f-]`, so it passes the pattern.
- A Send the server refuses as `command_id_reused` reads "Not sent: this correction conflicts with an earlier one". A
  refused Stop reads "This conflicts with an earlier action".
- A server record under the same id whose content differs is not taken as the Send's receipt:
  the row shows the same conflict copy. The author is not compared, because the server records the session's actor.
- A Send reloaded from corrupted browser storage with an id outside the pattern would, once the schema check lands,
  fail when the call is encoded on the client, or else at the server's decode, and be retried without an error. Only tampered or corrupted storage can produce one. This is a
  recorded limit, not built, so the client does not copy the pattern ahead of Steering's contract.

**Runtime § 11 findings that bear on the composer's tests.** These are unscored single trials on Node 25.2.1; the
detail and the evidence type for each are in [runtime-s11.md](qualifications/runtime-s11.md).

- **Claude Stop with a pending steer** (2 of 2). The notice "Steer delivery not confirmed" appears and the steer is
  cancelled. A "Background activity updated" notification then starts a second run that produces nothing and stays
  running until a second Stop. That was seen in two stock-runtime trials with a pending steer, so a test that Stops a
  Claude step during a tool should allow for a possible second run.
- **Factory Stop on Claude** (Fable 20:42 UTC; one trial each, at `9d2dfeb508`, Claude Code 2.1.337). With a steer
  pending, `factory.steering.stop` was followed by the same second run. Claude dequeued the steer as a new prompt as
  the tool was interrupted. The run's provider turn recorded no reasoning, tool or reply for about 3 min 57 s, until a
  second Stop. Meanwhile the PM saw the thread
  Working, a step card reading "Blocked: … ran after turn", and Stop still offered; nothing showed the step as
  stopped. With no steer pending, the run ended and no second run started in at least 150 s. So the second run does appear
  under the factory Stop, and Fable's pre-approved Stop-hold guard applies. Steering owns the guard. Separately, Steering drops waiting steers unread
  at Stop, and its resume-replay check on real Claude, due before scoring, is a different item.
- **Delayed queue on Claude.** Claude finished a long reply 0.53 to 1.48 s after its first text, so a send 2 s later
  found the thread idle. Every queued message ran as its own next run.
- **Restart mode** differs by adapter. Claude records an interrupt and a new run; Codex answers inside the same run.
- **Dead provider.** A steer is refused because there is no running turn. On Codex, the tool's shell outlived the
  provider: it was still running 19 s after the kill.
- **Codex server kill.** On restart the resumed run re-ran the command without checking whether it had taken effect.
  The file got one line only because the kill came before the command wrote.
- **Codex sandbox canary.** Under both `workspaceWrite` modes, Codex read a fabricated file outside the project.
  Under `approval-required` the read waited for an approval this MCP route cannot give. Separate-uid isolation stays
  open under Q6.

**Recorded limit.** Sends kept for retry live in one browser's storage; another browser or device does not retry
them.

## Not in this draft

- The register's own text. That is written only after Steering's items land and Fable has read this packet.
- `docs/factory/baseline/freeze/README.md` and `SIGNOFF.md` are untouched.
