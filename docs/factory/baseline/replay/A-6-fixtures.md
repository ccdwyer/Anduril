# A-6 · Activity fixtures

Engineering plan ticket A-6. The fixtures live in [`scripts/factory/baseline/replay/fixtures.ts`](../../../../scripts/factory/baseline/replay/fixtures.ts) and replay through the A-7 player.

## Provenance

Every fixture is **synthetic**. Its events, labels and timings are fabricated to match the failure classes the roadmap describes. None is copied from a private trace. The live measurement for A-8 is kept apart in [A-8](A-8-live-silence.md) and is never mixed into these fixtures.

No authorized private-branch trace was available to this work. See [Missing evidence](README.md#missing-evidence).

## What a PM must see

Times count from each fixture's anchor. "Age" is the age of the last useful action, from corrected runner time. Check-ins alone never advance it.

| Fixture             | Class                                                                          | 15 s                                              | 30 s                                                   | 120 s                                                                                       |
| ------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `write-silence`     | Long in-phase "write" silence                                                  | Working · "write: began editing", 15 s ago        | Waiting, reason unknown · same action, 30 s ago        | Longer than usual, reason unknown · same action, 2 min ago                                  |
| `verify-build-loop` | 16-verify / 17-build cycle, compressed from a day to 160 s, 90 s step deadline | Working · latest verify failure, just now         | Working · latest build, just now                       | Appears stuck · step deadline breached and one failure signature repeated                   |
| `quiet-build`       | Legitimate quiet work                                                          | Waiting on Xcode link                             | Waiting on Xcode link                                  | Waiting on Xcode link · last action 2 min ago, still inside its 180 s warning               |
| `dead-worker`       | Dead worker                                                                    | Working · "install: build on simulator", 17 s ago | Contact lost · same last action                        | Contact lost · same last action, 2 min ago                                                  |
| `hung-worker`       | Live but hung worker                                                           | Waiting on test run                               | Waiting on test run                                    | Appears stuck · 60 s deadline breached, probe reports no progress, check-ins still arriving |
| `gui-interaction`   | Visible GUI interaction                                                        | Working · "gui: select Red", 3 s ago              | Working · "evidence: filters still selected", just now | Working · current GUI step, just now                                                        |

The 120-second row is the important one. At that point the write silence, the build loop and the hung worker each look different from healthy quiet work, and none of them looks like Working.

## Limits

- `verify-build-loop` compresses a cycle that spanned a day. Its 90 s deadline exists only to make the class testable. Real deadlines come from A-9 and are frozen by A-11.
- `gui-interaction` was fabricated without driving a GUI. No physical simulator or desktop session was used. A live GUI capture is still missing.
- The PM states and the thresholds that produce them (30 s quiet, 90 s cold-start warning, 2 s clock tolerance, three repeats of one failure signature) are **(new)** placeholders. A-11 freezes or replaces them.

## Sanitization review

The plan requires a second person to confirm that no secret or customer data remains. That review has **not happened**. Because every fixture is fabricated, the reviewer only needs to confirm that no label or name came from a real project.

| Reviewer    | Date | Result |
| ----------- | ---- | ------ |
| _(pending)_ |      |        |
