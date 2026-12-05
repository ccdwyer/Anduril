# A-11 signoff packet

For the technical lead and the reviewer. **Nobody has signed. Signing does not open the A gate and does not
start any scored run.**

## What you sign

| Item                | Value                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Register            | [README.md](README.md), git blob `5a460640f976523140bac85de87b0e0c3203a83e`                                                      |
| Evidence read       | `factory/integration` at `fcc9555558`: runtime `a1dafda066` and `b96137d768`, replay `594c745aa2`, transfer `1198bbe29f`         |
| Engineering rulings | Claude Fable 5.2 under Chris's delegation, T3 thread `6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`: S3 (19:22 UTC) and A-11 (19:42 UTC) |
| Plan                | `software-factory-engineering-plan.md`, revision 2, sha256 `3593441330daa3ed…2b42e`                                              |

Check the binding before you sign: `git rev-parse <commit you reviewed>:docs/factory/baseline/freeze/README.md`
must print the blob above. A different blob means the register changed, and this packet must be reissued.

## When to sign

After these, in any order ([§ 11](README.md#11-outstanding-evidence)):

1. **The second-person A-6 sanitization review** is recorded. All six fixtures are fabricated, so it checks that
   no label came from a real project.
2. **Chris has seen the fixture deviation** (D9), which Fable accepted on engineering grounds.

Each of these changes the register, so the packet is reissued after them. So is any further Fable ruling.

The A evidence change from the replay builder (T3 thread "Factory Activity Replay Baselines",
`4c4c7fb1-91ab-4b9d-b399-47b7faf5aa33`) does not block signing. If it is integrated first, the register is
re-bound and the packet reissued before you sign. If it lands later, its live samples go into the D5 amendment,
which both of you sign before B1 scoring.

## What your signature covers

Fable approved each decision below with conditions; the register carries them. You confirm or send a change
back into the register before anyone signs.

| #   | Decision                                                                                             | Register                                                                       |
| --- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| D2  | The drills gate B1, 2 of 2 per drill per harness; a miss is a miss                                   | [§ 3.7](README.md#37-additional-drills)                                        |
| D3  | Closed list of five non-interruptible windows; none excluded until its bound is signed; re-anchoring | [§ 3.5](README.md#35-non-interruptible-tool-list)                              |
| D4  | Clock tolerance 2 s, cold start; an uncertain offset counts as unmeasured                            | [§ 3.2](README.md#32-action-age-and-clock-tolerance)                           |
| D5  | Cold-start warnings and deadlines, repeat count 3, and the adjustment rule                           | [§ 3.3](README.md#33-waits-warnings-deadlines-and-stuck)                       |
| D6  | Hang and quiet-wait definitions and suites, with Fable's four changes                                | [§ 3.4](README.md#34-controlled-detectable-hang-and-healthy-quiet-wait)        |
| D8  | Receipt clock, offset preflight and end check, hold escalation at 10 and 30 min                      | [§ 5](README.md#5-measurement-recipe), [§ 3.7](README.md#37-additional-drills) |

Also confirm that every ratified number and plan (new) item is carried unchanged in
[§ 1](README.md#1-target-register-ratified-numbers) and [§ 2](README.md#2-target-register-plan-new-items).

Not yours to sign: D1 and D9, decided by Fable; D7, the B1 duration, which is Chris's line.

## State at this version

- **A exit rows:** 5 met, 2 met by the accepted deviation once Chris has seen it, 3 open (sanitization, the
  preregistered deadlines, the A-11 signatures). See [§ 4](README.md#4-a-exit-reconciliation-gate-not-opened).
  The deadlines and A-11 rows close with your signatures.
- **Before B1 scoring:** the items in [§ 11](README.md#11-outstanding-evidence) block named scored runs, not B1
  start or the A gate.

## Signatures

| Role                | Name    | Date    | Commit reviewed | Blob confirmed | Decisions accepted | Changes requested |
| ------------------- | ------- | ------- | --------------- | -------------- | ------------------ | ----------------- |
| Technical lead      | Pending | Pending | Pending         | Pending        | Pending            | Pending           |
| Reviewer            | Pending | Pending | Pending         | Pending        | Pending            | Pending           |
| Chris (D7; D9 seen) | Pending | Pending | Pending         | Pending        | —                  | Pending           |
