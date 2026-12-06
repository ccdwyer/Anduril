# Sanitization review · what a second person checks

The plan requires a second person to confirm that no secret or customer data remains in the A-6 traces. The signatures are listed [below](#signature). This page names exactly what to review, so the reviewer does not have to find it. The author of this evidence cannot sign it.

Hashes are sha256 of the committed file, first 16 hex digits, at the commit that adds this page. A file with a different hash needs a new review.

**Reissued for item 1 (2026-12-06).** `54825e4f13` changed `fixtures.ts` from `9062b1808dfe4601` to `2ee9ce0e6ce8393d`, for the register's 240 s warning. In `write-silence`, the Longer than usual check moves from 120 s to 240 s and a new check at 120 s expects "waiting, reason unknown". In `delivery-edge-cases`, the expected state at 120 s changes from Longer than usual to "waiting, reason unknown". Every label in the changed lines already existed. Claude Fable 5.2 re-checked the new hash and signed it clean at 2026-12-06 19:53 UTC. The signature is recorded in the register amendment, as the 22:07 UTC signatures are recorded in the register. Items 2 to 12 are unchanged.

## Files to review

| #   | File                                                                                                                                                     | sha256             | Provenance                                      | Check                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | [`fixtures.ts`](../../../../scripts/factory/baseline/replay/fixtures.ts)                                                                                 | `2ee9ce0e6ce8393d` | Synthetic (A-6)                                 | Items 1, 2 and 5: every label and name is fabricated.                                                                             |
| 2   | [`captures/a8-long-edit.json`](../../../../scripts/factory/baseline/replay/captures/a8-long-edit.json)                                                   | `a33075f5319850da` | Live, Claude A-8 (integrated)                   | Items 1 to 4: structural fields only (`seq`, `t_ms`, `type`, `item_type`, `item_ref`, `item_status`, `text_length`, `streaming`). |
| 3   | [`captures/a8-codex-long-edit.json`](../../../../scripts/factory/baseline/replay/captures/a8-codex-long-edit.json)                                       | `045ec193acde16e3` | Live, Codex A-8 (new)                           | As #2.                                                                                                                            |
| 4   | [`captures/worker/dead-worker.json`](../../../../scripts/factory/baseline/replay/captures/worker/dead-worker.json)                                       | `0fff48a7209fefd9` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 5   | [`captures/worker/gui-interaction.json`](../../../../scripts/factory/baseline/replay/captures/worker/gui-interaction.json)                               | `aedbb8a5b6b18674` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 6   | [`captures/worker/hung-worker.json`](../../../../scripts/factory/baseline/replay/captures/worker/hung-worker.json)                                       | `88dbcd597a393e50` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 7   | [`captures/worker/public-workloads.json`](../../../../scripts/factory/baseline/replay/captures/worker/public-workloads.json)                             | `98738c782106a6b3` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 8   | [`captures/worker/quiet-build.json`](../../../../scripts/factory/baseline/replay/captures/worker/quiet-build.json)                                       | `7fb7d0159bb4e61a` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 9   | [`captures/worker/verify-build-loop.json`](../../../../scripts/factory/baseline/replay/captures/worker/verify-build-loop.json)                           | `25b206a000291f6f` | Live worker capture (new)                       | Items 1 to 4: labels only from `scenarios.ts`, `host` holds Node and OS versions only.                                            |
| 10  | [`captures/worker/superseded/public-workloads-v1.json`](../../../../scripts/factory/baseline/replay/captures/worker/superseded/public-workloads-v1.json) | `a531d6252f5ade60` | Live worker capture, superseded (new)           | As #4. Its `host` also names the platform.                                                                                        |
| 11  | [`harness/scenarios.ts`](../../../../scripts/factory/baseline/replay/harness/scenarios.ts)                                                               | `ca8e01e1eec90420` | Source of every worker label (new)              | Items 2 and 5: the labels are generic workload names.                                                                             |
| 12  | [`harness/prepare-workloads.sh`](../../../../scripts/factory/baseline/replay/harness/prepare-workloads.sh)                                               | `82a7d11841660597` | Public template pins and fabricated tests (new) | Items 2 and 5: only public package names, the fabricated bundle id and fabricated tests.                                          |

## What "clean" means here

For every file above, confirm all of these:

1. **No secret.** No token, key, password, cookie, sign-in code, pairing code or credential file content.
2. **No customer or employer data.** No customer name, employer project or repository name, ticket, host, account or bundle id other than the public templates' and the fabricated `dev.example.a10fixture`.
3. **No personal data.** No user name, home directory, machine name, email address or path. Live captures should hold only relative times, event kinds, fixed labels, counts, opaque ordinals and hashes.
4. **No process output.** Live worker captures should hold no compiler, test, install or lint output, only the labels written in [`scenarios.ts`](../../../../scripts/factory/baseline/replay/harness/scenarios.ts). A `failure_signature` is a truncated sha256 of a fabricated test's name and first failure line.
5. **Fabricated stays fabricated.** No label in the synthetic fixtures or the fabricated test files came from a real project.

The test `keeps only scenario labels and structural fields, no path or process output` in [`capture.test.ts`](../../../../scripts/factory/baseline/replay/harness/capture.test.ts) checks items 3 and 4 mechanically for the worker captures. It does not replace the human review.

## Not to review, never exported

These stayed on the capture machine, in the session scratch directory, and are deleted after the commit. They are listed so the reviewer knows they exist, not so they can be requested.

- The isolated runtimes' SQLite databases and server logs (A-8 Claude and Codex runs).
- The disposable workload copies, their install caches and their build output.
- Raw process output of every workload.

## Signature

One signer, Claude Fable 5.2, an AI model, as Chris's single delegate, with no independent second review. The
signatures are recorded in the register ([§ 9](../freeze/README.md#9-decisions-and-signatures)) and, for the
reissue, in the register amendment.

| Reviewer         | Date                 | Files (by #)                        | Result                                                                                                                                                                  |
| ---------------- | -------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Fable 5.2 | 2026-12-05 22:07 UTC | #1 to #12, #1 at `9062b1808dfe4601` | Clean. Limits: "no label came from a real project" cannot be proven from the files; the raw outputs that were never exported were not seen, nor their deletion checked. |
| Claude Fable 5.2 | 2026-12-06 19:53 UTC | #1 at `2ee9ce0e6ce8393d`            | Clean. The same limits apply.                                                                                                                                           |
