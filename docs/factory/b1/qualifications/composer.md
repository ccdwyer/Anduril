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

## RPC wiring and S4 part 2

- The composer reads `factory.steering.getComposerState` and calls `send`, `confirm`, `withdraw`, `clarify` and
  `stop` (contract at `5e251d8ddd`). Each activity frame for the request refetches the composer state, because every
  steering change is a factory event; the composer's own calls refetch it too. There is no polling.
- A Send is final only when the server refuses it (`command_id_reused`, `future_revision`, `not_permitted`). A store
  error, a lost connection or no answer leaves it unsent, and it goes again under the same command id.
- **S4 part 2 (scoring prerequisite, done here).** An app-wide coordinator retries every Send with no receipt every
  5 seconds, whichever thread the PM is on. Sends with no receipt are kept in browser storage, so they go again after
  a reload or after the app is closed and reopened. A retry that gets no answer waits for the interval.
- Until the first composer state arrives, the stock composer cannot send ("Checking for a factory run"), so a Send
  cannot skip the receipt and hold on an active run's thread. If the query fails, the stock composer stays usable;
  the server-side guard is Steering's.
- A Send with no reply in 15 seconds is aborted, and only then may it go again, so one command never has two
  requests in flight.
- `target_kept_changing` is Blocked with Stop and Send again. Send again goes to the step's current attempt.
- If the first composer state has not arrived 10 seconds after the request is known, the stock composer becomes
  usable again instead of staying on "Checking". Activity frames refetch the state but do not restart that deadline.
  A late answer still switches to the factory composer.
- A Stop keeps its command id from the press until it is known delivered, so pressing Stop again while one is
  pending, unanswered or failed retries the same Stop. Only that Stop's own delivery frees the id, so a late
  timeout of an earlier call never brings back an id that was already delivered, and shows no error for it. A Stop
  with no reply in 15 seconds is aborted and reported as unanswered.
- A Send refused as `not_permitted` keeps its stored copy, so a session that may not steer never deletes a PM's Send
  from the browser. It goes again the next time the app loads in that browser.

## S5: what changed before Confirm

- **S5 (scoring prerequisite, done here).** A Send that needs confirmation lists the changes between the revision
  it was written against and the current one (`confirmation` on the composer receipt, Steering `2f92442c97`). Each
  change shows its text, its author and the time. The environment's own session reads as "the environment owner";
  any other author id is shown as it is. Changes the factory has no record of show as "and N other changes with no
  record".
- Confirm binds to `confirmation.currentRevision`, the revision whose changes are shown. If that moves before the
  click, the server refuses with `revision_moved` and the composer says so.

## Q10: messages outside steering

- A notice titled "Outside steering" sits above whichever composer is showing. It stays visible after the run ends
  and cannot be dismissed, because a message in it voids the request's scored trials and a gap voids the trials it overlaps: those of its request, or of every request when it is factory-wide (Fable, Q10 15:52 UTC, and 17:17, 17:24 and
  17:34 UTC). It is drawn from three lists on the composer state, from Steering's commits `a616d0b0d4` and
  `408a8909c3`:
  - "N messages went in without a receipt or hold": a person's stock Sends that committed while the request ran.
  - "N agent messages have no send on record": expected to be empty; an entry means the gate was bypassed.
  - "The check could not see N periods": each gap's period, "About {start} to {end}" or "Until about {end}", either
    across the factory or in a deleted thread of this request. The notice says the times are approximate to within a
    few seconds and that a gap is a limit of the check, not a fault in the run.
- Every time shows its date and seconds as the server recorded it, with no clock correction, so it matches the
  server's records and does not shift (Sol U1, U4).
- A message in another thread links to that thread; one in the viewed thread says so. A deleted thread is not
  linked.

## Q5(a): what the freeze banner says

- Under freeze the composer's banner reads "Factory frozen: a correction still reaches a turn that is open. One that
  needs a new turn is held during the freeze". It used to say every correction was delivered when the factory
  resumed. That was wrong for a steer into an open turn (Fable Q5(a), 00:49 UTC), and it promised a release on lift
  that is not wired yet (steering's Q5 wiring). Freeze and drain do not stop the factory accepting an otherwise valid
  Send.

## Q8: a Claude correction that missed its turn

- Steering's slice 2a (`2eb8858298`) offers a Claude target same-turn steering only once its live query is proven. A
  Claude steer that did not run in its turn is Blocked with one of three reasons, and the reason only moves forward.
- The composer row says what happened and never says "not sent", because the correction may still run (Fable Q8, 17:46
  and 18:08 UTC):
  - `queued_after_turn`: "Blocked: the agent's turn ended before it took this. It is still in the agent's queue and
    will probably run as new work. Stop the agent if that work should not go on".
  - `ran_after_turn`: "Blocked: it reached the agent after its turn ended, and the agent started acting on it as new work.
    Stop the agent if that work should not go on".
  - `session_ended_unrun`: "Blocked: the agent's session ended with this still queued, and it has not run".
- All three offer Stop only. Send again and Queue are not offered, because either could apply the correction twice. An
  ambiguous hold keeps Clarify and Withdraw in front, and that Withdraw acts on the hold.
- Fable allows one Send again after `session_ended_unrun`, as a new command linked to the old one. It waits for the
  server's `resendOf` link, and the row's copy does not offer it until then.

## Command ids: client side of Fable's 19:48 and 19:55 UTC rules

Fable made two checks scoring prerequisites (19:48 UTC): a malformed `commandId` is refused at receipt, and a repeat
of a `commandId` with different content is refused with a visible error, never treated as already received. At 19:55
UTC Fable put the first check in the contract schema: `^[A-Za-z0-9_:-]{1,128}$` on every steering input that takes a
command id, with no new refusal literal. Steering builds it; at `d9257eee5c` the schema still accepts any trimmed,
non-empty id. The composer's side, read at `d9257eee5c`:

- Every id the composer makes is a random UUID v4 (`randomUUID` in `apps/web/src/lib/utils.ts`): 36 characters of
  `[0-9a-f-]`, so it passes the 19:55 pattern. Send again and Queue make a new id. A retry of a Send reuses its
  id with the same content, and repeated Stop presses for a step reuse one id and payload until delivery is confirmed.
- A Send the server refuses as `command_id_reused` is shown as "Not sent: this correction conflicts with an earlier
  one", as long as no record with that id has reached the composer. A refused Stop shows "This conflicts with an
  earlier action". Confirm, Withdraw and Clarify have no such refusal reason in the contract.
- Gap: the composer matches the server's records to its Sends by id alone (`mergeSteeringRecords` in
  `steeringOutbox.ts`). If the server held a record for the same id with different content, the row would show that
  record as received and the refusal would be lost. The composer does not reuse an id with new content, so this was
  not reached here. Visible conflict handling on the composer side is still open.
- Sends reloaded from this browser's storage are not checked against the pattern when they load. Once the schema
  check lands, a corrupted stored id would fail on the client before it is sent, and the composer would retry it
  without showing an error. Only tampered or corrupted storage can produce one.

## Not done

Open, not scoring prerequisites unless a later ruling says so:

- Visible conflict handling for a reused `commandId` whose record reaches the composer (part of Fable's 19:48 UTC
  scoring prerequisite; see above).

- Escalate on a Blocked delivery (`factory.steering.escalate`, B1-13) is a scoring prerequisite (Fable, 06:16 UTC,
  restated 18:08 UTC). Steering builds the command; the composer adds the button and the escalated line with it.
  Until then a Blocked row offers Stop.
- Send again after `session_ended_unrun` (Q8), which waits for Steering's `resendOf`.
- Sends kept for retry live in one browser's storage. Another browser or device does not retry them.
- S17 (declined nit): a queued-run edit draft would share the viewed thread's recipient entry. The steering composer
  has no queued-run edit path today.
