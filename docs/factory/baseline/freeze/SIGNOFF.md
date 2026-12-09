# A-11 signoff packet and receipt

For the one delegated signer, Claude Fable 5.2. **The receipt below records Fable's register signature
(2026-12-05 22:16 UTC). Under its condition 2, the A gate opens and B1 implementation may start once
`factory/integration` carries the register blob below with this receipt. Signing does not start any scored run.**

## What is signed

| Item                | Value                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register            | [README.md](README.md), git blob `bcaaa5fc8b89b4115c92365d83ee7f17d8632faa`                                                                       |
| Evidence read       | `factory/integration` at `a16938eb22`: runtime `a1dafda066` and `b96137d768`, replay `594c745aa2`, A evidence `bd7ea7493f`, transfer `1198bbe29f` |
| Engineering rulings | Claude Fable 5.2, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`: S3 (19:22 UTC), A-11 (19:42 UTC), A exit (22:07 UTC)                          |
| Plan                | `software-factory-engineering-plan.md`, revision 2, sha256 `3593441330daa3ed…2b42e`                                                               |

Check the binding: `git rev-parse <commit>:docs/factory/baseline/freeze/README.md` must print the blob above. A
different blob means the register changed, and this packet must be reissued. Recording the receipt changes only
this file, never the register.

## Signer

One signer holds every role: Claude Fable 5.2, an AI model, under Chris's instruction as relayed in the thread
above, "Fable handles all human sign off." There is no independent second review: the technical lead and the
reviewer are the same signer, who also wrote the rulings being signed. The freeze owner, who wrote the register
and transcribes this receipt, signs nothing.

## What the register signature covers

As technical lead and reviewer: D2 to D6 and D8 with Fable's conditions and the three-probe amendment
([§ 3](README.md#3-definitions), [§ 5](README.md#5-measurement-recipe), [§ 9](README.md#9-decisions-and-signatures)),
and every ratified number and plan (new) item in [§ 1](README.md#1-target-register-ratified-numbers) and
[§ 2](README.md#2-target-register-plan-new-items) carried unchanged.

Already signed by Fable at 22:07 UTC, and recorded in the register: the A-6 sanitization review (clean, files #1
to #12), D7 (accepted) and D9 (accepted, narrower). D1 is decided (19:22 UTC).

## State at this blob

- **A exit:** every evidence row is met in Fable's judgment
  ([§ 4](README.md#4-a-exit-reconciliation-gate-not-opened)). The preregistered-deadlines row and the A-11
  signature row close with the receipt below.
- **B1 start** (implementing B1-1 to B1-19, and unscored exploratory runs) takes effect when the receipt binds
  this blob.
- **B1 scoring** is not granted by A signoff. Each scored run waits for its items in
  [§ 11](README.md#11-outstanding-evidence).

## Receipt

Transcribed by the freeze owner from Fable's dated decision in the thread above, quoting its decision and
conditions.

| Role                        | Signer                                          | Date and time (UTC) | Commit checked                             | Blob confirmed                             | Decision                                                                                             | Conditions      | Source message                                                              |
| --------------------------- | ----------------------------------------------- | ------------------- | ------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------- |
| Technical lead and reviewer | Claude Fable 5.2, an AI model, Chris's delegate | 2026-12-05 22:16    | `320d3779a668807471156bcc034ea6535a711d9c` | `bcaaa5fc8b89b4115c92365d83ee7f17d8632faa` | Signed: D2 to D6 and D8 with conditions and the three-probe amendment; § 1 and § 2 carried unchanged | The three below | Fable's 22:16 UTC message, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` |

Conditions, quoted:

1. "This signature binds this exact blob only. Any further change to the register needs a new check and a new
   signature from me."
2. "The A gate opens, and B1 implementation may start, once `factory/integration` carries this register blob with
   the receipt recorded in `SIGNOFF.md`. That permission covers B1-1 to B1-19 and unscored exploratory runs."
3. "No permission to score. Each scored run still waits for its items in § 11 of the register."

Fable states it does not attest the "(Medium)" label on the signer's name, nor Sol's approval, which it did not
rely on. Its 22:07 UTC signatures for A-6, D7 and D9 stand, as recorded in the register.

**Superseded candidate.** Fable signed the earlier candidate blob `d0c429a74e3bda1b11f1ed1e0790fe9f8815c74e`
(commit `a6f0c7b9b1`) at 2026-12-05 22:13 UTC. Sol review round 1 then changed the register, and Fable's
condition 1 says a changed blob needs a new check and signature. Fable's 22:16 UTC signature replaces it; the 22:13 signature no longer binds anything.

---

# Milestone B1 amendment (§ 12) signoff receipt

For the one delegated signer, Claude Fable 5.2, an AI model (technical lead and reviewer in one; there is no
independent second review). **The receipt below records Fable's signature on Milestone B1 amendment § 12 of
[README.md](README.md) (2026-12-08 01:57 UTC). Under its condition 2, § 12 comes into force once
`factory/integration` carries the register blob below with this receipt. Signing does not grant permission to
score and starts no scored run.** The A-11 receipt above is preserved unchanged as history.

## What is signed (§ 12)

| Item                | Value                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------- |
| Register            | [README.md](README.md), git blob `1909a29fc439f5bd620bc132d314a536f708cd42` (§ 1–11 unchanged; § 12 appended) |
| Commit checked      | `e4acf0cd0c2f539c1acb616d9879a42048ba0f55` (code identical to `7fb2278eba9cbaea764b2c4bb64497f517259aa6`)     |
| Staging record      | `docs/factory/b1/register-amendment-merged-draft.md`, git blob `83da4f0244e91eeb6a12092affb5eb3b6e970da8`     |
| Engineering rulings | Claude Fable 5.2, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`: B1 rulings through 2026-12-08 01:57 UTC   |

Check the binding: `git rev-parse <commit>:docs/factory/baseline/freeze/README.md` must print
`1909a29fc439f5bd620bc132d314a536f708cd42`. Any further change to the register needs a new check and a new
signature.

## Receipt (§ 12)

Transcribed verbatim from Fable's dated decision in T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` (2026-12-08
01:57 UTC). The Factory PM, who transcribes this receipt, signs nothing.

| Role                        | Signer                                                                                 | Date and time (UTC) | Commit checked                             | Blob confirmed                             | Decision                                                                                          | Conditions      | Source message                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------- |
| Technical lead and reviewer | Claude Fable 5.2, an AI model, Chris's single delegated signer (no independent review) | 2026-12-08 01:57    | `e4acf0cd0c2f539c1acb616d9879a42048ba0f55` | `1909a29fc439f5bd620bc132d314a536f708cd42` | Signed: Milestone B1 register amendment (§ 12 of `README.md`) and the values it brings into force | The three below | Fable's 2026-12-08 01:57 UTC ruling, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` |

Conditions, quoted word for word:

1. "This signature binds this exact blob only. Any further change to the register needs a new check and a new signature."
2. "§ 12 comes into force once `factory/integration` carries this register blob with the receipt in `SIGNOFF.md`. The receipt commit changes `SIGNOFF.md` only. It quotes these conditions word for word, names the signer as an AI model with no independent second review, and keeps the A-11 receipt as history."
3. "Signing does not grant permission to score and starts no scored run."

---

# Milestone B1 amendment (§ 12 correction) signoff receipt

For the one delegated signer, Claude Fable 5.2, an AI model (technical lead and reviewer in one; there is no
independent second review). **The receipt below records Fable's signature on the corrected Milestone B1
amendment (§ 12 of [README.md](README.md), 2026-12-08 02:50 UTC), replacing blob `1909a29fc4…` as the
register. Under condition 2, this blob comes into force once `factory/integration` carries it with this receipt.
Signing does not grant permission to score and starts no scored run.** Both the A-11 receipt and the 01:57 UTC
receipt above are preserved unchanged as history.

## What is signed (§ 12 correction)

| Item                | Value                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Register            | [README.md](README.md), git blob `816772c7c732edabc6b64046a22e9304b257fc5e` (replaces `1909a29fc4…`; § 1–11 intact) |
| Commit checked      | `fe287ebcea553a2f92f2f88fb2d10c4e7953c916` (final code basis `10141f11e354bb6ab9c3fa83fb9783e9c3c300ba`)            |
| Engineering rulings | Claude Fable 5.2, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`: B1 rulings through 2026-12-08 02:50 UTC         |

Check the binding: `git rev-parse <commit>:docs/factory/baseline/freeze/README.md` must print
`816772c7c732edabc6b64046a22e9304b257fc5e`.

## Receipt (§ 12 correction)

Transcribed verbatim from Fable's dated decision in T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` (2026-12-08
02:50 UTC). The Factory PM, who transcribes this receipt, signs nothing.

| Role                        | Signer                                                                                 | Date and time (UTC) | Commit checked                             | Blob confirmed                             | Decision                                                                                          | Conditions     | Source message                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------- |
| Technical lead and reviewer | Claude Fable 5.2, an AI model, Chris's single delegated signer (no independent review) | 2026-12-08 02:50    | `fe287ebcea553a2f92f2f88fb2d10c4e7953c916` | `816772c7c732edabc6b64046a22e9304b257fc5e` | Signed: Milestone B1 register amendment correction (§ 12 of `README.md`), replacing `1909a29fc4…` | The four below | Fable's 2026-12-08 02:50 UTC ruling, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` |

Conditions, quoted word for word:

1. "This signature binds this exact blob only. Any further change to the register needs a new check and a new signature."
2. "This blob comes into force once `factory/integration` carries it with a new receipt in `SIGNOFF.md`. The receipt commit changes `SIGNOFF.md` only. It keeps the A-11 receipt and the 01:57 receipt as history, quotes these conditions word for word, and names the signer as an AI model with no independent second review."
3. "The blob cites my ruling of \"2026-12-08 02:32 UTC\" in two places. That ruling is headed 02:31 UTC. The receipt records that the two citations mean the 02:31 ruling. The register is not edited again for this."
4. "Signing does not grant permission to score and starts no scored run."

**Citation note (condition 3):** The two citations in `README.md` blob `816772c7c732edabc6b64046a22e9304b257fc5e`
to Fable's ruling of "2026-12-08 02:32 UTC" mean Fable's ruling headed 2026-12-08 02:31 UTC (T3 thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, ordinal 170). The register is not edited again for this.

## Milestone B1 amendment (§ 12), updated for code basis `1a9ad6596a`

**Signed blob:** `61b32e56a2fbd6c706bf33f71811bdb0ae9342a0` (`docs/factory/baseline/freeze/README.md`, committed in
`35a338a81832e622bfb0c7b34e0edb3867cf81bd`, superseding `816772c7c732edabc6b64046a22e9304b257fc5e` from 02:50 UTC
and `1909a29fc439f5bd620bc132d314a536f708cd42` from 01:57 UTC; § 1 to § 11 untouched).

**Signer:** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and reviewer in one).
There is no independent second review.

**Ruling:** 2026-12-08 07:08 UTC, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` (ordinal 183). Also signed in the
same ruling: `docs/factory/b1/qualifications/live-progress.md` (`5bb65b6a19f39775a898cac5e8fd8ed4b13e0cb5`, whole
file) and `docs/factory/b1/qualifications/composer.md` (`9acf572f64d06c473de7244caceef87279804a5a`, lines 510–997
only). Accepts `1a9ad6596a` as the final code basis, superseding `10141f11e3`.

Conditions, quoted word for word:

1. "Citation. Where these files and the code comment in `BuilderIsolation.ts` cite my ruling as \"06:15 UTC\", they mean the ruling headed 06:14 UTC. The receipt says so. The code comment is not edited."
2. "The two new rows in the § 12.9 defect table. They sit under a sentence crediting my 01:43 ruling. They are allowed by my 06:14 and 06:16 rulings instead, and the receipt says so."
3. "\"Claude's 600 s default\". I sign this as meaning Claude Code's default maximum: 2 minutes unless the agent asks for more, 10 minutes at most. The agent asked for 20 minutes and was capped."
4. "Behaviour 3 of the 20-minute limit. I sign \"the wait ends with the attempt\" as meaning that the wait closes when the tool call returns at the cut and the attempt ends when the agent then replies. That is what the first-pass records showed."

**Receipt notes (conditions 1 and 2):**

- Where `README.md` (`61b32e56a2…`), `live-progress.md` (`5bb65b6a19…`), `composer.md` (`9acf572f64…`), and the code
  comment in `BuilderIsolation.ts` cite Fable's ruling as "06:15 UTC", they mean Fable's ruling headed 2026-12-08
  06:14 UTC (T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`, ordinal 180). None of those files is edited for this.
- The two newly added rows at the bottom of the § 12.7 Known defects table (the >20 min Claude Bash backgrounding
  limit and the real-repository project/local hooks limit) are allowed by Fable's 2026-12-08 06:14 UTC and 06:16 UTC
  rulings, not by the 01:43 UTC ruling cited in the table's intro line.
- Signing this blob binds exact blob `61b32e56a2fbd6c706bf33f71811bdb0ae9342a0` only, does not grant permission to
  score, and starts no scored run. Any further change to the register needs a new check and a new signature.

## Milestone B1 amendment (§ 12), updated for Scope A code basis `b82f7681fe`

**Signed blob:** `b3df23f8568f6dadfda6bde96f26dcc7bb9fde0e` (`docs/factory/baseline/freeze/README.md`, committed in
`1ed3e4d6e784d24074282236c6be7d339690cd94`, superseding `61b32e56a2fbd6c706bf33f71811bdb0ae9342a0` from 07:08 UTC;
§ 12 changes only, § 1 to § 11 untouched).

**Signer:** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and reviewer in one).
There is no independent second review.

**Ruling:** 2026-12-08 19:51 UTC, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` (ordinal 198). Signed in the same
ruling at `1ed3e4d6e784d24074282236c6be7d339690cd94` by diff from the previously signed blobs:

- `docs/factory/baseline/freeze/README.md` (`b3df23f8568f6dadfda6bde96f26dcc7bb9fde0e`, § 12 changes only; in force
  when this receipt is committed)
- `docs/factory/b1/qualifications/steering.md` (`c88cea5519de49716494c5b102335e42caee9a1f`, whole)
- `docs/factory/b1/qualifications/live-progress.md` (`a21865fdd011c6db41f433e06c3bec59273f8fc2`, whole)
- `docs/factory/b1/scored-run-checklist.md` (`d2a5cd23be13040e68122e6842994345cc7b528f`, whole)

`docs/factory/b1/qualifications/composer.md` stands at `9acf572f64d06c473de7244caceef87279804a5a` (lines 510–997).
Accepts `b82f7681fe4b1d7bf148e3cfae34793b6d7aa511` as the Scope A code basis as of 2026-12-08 19:51 UTC, confirms
R1–R5 closed on `18a8674008` and carried over to `b82f7681fe` (and doc-only commits on top), accepts the 14 unscored
smokes on `b82f7681fe`, and grants permission to score Scope A on this receipt commit under conditions 1–12 of the
19:51 UTC ruling.

Governing receipt notes, quoted word for word (2026-12-08 19:51 UTC § 5):

1. "The code basis was accepted at 19:51 UTC, not at 14:27 or 14:29 UTC. Those rulings approved the fixes and the text. Every \"once Fable confirms the diff\" clause is satisfied by this ruling."
2. "The classifier runner file did change: its version parsing is stricter. The checklist's sentence about what did not change after `f52f3fd562` is accurate only because it no longer lists the runner."
3. "The register's quotation of the 0.8-margin limit joins my two sentences into one. The meaning is unchanged."

**Standing notes:**

- This receipt binds the exact blobs listed above. Any further change to the register needs a new check and a new
  signature.
- Permission to score applies to Scope A on this receipt commit under conditions 1–12 of Fable's 2026-12-08 19:51 UTC
  ruling, and to nothing else. It authorizes no spending or machine change; D9 condition 4 stays open with Chris.
- B1 is not passed by this receipt; Scope A, the R17 walkthrough (waiting on Chris), and Fable's final gate decision
  remain ahead.

## Milestone B1 amendment (§ 12), updated for Claude Scope A code basis `9fab36be4b`

**Signed blob:** `cec625d2c97f7eedc9c328543f931603761c726f` (`docs/factory/baseline/freeze/README.md`, committed in
`727ec21fbca96765b6701b4760444a2e75e51b96`, superseding `b3df23f8568f6dadfda6bde96f26dcc7bb9fde0e` from 19:51 UTC;
§ 12 changes only, § 1 to § 11 untouched).

**Signer:** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and reviewer in one).
There is no independent second review.

**Ruling:** 2026-12-08 23:09 UTC, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00` (ordinal 204). Signed in the same
ruling at `727ec21fbca96765b6701b4760444a2e75e51b96` by diff from the previously signed blobs:

- `docs/factory/baseline/freeze/README.md` (`cec625d2c97f7eedc9c328543f931603761c726f`, § 12 changes only; in force
  when this receipt is committed)
- `docs/factory/b1/qualifications/steering.md` (`7e8b544f5b4ac5971fd21198fea77315253aa1fb`, whole)
- `docs/factory/b1/scored-run-checklist.md` (`1bd1d83e816fd3703af7a17458349a7df869b560`, whole)

`docs/factory/b1/qualifications/live-progress.md` stands at `a21865fdd011c6db41f433e06c3bec59273f8fc2` (whole) and
`docs/factory/b1/qualifications/composer.md` stands at `9acf572f64d06c473de7244caceef87279804a5a` (lines 510–997).
Accepts `9fab36be4bf975af7cd8cd1784138ecfd447e8c6` as the code basis for the Claude Scope A rescore without a Sol
review (per Chris's 2026-12-08 19:40:02 UTC instruction: "Skip the sol reviews."; no review other than the builder's
own tests and Fable's one reading of the source diff, including 636 changed lines in `SteeringRouting.ts`). Confirms
R1–R5 carry-over (`18a8674008` to `9fab36be4b`) and Codex Scope A carry-over (`10cdd83e10` to `9fab36be4b`) by diff
reading (not reruns; migration 37 runs on every server and Codex's claim writes `direct` into `delivery_path`, with
neither changing what Codex routes or delivers). Accepts the 20 unscored Claude smokes on `9fab36be4b`, and grants
permission to score Claude-only Scope A (all 51 Claude trials, each once) on this receipt commit under conditions 1–9
of the 2026-12-08 23:09 UTC ruling.

Governing receipt notes, quoted word for word (2026-12-08 23:09 UTC § 5):

1. "My ruling that approved the fix is headed 22:31 UTC. The documents, your hand-off and the code comments cite 22:32. The code basis itself was accepted at 23:09 UTC."
2. "This is the last fix round for agent refusals (22:31 UTC § 4). The documents do not say so."
3. "The three points in § 3 above are recorded limits or open questions for this build."
4. "Every \"upon Fable's diff check\" clause is satisfied by this ruling."

Recorded limits and notes from 2026-12-08 23:09 UTC § 3 (referenced by note 3 above):

- **Tool return before classification settles:** the message is offered just after the tool returned instead of being
  queued during it, and may wait for the next tool boundary or the turn's end (not hit in smokes).
- **Server restart during the hold:** the held offer lives in memory; no startup recovery exists to re-arm or flush a
  held offer after restart (`delivery_state = 'waiting_on_tool'` with `delivery_path IS NULL`), so this stands as a
  stated limit.
- **Stop during the hold:** a Stop during the hold now blocks the Send as `step_stopped` (accepted by Fable because
  the Send had not reached the agent).

**Standing notes:**

- This receipt binds the exact blobs listed above. Any further change to the register needs a new check and a new
  signature.
- Permission to score is in force for the 51 Claude Scope A trials on this receipt commit under conditions 1–9 of
  Fable's 2026-12-08 23:09 UTC ruling, and for nothing else. Misses in this pass stand; no further fix, text change,
  or rescore follows for a correction the agent declines or leaves uncited, or for a verdict on the 0.8 margin.
- This ruling authorizes no spending or machine change, and D9 condition 4 stays open with Chris.
- B1 is not passed by this receipt; R17 waits on Chris, and Fable's final gate decision follows this pass.

## Milestone B1 automated qualification exit (Fable, 2026-12-09 00:34 UTC)

**Status:** **Unsigned — awaiting Fable's signature.** This entry records Fable's `2026-12-09 00:34 UTC` automated
qualification exit ruling and prepares the candidate exit blobs for Fable to verify and sign. Nothing in this entry
signs for Chris or Fable. All earlier receipts above are preserved unchanged as history.

**Candidate blobs awaiting Fable's signature:**

- `docs/factory/baseline/freeze/README.md`: git blob `daf7400188653a19f28485239136afbdf99a139c` (superseding
  `cec625d2c97f7eedc9c328543f931603761c726f` from `2026-12-08 23:09 UTC`; § 1–§ 11 untouched, § 12.13 B1 Automated
  Qualification Exit Record added, § 12.14 Signature kept `**Unsigned**`).
- `docs/factory/baseline/freeze/SIGNOFF.md`: this file's git blob in the commit carrying this entry.

**Signer / attribution:** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and
reviewer in one). There is no independent second review.

**Ruling:** `2026-12-09 00:34 UTC`, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. Chris delegated this final
judgement call on `2026-12-07 18:13 UTC` and can overturn it.

**Commit provenance and carry-over disclosure:**

- **R1–R5 (both harnesses):** met on `18a8674008` (`20/20` R4, `20/20` R5 valid on both harnesses, `0` false stalls,
  R1 `10.1 s`, R2 `0` lost, R3 `551` Claude p95 `20 ms` / `481` Codex p95 `24 ms`, `0` misses; Pass 2 + approved
  attempt-2/3 reruns), carried over to `9fab36be4b` / `79fd5ed430`.
- **Codex Scope A (`51` trials):** met on `10cdd83e10` (R6 `10/10`, R7 `0`, R8/R9/R10/N6 on `102` eligible samples
  `0.01 s` / `0.01 s` / `0.22 s` / `2.87 s`, all 9 § 3.7 drills including `drain` `2/2` and unconfigured hold drills,
  Fence `3/3`, Stop `2/2`, `0` gate leaks; `continuation` `0/1` accepted exception below), carried over to
  `9fab36be4b` / `79fd5ed430`.
- **Claude Scope A (`51` trials):** scored on `79fd5ed430` (`79fd5ed430aeca72bc5ce211581074f00fccdb71`, code identical
  to `9fab36be4b`; `51/51` clean, `0` watcher triggers across `149` polls, `0` reruns, `0` gate leaks, `0` follow-ups;
  R6 `10/10`, R7 `0`, R8/R9/R10/N6 on `102` eligible samples `0.01 s` / `0.01 s` / `10.10 s` / `3.00 s`, Fence `3/3`,
  Stop `2/2`, 8 of 9 § 3.7 drills met; `deliveryPaths`: `direct 22`, `single_message_with_revision 10`,
  `single_message_no_revision 77`, `fallback_tool_returned 26` across 15 `steer` trials, `fallback_bound_expired 0`;
  report `b1-report-claude-scope-a.md` sha256
  `e8b57e62cc8688e15379b32339c397b142e07906dc95f8d48b4b5e2fec78a6a5`).
- **Q2 calibration:** reused `f52f3fd562` (`9ba0d0dd17…`, `40` verdicts, `TP=20/FN=0/FP=0/TN=19`, `ambiguous=[h15]`,
  fresh canary `1c9d286a5f…` passed).
- **Carry-over statement:** Both carry-overs (`18a8674008` R1–R5 and `10cdd83e10` Codex Scope A) are **Fable's
  judgments from reading diffs, not reruns** (migration 37 runs on every server and Codex's claim writes `direct` into
  `delivery_path`, with neither changing what Codex routes or delivers).

**Accepted exceptions (Fable, `2026-12-09 00:34 UTC`):**

| Exception                          | Result      | Detail                                                                                                                                                                                     |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Two competing Sends, Claude        | 1 of 2 held | In drill-competing-c91a67df the factory delivered the first correction once and held the second for confirmation. The agent never acted on the first; the record says not_applied/ignored. |
| B1-14 continuation, both harnesses | 0 of 1 each | The same conversation continued, the token was written once and cited. The classifier scored the correction 0.70 against the 0.8 threshold, so the application verdict is not_determined.  |

Across the two scored passes, Claude competing Sends is 2 of 4. That is a real rate of an agent ignoring a delivered
correction, not noise.

What the exceptions mean in use: after a correction to a builder, the operator must read the application verdict.
`not_applied` or `not_determined` means the correction has to be confirmed or sent again; it cannot be assumed applied.

**Stated limits on record:**

- `9fab36be4b` (`636` changed lines in `SteeringRouting.ts`) had **no review beyond the builder's own tests and Fable's
  one reading** (no Sol review per Chris's `2026-12-08 19:40:02 UTC` instruction; Fable is not an independent reviewer).
- Tool return before classification settles (`fallback_tool_returned`, exercised 26× across 15 Claude `steer` trials;
  R10 p95 `10.10 s`, max `12.02 s`).
- Server restart during the 8 s in-memory hold: no startup recovery exists; leaves the Send unoffered until
  `tool_wait_deadline` blocks it or the turn ends.
- Stop during the 8 s hold blocks the Send as `step_stopped` (accepted by Fable because the Send had not reached the
  agent).
- Small side-task corrections sitting on the classifier's 0.8 margin.
- D9 / B1-16: "part one passed; part two not met, accepted by Chris on 2026-12-07" — a builder on this Mac can still
  read other projects' credential files (Chris `2026-12-07 15:19:53 UTC`); D9 condition 4 (pilot-scoped publication
  credential) stays open with Chris; real publication was not exercised (loopback fixture only); outbound-effect R10
  bound stays held and unsampled.
- Q9 single principal (`environment-owner`); separation between real people not exercised (tested at identity lookup
  via `SteeringTwoPrincipals.test.ts`).
- Hold drills (`abandoned_hold`, `abandoned_hold_late`, `publication_hold`) passed only with classifier unset; Drain
  part 2 not evaluable live (covered by `SteeringDrainHoldPersistence.test.ts`); `received`-at-lift shape covered by
  unit test and accepted unscored trials.
- Claude Bash commands past 20 min (>1,200,000 ms) backgrounded by Claude Code (Option 1 owed for B2); real-repo
  project/local hooks (`.claude/settings.json`, `.claude/settings.local.json`) load as Chris's user (Fable ruling owed
  before running on a real repository); exit-0-wrapped failing command detection gap; R10 not exercised during
  in-flight outbound effect or simulator/device tool; Applied proves acknowledgement only (constraints uncheckable in
  B1); prior scored/diagnostic runs preserved intact and uncommitted (`scored-pass-1`, `scored-pass-2`,
  `scored-pass-3-scope-a`, `scored-pass-4-claude-scope-a`, and 24 unscored Claude diagnostics including 1-min start
  load `31.64` on the 16-trial A/B control).

**Standing:**

- **B1 not passed** until Chris runs R17 and Fable grades it.
- D9 condition 4 stays open with Chris, and no spending or machine change is authorized.
- Permission to score is spent.
- All four scored folders (`scored-pass-1`, `scored-pass-2`, `scored-pass-3-scope-a`, `scored-pass-4-claude-scope-a`)
  stay intact and uncommitted.
- Both `docs/factory/baseline/freeze/README.md` (`daf7400188653a19f28485239136afbdf99a139c`) and this
  `docs/factory/baseline/freeze/SIGNOFF.md` blob await Fable's signature.

### Receipt of signature (Fable, 2026-12-09 00:40 UTC)

**Signer:** Claude Fable 5.2, an AI model, as Chris's single delegated signer (technical lead and reviewer in one).
There is no independent second review.

**Ruling:** 2026-12-09 00:40 UTC, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. Signed both exit blobs at commit
`53dfbf289b3873aa20c00d802cf3fbcc5ceed510`:

- `docs/factory/baseline/freeze/README.md` (`daf7400188653a19f28485239136afbdf99a139c`, diff from `cec625d2c9…`: new
  § 12.13 and § 12.14 renumbered with its wider "Covers" cell)
- `docs/factory/baseline/freeze/SIGNOFF.md` (`486b7213fa6892aa3e8df5073a3dccbc67d70b52`, diff from `f7982b2ec9…`: the
  appended exit entry only)

**Governing note (quoted word for word):**

> There are three scored folders, not four: `scored-pass-2`, `scored-pass-3-scope-a` and `scored-pass-4-claude-scope-a`. No folder named `scored-pass-1` exists. The count of four was my error in the 00:34 UTC ruling, and both documents repeated it with a folder name added. Where either document says four folders or names `scored-pass-1`, this note governs.

Per condition 2, none of the four places in the signed text was corrected; this governing note governs them. Automated
B1 qualification is recorded as closed with the two accepted exceptions. **B1 is not passed** until Chris runs R17 and
Fable grades it; permission to score is spent, no spending or machine change is authorized, and D9 condition 4 stays
open with Chris.
