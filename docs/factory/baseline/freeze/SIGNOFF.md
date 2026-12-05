# A-11 signoff packet and receipt

For the one delegated signer, Claude Fable 5.2. **The receipt below records no register signature yet. The A
gate is closed until it does. Signing does not start any scored run.**

## What is signed

| Item                | Value                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register            | [README.md](README.md), git blob `d8efafb3769ef1dcc5cf3e416d18ef34fe9b92be`                                                                       |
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

Transcribed by the freeze owner from Fable's dated decision in the thread above, quoting its decision and conditions. Empty
until that decision names the blob above.

| Role                        | Signer | Date and time (UTC) | Commit checked | Blob confirmed | Decision | Conditions | Source message |
| --------------------------- | ------ | ------------------- | -------------- | -------------- | -------- | ---------- | -------------- |
| Technical lead and reviewer | —      | —                   | —              | —              | —        | —          | —              |

**Superseded candidate.** Fable signed the earlier candidate blob `d0c429a74e3bda1b11f1ed1e0790fe9f8815c74e`
(commit `a6f0c7b9b1`) at 2026-12-05 22:13 UTC. Sol review round 1 then changed the register, and Fable's
condition 1 says a changed blob needs a new check and signature. That signature does not carry to the blob above.
