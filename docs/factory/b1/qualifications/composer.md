# B1 qualifications: steering composer

This file records rulings that decide how the B1 composer tickets (B1-7 to B1-17, composer side) may be qualified.
It does not change the signed register in [`baseline/freeze/README.md`](../../baseline/freeze/README.md). Each
ruling below goes into the register amendment that comes before B1 scoring. Steering and live-progress rulings are
in their own files in this folder.

## Composer placement and targets (2026-12-06)

**Ruling.** Claude Fable 5.2, an AI model, ruled as Chris's single delegate in T3 thread
`6c9c63c6-259e-4122-9fd4-a05cf3ea2f00`. There is no independent second reviewer.

- While a request has an active factory run, the factory composer takes the stock composer's place on the
  request's root and child threads. Otherwise the stock composer renders unchanged; a test covers both.
- Draft text carries over in both directions. Attachments stay in the stock draft, with a note.
- Text only, and the composer says so before the PM types.
- Every thread that can receive a correction is a named target, the root included. With several targets, the
  only default is the viewed child; otherwise the PM picks.
- Stop is always reachable. Queue appears only when the server reports next-turn delivery for the target.
  Claude targets show the limitation and offer Stop.

## S15 fix and its review (2026-12-06 07:36 UTC)

**Ruling.** Fable ruled option (b) from the builder's description, without reading the branch or Sol's findings.
One scoped Sol fix-and-confirm cycle on the S15 fix, then a local commit.

- S15: a recipient now stays with its thread's draft across a thread switch. Returning after the recipient's run
  ended shows the ended-target picker instead of re-pinning to the viewed child.
- S16, found in that round: Send clears the draft's recipient, so the next draft resolves its own.
- Sol (gpt-6.2-sol, medium) approved S15 and then S16. Both have a regression test that fails without the fix.

## Not done

Both items may stay out of the composer commit. **Both are scoring prerequisites.**

| Item                                                                                                                                                                                  | What scoring needs                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S4 part 2.** Retries of an unanswered Send pause while the composer is unmounted. They resume on remount or reconnect, and the server dedupes by command id.                        | Either retries continue outside the composer, or the unsent state is visible wherever the PM is. A pending Send has no receipt, and the gate allows zero lost instructions. |
| **S5.** The needs-confirmation view does not show what changed between the revision the Send was written against and the current one. Confirm is already bound to the revision shown. | The view shows the intervening changes (Q1). Steering carries the change description in the RPC contract; the composer displays it.                                         |

Also open, not scoring prerequisites unless a later ruling says so:

- The RPC connection is a seam: `useFactoryComposerConnection` returns null until it is wired to Steering's RPCs.
  The `target_kept_changing` blocked reason is adopted with that wiring.
- Escalation has no command yet. Claude targets cannot take an in-flight correction.
- S17 (declined nit): a queued-run edit draft would share the viewed thread's recipient entry. The steering composer
  has no queued-run edit path today.
