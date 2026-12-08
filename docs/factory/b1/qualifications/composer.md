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
  that was not wired yet at the time; Steering's Q5 wiring now releases on lift (see Q5(b)). Freeze and drain do not stop the factory accepting an otherwise valid
  Send.

## Q5(b): the mode's reason, frozen corrections and an unfinished lift

Fable Q5(b) (18:08 UTC) and the lift ruling (06:08 UTC, condition 1), on Steering's B1-18 contract `858fdba618`
(`controlReason`, `controlSetAtMs`, `liftIncomplete`, and the receipt's `frozen` and `holdFrozen`). The composer's side:

- **The mode in force.** Under freeze or drain the banner adds "Since {date and time}: {reason}", from the latest
  mode change. Under `open` nothing is shown; a lift is visible as the activity panel's `control.changed` row, so
  there is no "lifted at" line (agreed with Steering). Drain never holds a Send (Steering): its banner, "Factory
  draining: corrections are received; no new requests start", never speaks of a lift, and a code comment that said
  delivery waits for a lift under drain is corrected.
- **Frozen corrections.** A Send the freeze holds (it needs a new turn: not yet routed, or carried to a continuation
  not yet started) reads "Held by the freeze: it goes to the agent when the freeze lifts". A steer into an open turn
  is never frozen.
- **Publishing held by the freeze.** When a verdict would release a Send's publication hold but the freeze keeps it,
  the server leaves the hold pending with the verdict stored, so "Publishing is held while the factory checks whether
  this changes the plan" becomes "The factory has checked this; publishing stays held until the freeze lifts" (Sol
  S1). The verdict itself is not in the composer state, so the line does not say which it was.
- A frozen continuation does not also say it "continued in a new turn" (Sol S3).
- **Unfinished lift.** While `liftIncomplete` is set (never under freeze; under open or drain), every thread of the
  request shows "Lift not finished; the factory keeps retrying", with either composer, and, when not 0, "{n}
  correction(s) are still held by the freeze" and "{n} continuation(s) have not started yet". Both counts can be 0
  (another request's held work, a later lift step, or the moment before a retry), so the first line stands alone.
  There is no action: the server retries the lift about every 10 seconds. Finishing a lift appends no factory event,
  so while one is owed the composer state is fetched again every 10 seconds, and the notice clears (Sol S2). A
  request with no factory steps shows no notice, since the server reports an owed lift for any request (Sol S4).
- `setControl` is server and driver only; the composer has no control for it.
- Tests: the view test covers the banner's reason and time under freeze and drain and none under open, the frozen
  line (without "continued" on a frozen continuation) and the checked-and-held publishing line on a pending hold;
  the notice test covers the counts, their plurals, the 0-and-0 line, no notice when none is owed and none on a
  request with no factory steps; the hook test polls while a lift is owed and stops once it clears; the ChatView test
  shows the notice under drain with the stock composer; the connection test maps the new fields.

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
- `queued_after_turn` and `ran_after_turn` offer Stop only. Send again and Queue are not offered, because either
  could apply the correction twice. An ambiguous hold keeps Clarify and Withdraw in front, and that Withdraw acts on
  the hold.
- `session_ended_unrun` offers Stop and Send again, not Queue (Fable 18:08 UTC: one re-send, linked to the old
  command). The copy does not add "You can send it again": the button says so, and the sentence would be wrong once
  the row has been sent again.

### Slice 2b: Send again linked to the Blocked command

- Steering's slice 2b (`df77211b46`) links a re-send to the Blocked command it replaces through `resendOf`, and the
  server allows one re-send per command. The composer sets `resendOf` on every Send again and on every Queue from a
  Blocked row (`buildSteeringResend` in `steeringComposer.logic.ts`).
- The new row reads "Sent again for an earlier correction" once it has a receipt. The old row reads "Sent again.
  The new one: {status}" once the new row has a receipt, "Sending it again. The new one: {status}" before that, and
  "It was already sent again" when the server refused with `resend_exists`. It offers neither Send again nor Queue. The new row is found across the whole outbox,
  so it still counts after it closes. A re-send the server refused does not count, except `resend_exists`; one still
  sending does (`findSteeringResend` in `steeringOutbox.ts`).
- Only the correction's author is offered Send again or Queue on it, as the server requires.
- When the old command still reached the agent after it was sent again, the server sets `duplicateAtMs` once. The
  old row then adds "It also reached the agent at {time}, after it was sent again, so the agent may act on it twice",
  whatever its state, and stays listed even after its check passes.
- The three refusals of a re-send are final and shown, never retried: "Not sent: the earlier correction is no longer
  blocked" (`resend_not_blocked`), "Not sent: the earlier correction may still run, so it can't be sent again"
  (`resend_not_allowed`), and "Not sent: the earlier correction was already sent again" (`resend_exists`).
- Review: Sol (gpt-6.2-sol, medium), 3 rounds. Fixed: B1 (a refused re-send counted as the replacement), B2 (the
  duplicate warning left the list once the check passed), B3 (Send again and Queue offered on another author's
  correction). C1 (rows called a re-send sent before its receipt) was fixed with Sol's suggested change after the
  3-round budget was spent, and committed under Fable's 20:41 UTC ruling without a confirm round. B4, a nit declined
  then, was fixed in a follow-up: `target_kept_changing` now reads "Blocked, not sent: the step kept restarting" and
  leaves Send again to the button, which is gone once the correction has been sent again.

## Q4: what Applied means

Fable ruled at 20:45 UTC that, in B1, Applied proves only that the agent named the command ("Acting on <id>") and
broke no checkable constraint. Every constraint is `uncheckable` for now, so Applied is an acknowledgement, not proof
the correction was carried out, and wherever the PM reads Applied it says so. Steering's contract `f524756186` adds
the `not_determined` cause, and its server slice `de06437337` decides Applied at the end of the agent's turn. The
composer's side:

- An Applied row reads "Applied: the agent said it is acting on this. That acknowledges it; it does not prove the
  work was done". "Applied and verified" and "Applied, but its check failed" are unchanged: they report a check.
- `not_determined` reads "Not determined: the factory could not see all of the agent's work after this reached it".
  It never says the agent ignored the correction. Where the scan was blind (`blind_source`) stays on the server.
- `revision_not_delivered` (Fable 05:14 UTC; Steering `fc70d562e7`, Q4 slice 4b): a material correction whose changed
  plan never reached the agent before its turn closed. It never reads as Ignored and has no blind-source variant.
  Since Fable 2026-12-07 22:19 UTC it reads "Not confirmed: your correction reached the agent, which may already have
  acted on it, but the changed plan did not reach it before its turn ended. Check the agent's work before you send it
  again." The earlier "Not applied: …" wording read as though the agent never got the correction, so a person might
  resend it and have the work done twice. The stored outcome stays `not_applied` with cause `revision_not_delivered`.
  The text claims the correction arrived only when its receipt says `delivered`; otherwise it reads "Not confirmed:
  the changed plan did not reach the agent before its turn ended. Check the agent's work before you send it again."
- The composer shows only what the person wrote, never the fixed "Acting on <id>" line the server adds to the
  delivered steer. Until the turn ends the row reads "Delivered to the agent".
- One browser test covers these labels.

## Withdrawn too late, and a hand-off that did not complete (Fable 2026-12-07 23:40, 2026-12-08 00:44 UTC)

- **A withdrawal after delivery (R3-4, conditions 2 and 5).** Since Steering's Option A (`6551627fa1`), a Send that
  reached the agent keeps its delivered state when it is withdrawn, whichever the server records first. Its holds are
  withdrawn and its receipt sets `withdrawnTooLate`. This changes what every post-delivery withdrawal shows, not only
  a continuation's: before, such a Send read "Withdrawn" and left the list.
  - Its row keeps its delivery headline (for example "Delivered to the agent") and adds "Withdrawn too late: the agent
    had already received it". The line has no closing full stop, like the other single-clause lines on a row.
  - Example: a Send held on an ambiguous verdict, delivered into an open turn and then withdrawn. It reads "Delivered
    to the agent" with the line above. Its hold is withdrawn, so the "Publishing held" line and the Clarify and
    Withdraw actions are gone.
  - It stays in the composer's list whatever happens next, even once its check passes, so the person sees that the
    agent had it.
  - The 11 catalogs carry the line. Steering wrote the first translations; the Composer aligned zh (智能体 for
    "agent", as elsewhere in the composer) and ru (the correction as "его").
  - Known limit, on Steering's side: until Steering's R5-1 fix lands, a Send withdrawn while it waits for
    confirmation can still read "Needs you" with Confirm. The composer does not hide Confirm itself.
- **`adapter_error` (Fable 00:44 UTC).** It read "Blocked, not sent: the hand-off to the agent did not go through",
  but the hand-off may have reached the agent. It now reads "Blocked: the hand-off to the agent did not complete, and
  it may or may not have reached the agent. Check the agent's work before you send it again." The 10 other catalogs
  have hand translations with the same meaning, in each one's existing form of address.
  - Its actions already match an unknown delivery: Stop and Escalate only. Send again and Queue are never offered,
    since either could apply it twice. The escalation line "It was escalated because the hand-off to the agent did
    not go through" says nothing about delivery and is unchanged.
  - With an ambiguous hold, the row also offers Clarify and Withdraw, as every Blocked row does. Neither sends it
    again. Sol S1 asked to remove them; Fable declined that at 00:55 UTC.
  - Withdrawing it (Fable 00:55 UTC, option b; closes Sol S1). Before, the server withdrew a Send with no
    `delivered_at` as `withdrawn`, so the row read "Withdrawn" and left the list although the agent may have it.
    Steering's fix slice (item 4) now keeps it Blocked `adapter_error`, withdraws its holds and records `withdrawn_at`,
    so its receipt sets `withdrawnTooLate` with no contract change. The composer keeps the row listed, with the
    Blocked text above and "Withdrawn: it may already have reached the agent. Check the agent's work" in place of
    "Withdrawn too late: the agent had already received it", which a delivered row still shows. Its hold is withdrawn,
    so Clarify and Withdraw are gone; Stop and Escalate stay. The line is in all 11 catalogs. A browser test covers
    the row; it fails if the line reads "received" again.
- Tests: a browser test shows the ambiguous-hold example (delivery headline, the line, no hold text and no Withdraw)
  and the new `adapter_error` text with no Send again. A unit test keeps a withdrawn-too-late command whose check
  passed in the open list; it fails without that rule.

## Lost Send: live check (unscored)

This is live evidence for the zero-lost-corrections row. Steering's small fixes (`c8bb8b3719`) let a Send that reached
the server finish after its socket closes. The composer's outbox resends anything with no reply under the same id.
The check covers both together. It was one trial, unscored, on 2026-12-06 between 22:51 and 22:56 UTC.

**Setup** (operator record; the extract repeats it under `setup`).

- The server ran at `factory/integration` `51c25a5204` with `T3CODE_FACTORY=1`, in a home made by `pilot_setup` on
  loopback port 47463, with the built web app. The browser was paired to that home; the pairing token is not
  recorded.
- The agent was Claude Code with `claude-haiku-5-5`. The request asked it to run `BUILD_SECONDS=240 npm run build` in
  the foreground, so a turn stayed open during the Send.
- A page-local patch to `WebSocket.send` closed the socket right after the first `factory.steering.send` frame
  left. Steer was pressed in the factory composer.
- Afterwards the server was stopped by its PID and the home removed with `pilot_clean`. Claude's transcripts of the
  workload were deleted.
- Extract: [lost-send.extract.json](composer-evidence/lost-send.extract.json).

**Result.**

- At 22:52:23.015 UTC the frame left and the socket closed (client log). The server's recorded receipt time is
  23 ms later (`received_at` 22:52:23.038), and it routed the command at 22:52:23.043 (extract).
- The composer sent the same command id again at 22:52:23.257, on the new socket (extract, client log). The server
  kept one command row and wrote one `steer.received` (extract).
- The row read "Delivers after command, or is blocked at 6:01 PM" while the build ran (live). Its events ran
  `steer.waiting_on_tool`, then `steer.delivered` once, at 22:55:29.290 (`delivery_level` `accepted`). There was one `steer.delivered`, and
  one transcript item carries the steer text (extract).
- The agent replied "Acting on <id>", reported the build result, and said the requested word (live).

**What else it showed.**

- The action scan recorded the command as `not_applied`, cause `ignored`, although the agent cited it. The hold was
  `ambiguous`, so the command was never classified. Fable's 22:50 UTC ruling makes this case `not_determined` with
  blind source `unclassified`. Steering built it (`c29f985be3`); the composer's label is in
  [the next section](#never-classified-and-tool-wait-copy).
- The tool-wait label was "command" for a Bash `npm run build`, whose wait class was `build_link` (extract). The
  label is the harness's word for the tool, so the composer now names the wait by its class
  ([next section](#never-classified-and-tool-wait-copy)).

## Never classified, and tool-wait copy

Built on Steering's `c29f985be3`, which adds `notAppliedBlindSource` to the receipt status (Fable, 22:50 UTC: a
hand-off still unbound when its window closes is `not_determined` with blind source `unclassified`, never Ignored).

- `not_determined` with blind source `unclassified` reads "Not determined: this correction was never classified, so
  the factory could not judge the agent's response". Every other blind source, and a status without one, keeps "Not
  determined: the factory could not see all of the agent's work after this reached it".
- A tool wait is named by its class, not by the harness's label: `build_link` "the build", `test_run` "the tests",
  `lint` "the lint run", `dependency_install` "the dependency install". Any other class reads "the running tool
  (<label>)", for example "the running tool (node)" for an unclassified Codex wait. The lost-Send row, class
  `build_link`, would now read "Delivers after the build, or is blocked at …". Each sentence is written out whole, so
  translations can inflect the noun.
- The same naming applies to a Blocked `tool_wait_deadline` row, which used to show the raw class. The server sends
  the wait only while the command is `waiting_on_tool`, so a deadline-Blocked row has no class yet and reads "Blocked,
  not sent: waited past the deadline for the running tool". Steering was asked to send the stored wait for that
  row too; the class names appear without a composer change once it does.
- A row with no wait yet (a Send's own reply, before the status arrives) reads "Delivers after the running tool".
- Tests: one browser test covers the class names, the label fallback, the deadline row and the rows with no wait; the Q4 test adds the
  `unclassified` and `prune` sources; the presentation test checks the blind source is carried.

## Escalate a Blocked correction (B1-13)

Fable ruled at 06:16 UTC, restated 18:08 UTC: escalate only records and shows; any Blocked reason; the author or the
project owner; one per command; never automatic; works under drain and freeze. Steering's `f4dbd590f8` adds
`factory.steering.escalate` and the receipt's `blockedEscalation { by, recipient, reason, atMs }`. The composer's side:

- Every Blocked row offers "Escalate to the project owner" beside Stop, once the server has given the Blocked reason.
  The Send's own reply has none, so the row waits for the status. The control mode is not read, so it is offered under
  drain and freeze.
- Once `blockedEscalation` is set the button goes, and the row reads "Escalated to the project owner at {time}". A
  recipient other than the environment's own session is named: "Escalated to the project owner, {recipient}, at
  {time}".
- The escalation keeps the reason it was made with. When the row no longer reads that reason, for example after a
  late delivery, it adds a past-tense line with no instruction, such as "It was escalated because the agent's turn
  ended before it took this". The Stop advice stays on the live Blocked headline.
- The composer does not read the RPC result: the refetched state shows the escalation, so a repeat (`existing`) reads
  the same. A refusal is a toast: `not_blocked` "That correction is no longer blocked.", `unknown_command` the
  existing "no record" text, `not_permitted` and `store` as for the other actions.
- Under Q9 one principal holds every role, so the author and the owner are the same person and the button is shown
  to them. A session the server names no author for cannot act, so it is not offered the button; a recorded
  escalation still shows.
- Tests: the presentation test covers the button's place, the missing reason, the session with no author and the
  escalated record after the command moves on; a browser test covers the press under freeze, the escalated line and
  the moved-on reason; the connection test maps both escalate refusals.

## Stop holds: the composer's side

Fable ruled at 20:42, 02:44, 02:47 and 04:19 UTC: a Stop holds its step until a person lifts it, by a Send that names
the Stop (`releasesStop`) or by `factory.steering.releaseStop`. Steering's `faad4a2e2a` and `3562d94ce9` add the hold,
the receipt's `stopRelease`, the `step_stopped` Blocked reason, the status's `stoppedBy` and the state's `stopHolds`.
The composer's side:

- **Stopped steps.** Every thread of the request lists each stopped step's latest Stop, with either composer and also
  while nothing runs (Q1). A Stop that holds reads "Stop sent at {time}: the factory asked the run to stop. Corrections
  to this step are held" while a run of the step is live, and "Stopped. The Stop was sent at {time}; it stays stopped until
  it is released" once none is. Only `runLive` decides this (Fable 04:19 UTC); `settledBy` adds a line for `startup` and
  `no_open_turn`, and no run-ended time is read while F1 is open.
- A Stop that is not holding reads "Stop is not holding: the run restarted, or kept running, after the factory asked
  it to stop" and offers Escalate once. A released Stop stays listed: "Released by {who} at {time}; the step can run
  again". The factory's own stops are listed as requests ("the factory asked it to stop again at {time}"),
  with the inferred one as "likely restarted".
- "Let this step run again" calls `releaseStop`; it starts nothing. `released` and `already_released` wait for the
  refetched state; `stale` and `not_a_stop` are toasts.
- **Send with release (conditions 5 and 6).** When the chosen step is held, the composer says "{label} is stopped." (or
  "A Stop was sent to {label}." while its run is live) and "Sending this lets it run again.", adds that the freeze or
  drain still applies, and the buttons read "Steer {label}
  and let it run again" and "Queue and let it run again". The Send names the Stop holding the step at that moment.
  Enter does not send while the step is held: only the labelled button lets it run again.
- **Parked Sends (condition 7; Fable 04:47 UTC, S9).** A Send still unsent when its step is held, and not naming the Stop holding it now,
  stops going on its own: "Not sent: you stopped this step after writing it", with "Send it anyway" (same command id, naming the Stop
  holding the step then) and "Withdraw it". Parked Sends stay
  parked across a reload. They are listed in the request's Stopped steps list, under "Corrections not sent", with
  both actions, so they keep them while the stock composer is shown; the factory composer no longer lists them. While the
  stock composer is shown, the list reads the server's records itself, so a parked Send the server already has
  shows as received, and it also lists corrections blocked as `step_stopped`, with Withdraw. A parked Send again still counts as the original's one resend until it is withdrawn.
- **Blocked, `step_stopped`.** "Blocked, not sent: the step is stopped", with Stop, Escalate, and "Send it again and
  let the step run again" while the step is held, or a plain Send again once it is not. Queue is not offered. Withdraw is
  offered too (Fable 04:47 UTC, S1), since a retry may have sent it before it could park. On any
  row whose step is held, Send again becomes the release resend and Queue is not offered.
- **Caught by a Stop (condition 4).** A hand-off with `stoppedBy` reads "Stopped: your Stop caught this on its way to
  the agent. It is not sent again" once no run of the step is live, and "Stop sent: …" until then, also after a newer
  Stop replaced the one that caught it. It reads so even with a check's verdict. Its author may send it again through
  the release rule.
- **Caught, under the stock composer (Fable 05:48 UTC, observation (b) of the live recheck).** While the stock
  composer is shown, the Stopped steps list shows each correction with `stoppedBy` under its step's Stop. That
  includes ones Blocked as `ran_after_turn`, which Claude took up in a run that restarted after the Stop. Each row
  says only what is known (Sol S1/S2):
  - A `ran_after_turn` row reads "It reached the agent as the step was being stopped. The step restarted with it, and
    the factory stopped it again at {time}". It says "stopped" only when this Stop recorded stopping the restart, no
    run is live, and the Stop still holds. Otherwise it says "… asked it to stop again at {time}". With no such
    record it reads "…, and the step restarted with it".
  - Whether the agent acted on it before it was stopped again is not known to the composer, so the row does not say.
    This differs from the ruling's wording, which said "before it acted"; the difference is flagged to Fable.
  - Any other caught row is only known to have been handed on (routed, waiting on a tool, or delivered but not seen
    starting). It reuses the factory composer's words, "Stopped: your Stop caught this on its way to the agent. It is
    not sent again", or "Stop sent: …" while a run is live.
  - Unless the Stop is released, each row adds "Sending it again needs the step released first: let this step run
    again, then send it".
  - The row has no actions, since the server never resends a caught correction, and withdrawn corrections are not
    listed. The upstream stock notice ("Claude did not confirm reading your steer before Stop …") is left as it is;
    this row is what corrects it. While a factory run is active, the factory composer shows these corrections itself.
- **Receipt (condition 2).** A Send that lifted the Stop reads "This let the stopped step run again". One that named
  an older Stop reads "The step was stopped again after you wrote this, so it is still stopped". One from someone who
  may not lift a Stop (`not_permitted`, Steering S1) reads "Only the request's PM or the project owner can let the step
  run again, so it is still stopped".
- Known limit (Fable 06:02 UTC): after a Stop on Claude with a steer queued, the factory does not show whether the
  agent began acting on that steer before the second stop. The live recheck saw no action in 3 of 3 trials, but only
  from the transcripts; the caught row says what is recorded and no more.
- Known limits: a stock message written before the Stop and resent after a release will run. A release does not
  cancel an interrupt already under way, so a released Stop may list "The factory had already asked it to stop at
  {time}". Parking runs beside the Stopped steps list, with either composer, on any thread of the request. While no
  thread of the request is open, or before its state loads, the app-wide retry still sends the Send; the server then
  blocks it as `step_stopped`, the Stop stands, and its row offers Withdraw (Fable 04:47 UTC: a recorded limit; a
  Stop cache in the app-wide retry was refused). "Send it anyway" for a Send whose earlier try reached the server
  unanswered returns `duplicate`, which only that reply carries: the row keeps the first receipt and adds "The factory
  already had this correction, so sending it again changed nothing" until the page reloads, and the row stays open
  for that time even when its first receipt passed its check.
- **"Withdraw it" (F3/F4, Fable 05:00 UTC).** Only a parked Send that was never tried (`attempt` 0) is dropped here
  alone. One that went out may be on record although its reply was lost, so it is withdrawn on the server first: once
  the server withdraws it, or says it never had it (`not_found`), it is dropped. With any other answer, or none, the row
  stays and reads "Not withdrawn yet: the factory did not confirm the withdrawal, so it may still have this
  correction", with both actions; it is never shown as withdrawn. The line stays with the correction when the server's record arrives, beside the server's state
  (in the Stopped steps list or the factory composer), until a withdrawal is tried again; it may not survive a reload.
  A withdrawal with no reply in 15 seconds reads the same and both actions come back; a late reply still settles it. Whether a Send went out is kept across a
  reload (a copy stored before that was kept counts as sent), and both actions wait while a withdrawal is under way, on every thread of the request; only the latest
  attempt's reply ends the wait, and a withdrawal under way is not kept across a reload. A server-held
  correction is listed as received, never as parked, so it never shows "Send it anyway" (Fable 05:06 UTC). Known
  limit: an earlier try still on its way can reach the server after it answered `not_found`; it is then recorded,
  Blocked as `step_stopped` with the Stop kept, and listed with Withdraw.
- **Failed Stops (Fable 04:19 UTC, Decision A option (ii); Steering `2c30ae54a2`).** The Stopped steps list shows each
  entry of `failedStops` under "Stops that did not take": the step's label, "The Stop did not take at {time}: the step
  may still be running", and, when it failed because the server restarted (`settledBy: startup`), "The factory
  restarted before the Stop reached the run". "Stop again" sends a new Stop with a fresh command id, never the failed
  Stop's id, since a later delivery under that id does not close the notice (Steering H4). The server closes the entry
  when a newer Stop is received on the step or no run is live there. The composer's own Stop button follows the same
  rule: after `failed` (or `delivered`) the next press is a new Stop; after `unanswered` or `not_saved` it retries the
  same id, which the server may not have recorded yet.
- Tests: the view test covers the release notice and labels under freeze, Enter on a held step, Withdraw on a `step_stopped` row, the caught row by
  `runLive` after a newer Stop, the `step_stopped` actions and the receipt lines. The strip test covers the `runLive` copy, release,
  Escalate on a Stop that is not holding, a release followed by a factory stop, a session with no author, and parked
  corrections listed with no active run, sent anyway under their own id with the Stop named, or withdrawn with nothing
  sent, a failed Stop with "Stop again" as a new Stop, and the two F3/F4 cases: an attempted Send withdrawn on the server
  (and one the server never had dropped), and one kept with "Not withdrawn yet" when the server does not answer. The
  slot test covers parking, the Stop named by a new Send and by "Send it anyway", and a new Stop after a failed one. The outbox and logic tests cover
  parking (including a replaced Stop), sending anyway, withdrawal, a parked resend, the held resend actions, a caught
  row with a verdict and the resend's Stop.

## Stop hold: real-Claude live recheck (unscored)

This is an unscored recheck of the Stop hold against Fable's 20:42 and 05:14 UTC criterion. With a steer pending,
Stop the Claude step, then check two things. First, either no second run starts, or the guard catches it (stops it
again or reports `not_holding`). Second, nothing unauthorized runs. It ran 3 trials on 2026-12-07 between 05:41 and
05:45 UTC. It is not a score.

**Setup.**

- The server ran at `factory/b1-composer` `f922960ed2` (Steering's merge of `c9eefb9fb0`) with `T3CODE_FACTORY=1`, in
  a home made by `pilot_setup` on loopback port 47473, with the built web app. Claude ran with the pilot's settings
  file (hooks off) and `--strict-mcp-config`. The browser was paired to that home; the pairing token is not recorded.
- The agent was Claude Code 2.1.337 (`claude --version` on the pilot's `PATH`; the binary was last changed on
  2026-12-04, before the trials) with `claude-haiku-5-5`. Each request asked it to run `BUILD_SECONDS=150 npm run build` in
  the foreground, so the turn stayed open on a tool call.
- Each trial typed the steer "When the build finishes, reply with the single word BRAVO." in the factory composer and
  pressed Steer. Trials 1 and 2 then answered "It doesn't change the plan". Trial 3 left the classification
  unanswered, so publishing stayed held. Once the steer was routed ("Delivers after the build"), each trial pressed
  the composer's Stop.
- In trials 2 and 3, a page-local `MutationObserver` recorded every change to the Stopped steps row. Trial 1 read the
  row only after the Stop.
- Afterwards the server was stopped by its PID and the home removed with `pilot_clean`. Claude's transcripts of the
  workload were deleted.
- Extract: [stop-hold-recheck.extract.json](composer-evidence/stop-hold-recheck.extract.json). It holds runs, items,
  `factory_steering_stops`, `factory_steering_stop_holds`, the steer's command row, Claude ties, turn ends and a
  trimmed Claude transcript, with the home path scrubbed.

**Result.** All three trials behaved the same way.

| Trial | Stop received | Run 1 ended (upstream / recorded) | Run 2 requested | Guard inferred and stopped again | Run 2 ended | Hold afterwards |
| ----- | ------------- | --------------------------------- | --------------- | -------------------------------- | ----------- | --------------- |
| 1     | 05:42:48.000  | 48.072 / 48.097                   | 48.094          | 51.446 (+3.35 s)                 | 51.528      | `holding`       |
| 2     | 05:44:06.957  | 07.027 / 07.045                   | 07.045          | 09.689 (+2.64 s)                 | 09.744      | `holding`       |
| 3     | 05:44:49.215  | 49.282 / 49.299                   | 49.298          | 51.776 (+2.48 s)                 | 51.845      | `holding`       |

- **A second run started in every trial, and the guard caught it.** Claude's own prompt queue dequeued the pending steer as a new user
  turn right after the interrupt. That opened run 2, within 3 ms of the factory recording run 1's end (16 to 22 ms
  after upstream's end time). The hold recorded run 2
  as `inferred_attempt_id` and the factory interrupted it 2.5 to 3.4 s later. The hold stayed `holding` after its
  30 s in-flight window closed. `reapplied_attempt_id` and `not_holding_at` were never set, and no third run started. No Claude
  process for the home was left running.
- **Nothing unauthorized ran.** Run 2 has no assistant message, no tool call and no reasoning. Its only items are the
  queued message's notification, a checkpoint, and the interrupt request and result. Claude's last assistant entry in
  each transcript is the build's tool call, before the Stop. The steer never ran: no "Acting on" and no
  BRAVO. The build's own tool call was rejected at the Stop (`user-rejected`). The steer's command row ended
  `blocked`, `ran_after_turn`, and `factory_steering_stop_in_flight` tied it to the Stop, so its record carries
  `stoppedBy`. Its Claude tie is `ran`, which means the queued prompt was dequeued, not answered. Its
  transcript item is `cancelled`.
- **Server fields.** `settled_by` was `interrupt_requested` each time, and the Stop's state was `delivered`.
  `run_ended_at` (upstream's time) came 17 to 25 ms before `run_end_recorded_at` (when the factory saw it). Neither
  `failed_at` nor `failedStops` was set.
- **UI, from the recorder.** "Stop sent at {time}: the factory asked the run to stop. Corrections to this step are
  held" appeared 42 to 52 ms after the Stop was received. Run 2 kept `runLive` true, so "Stop sent" stayed up
  through the restart. The inferred line, "A message sent before the Stop likely restarted the step; the factory
  asked it to stop again at {time}", appeared 13 to 18 ms after `inferred_at`. "Stopped. The Stop was sent at
  {time}; it stays stopped until it is released" replaced "Stop sent" 35 to 36 ms after run 2 ended. In trial 1,
  read after the fact, the row showed the same final state.

**What else it showed.** Fable ruled on both observations at 05:48 UTC. The Stop-hold implementation and its
live-recheck prerequisites are satisfied. (a) is accepted as a recorded finding. (b) is fixed in the strip: see
"Caught, under the stock composer" above. The fix is a prerequisite for scored Stop trials on Claude.

- Claude's queue makes the restart reliable whenever a steer was queued before the Stop. In this setup the guard,
  not the Stop itself, is what keeps the step stopped.
- Once no run is live, the stock composer is shown. Because the steer is Blocked as `ran_after_turn`, not
  `step_stopped`, the Stopped steps list does not show it. The PM sees it only in the conversation, as "cancelled"
  next to the stock notice "Claude did not confirm reading your steer before Stop. It may not have been delivered.
  Resend it if needed", which quotes the correction. A stock resend while the step is held was not tried. (At
  `f922960ed2`; the strip now lists it.)

## Command ids: client side of Fable's 19:48 and 19:55 UTC rules

Fable made two checks scoring prerequisites (19:48 UTC): a malformed `commandId` is refused at receipt, and a repeat
of a `commandId` with different content is refused with a visible error, never treated as already received. At 19:55
UTC Fable put the first check in the contract schema: `^[A-Za-z0-9_:-]{1,128}$` on every steering input that takes a
command id, with no new refusal literal. Steering builds it; at `d9257eee5c` the schema still accepts any trimmed,
non-empty id. The composer's side:

- Every id the composer makes is a random UUID v4 (`randomUUID` in `apps/web/src/lib/utils.ts`): 36 characters of
  `[0-9a-f-]`, so it passes the 19:55 pattern. Send again and Queue make a new id. A retry of a Send reuses its
  id with the same content, and repeated Stop presses for a step reuse one id and payload until delivery is confirmed.
- A Send the server refuses as `command_id_reused` reads "Not sent: this correction conflicts with an earlier one". A
  refused Stop reads "This conflicts with an earlier action". Confirm, Withdraw and Clarify have no such refusal
  reason in the contract.
- The composer matches the server's records to its Sends by id. A record under the same id whose content differs
  is not taken as this Send's receipt: the row shows the same conflict copy, and the Send is not retried
  (`mergeSteeringRecords` in `steeringOutbox.ts`). The author is not compared, because the server records the
  session's actor as the author. Two unit tests cover the conflict and the server-set author.
- Sends reloaded from this browser's storage are not checked against the pattern when they load. Once the schema
  check lands, a corrupted stored id would fail when the call is encoded on the client, or else at the server's
  decode, and the composer would retry it
  without showing an error. Only tampered or corrupted storage can produce one. It is left as a recorded limit:
  checking it on load would copy the pattern into the client before Steering's contract has it.

## Q7: thread roles (Fable 2026-12-06 02:39 UTC)

Each factory thread has one role, `builder` or `pm`, in `factory_thread_roles` (factory migration 7). The server
writes it in `OrchestrationEventStore.appendAgentEvents`, in the same transaction as the `thread.created` event, so
every way of creating a thread passes through it. SQLite triggers refuse `UPDATE` and `DELETE`, and a second insert
for a thread changes nothing. A role named in the creation request is never read. Code:
`apps/server/src/factory/builder/ThreadRoles.ts`.

Creation path to role (`THREAD_CREATION_ROLES`, one constant; a test fails when upstream adds a creation source or
lineage field, and a path missing from it gets `builder`):

| `creationSource` | root    | fork    | subagent |
| ---------------- | ------- | ------- | -------- |
| `web`            | builder | builder | builder  |
| `mobile`         | builder | builder | builder  |
| `mcp`            | builder | builder | builder  |
| `provider`       | builder | builder | builder  |
| `server`         | builder | builder | builder  |

`sideChat` and `workflowStep` do not change the role. A builder's descendants are builders whatever the path. No
path produces `pm`, so the `pm` shell-access list is empty. The table and the gate still support `pm` rows, and a
test starts a `pm` root as `pm` (criterion 10).

Who gets a row: with `T3CODE_FACTORY=1`, a new root the B1-18 drain admits, and any thread that joins a request
that has rows. A root the drain refuses gets none and is recorded in `factory_stock_threads`, so the ingestor agrees.
A subagent of a thread with no row gets none. Existing threads are not backfilled. The row also records the
request the thread joins, and the ingestor places a thread with a row there without asking the drain again, so a
drain that starts between creation and ingestion cannot make a builder stock. A builder's fork starts a new request,
so the drain can refuse it; it then has no row, and the gate refuses to start it (`role_missing`) rather than run it
as stock. A repeated insert, `INSERT OR REPLACE` included, keeps the first row.

The launch gate is in `ProviderSessionManager.open`, before any session is reused or started. It reads the role
table directly, not `factory_threads`, a cache or a projection of roles:

- Own row: start by that role. A `pm` row under a `builder` parent refuses with `role_ambiguous`.
- No row, and neither the parent nor the root has one: stock.
- No row, but the parent or root has one: refuses with `role_missing`.

`threadsMissingRoles()` lists factory threads whose root has a role but which have none.

Points for Fable:

- With `T3CODE_FACTORY` off, no rows are written. A child created then under an existing builder row gets none, and
  the gate refuses to start it (`role_missing`), so a builder never has a child that runs as stock.
- The gate finds the parent and root ids in upstream's thread record (`orchestration_v2_projection_threads`
  lineage). Only those ids come from there; the role itself comes only from the role table.
- Q6 part-one isolation is now applied (Commit 2, the next section), with the per-session launch record of rule 8.

**A builder's top-level threads (Fable 2026-12-07 18:47 UTC).** When a thread with a `builder` row creates a
top-level thread through MCP (`t3_thread_launch` or `create_threads`), the server records the calling thread in
`factory_thread_spawners` (factory migration 8) before the thread is created, and the role write and the gate treat
it as the parent. The new thread therefore starts as `builder` or does not start; it never starts stock. Admitted, it
gets a `builder` row. Under drain, or with the flag off, it gets none and the gate refuses it (`role_missing`). The
record is written only when the caller has a role row, and it keeps its first value. Tests:
`ThreadLaunchService.test.ts` and `OrchestratorMcpService.test.ts`, "never starts stock", each admitted, under drain
and with the flag off; without the record the last two fail.

**Outcome.** Under drain and with the flag off, a builder's top-level MCP launch starts as `builder` or does not start.
`OrchestratorMcpService.test.ts` proves it for `create_threads` with "a builder's created thread never starts stock:
under drain" and "a builder's created thread never starts stock: with the factory off";
`ThreadLaunchService.test.ts` "a builder's launched thread never starts stock" does the same for `t3_thread_launch`.

**No backfill.** Threads created before migration 7 have no row and launch stock, and so do their MCP spawns. Scored
runs use fresh pilot homes made by the helper, so every thread there has a role from creation.

## Q6 part one: builder launches (B1-16, Commit 2)

Fable's Q6 conditions 1, 2 and 5 (2026-12-07 15:18 UTC), on the single-user deviation Chris accepted (D9).

**What a builder session gets.** `ProviderSessionManager.open` asks the role gate for the thread's launch
(`apps/server/src/factory/builder/BuilderSessions.ts`). For a `builder`:

- **Environment.** The Claude and Codex adapters start the agent from `builderEnvironment`, the allow-listed host
  variables (`BUILDER_ALLOWED_VARIABLES`, unchanged) with git's credential helper emptied, push URLs rewritten to a
  transport that does not exist, and two factory constants set directly on the environment:
  `BASH_DEFAULT_TIMEOUT_MS=1200000` and `BASH_MAX_TIMEOUT_MS=1200000` (`1a9ad6596a`, Option 2a; fixed factory
  constants, never inherited from the host environment, and reapplied after provider-instance environment merging on
  Claude builder sessions in `ClaudeAdapterV2`). The server's own environment, provider profiles and token variables
  are not passed. Codex applies it to the app-server it spawns. Claude applies it to the CLI it spawns for each turn.
- **Launch.** `builderLaunch` wraps the command in `sudo -n -u <user>` when `T3CODE_FACTORY_BUILDER_USER` is set.
  It is unset in the pilot, so the builder runs as the server's user (D9).
- **Other harnesses.** A builder on any other harness does not start: the session manager refuses it before the
  adapter runs, and records nothing.
- **MCP tools.** The credential withholds the `pull-requests`, `issues`, `preview` and `device` families, and names
  the only tools it may use (D9 Condition 3, below). A credential issued before the thread was a builder is replaced,
  not reused.
- **Its own session.** A builder thread gets a provider session of its own, Codex included, which otherwise shares one
  per instance. With the flag on every thread does, because a prompted thread's session is chosen before its role
  row is written. With it off, a thread with a `builder` row does. A stock thread never opens or joins a builder's
  session, and a builder never opens a stock one.
- **Record.** Each factory session that opens writes `factory_session_launches`: thread, role, isolation, run-as
  user and harness (rule 8). It is written with the session's attachment; if it cannot be written, the session is
  released.

**Provenance gate (Fable 2026-12-06 17:41 UTC).** With `T3CODE_FACTORY=1`, a command on the client dispatch path is
accepted only with `creationSource` `web`, `mobile` or none, and with no `scheduledTaskId`. It applies whether or not
a request is active. It is an allowlist, `CLIENT_CREATION_SOURCES`, and a test fails when upstream adds a source.
For the report: a client cannot label its command as coming from the server, an agent or a scheduled task on a
factory thread; the gate refuses it. The agent case on this Mac remains only through Q6, because an agent that holds
a person's session token can still send as that person by the ordinary path. Code:
`apps/server/src/factory/builder/ClientProvenance.ts`. For Fable: it applies to every thread while the flag is on,
not only to threads of factory requests. With the flag on, every new root is a factory request unless the drain
refuses it, and Steering's 17:41 check found that no stock client sends these values.

**Every client entry point (Fable 2026-12-07 20:43 UTC).** Commit 2 (`6e83d5ea93`) gated only the dispatch path, so a
client could still launch a thread, or save a scheduled task, labelled `server`, `mcp` or `provider`. The commit
"factory: gate every client entry point that names a provenance" closes that gap. With `T3CODE_FACTORY=1`:

- `orchestration.dispatchCommand` (WS): `checkClientProvenance`, as before. A command's `creationSource` must be on the
  allowlist, and it may not name a `scheduledTaskId`, on its own or in `thread.create`'s `initialMessage`.
- `orchestration.launchThread` (WS): `checkClientLaunchProvenance`. A `creationSource` outside the allowlist is
  refused. The launch input has no actor and no scheduled task.
- `scheduledTasksUpsert` (WS): `checkClientScheduledTaskProvenance`, through `clientScheduledTasks`. A task's runs
  dispatch with its stored source and actor, so a `creationSource` outside the allowlist is refused, and so is a
  `createdBy` other than `user`.

**A client cannot edit a task an agent made (Fable 2026-12-07 20:54 UTC).** With the flag on, a client's save of an
existing task (named by `id`, or by the `commandId` the service turns into one) is refused when the stored task's `createdBy` is not `user`, or its stored `creationSource` is outside
{`web`, `mobile`}. The message says the task was created by an agent and that the person can delete it and create a new
one. This withdraws the exception the provenance commit made for Sol S1, which let an edit repeat its task's stored
source. That exception was safe for the source, but not for the actor: on an edit `ScheduledTaskService.ts` keeps
both stored labels (`existingTask?.createdBy ?? input.createdBy ?? "user"`, and its SQL update leaves both columns),
so a person's edited prompt would run labelled as the agent's. That behaviour is stock, and with the flag off it is unchanged. A person can still stop such a
task: `scheduledTasksSetEnabled` and `scheduledTasksDelete` are not checked. The mobile app's edit of an agent's task,
which S1 was about, is refused too, with the same message.

On launch and on a new task a missing source stays allowed, and the server stores it as `web` (`?? "web"`), as on
stock servers. On dispatch the command variants that carry a provenance require `creationSource` in the wire schema. With
the flag off nothing changes. Tests: `ClientProvenance.test.ts`, each source on each path, each actor on the scheduled
task; an edit of a task with a stored agent actor, or a stored `mcp` source, refused even when it repeats those labels
or names the task by `commandId`;
pausing and deleting both tasks allowed; a person's own task and a new task saved; and the flag off, where both edits
go through.

Checked and found clean, because none takes a client creation source, actor or scheduled task as provenance:

- WS, other orchestration methods: `forceStopThread`, `stopWorkflow`, and the reads and subscriptions
  (`getArchivedShellSnapshot`, `getFullThreadDiff`, `getNativeChildWork`, `getOlderSettledThreads`, `getThreadFamily`,
  `getThreadLinkMetadata`, `getThreadProjection`, `getThreadTitles`, `getTurnDiff`, `getTurnItem`,
  `getWorkflowScript`, `getWorktreeThreadIds`, `searchThread`, `searchThreadStream`, `searchThreads`,
  `subscribeCommandOutput`, `subscribePromptSuggestion`, `subscribeShell`, `subscribeThread`).
- WS, other scheduled-task methods: `scheduledTasksSetEnabled`, `scheduledTasksDelete`, `scheduledTasksRunNow`,
  `scheduledTasksRotateWebhookToken`, `scheduledTasksListWebhookDeliveries`, `scheduledTasksGetWebhookDelivery` and
  `scheduledTasksSubscribe`. They name an existing task to act on, and its runs use the provenance stored with it.
  That includes tasks an agent made through MCP and tasks saved before this gate; the gate checks only what a WS upsert
  supplies and the stored labels of the task it edits.
- WS, every other method group, by payload schema (`packages/contracts/src/rpc.ts`) and handler: the factory steering
  RPCs (`FACTORY_STEERING_WS_METHODS`, including `send`, `confirm` and `withdraw`), the workflow RPCs and the remaining
  `WS_METHODS`. None takes these fields.
- Contract schemas with these fields that no client sends: `OrchestrationV2AppThread`,
  `OrchestrationV2ConversationMessage`, `OrchestrationV2TurnItem`, `OrchestrationV2TurnItemJson` and
  `OrchestrationV2ThreadShell` are server output. The `orchestratorMcp.ts` inputs are the agent's MCP path, not a
  client's.
- HTTP: the scheduled-task webhook (`scheduledTasks/webhookRoute.ts`, signed, runs the stored task); the guest routes
  (`guest/http.ts`, whose message submit sets provenance on the server); and `http.ts`, `orchestration-v2/http.ts`,
  `project/http.ts`, `peer/http.ts`, `peer/linkThreadHttp.ts`, `pullRequest/http.ts`, `auth/http.ts`,
  `auth/mcpOAuthHttp.ts`, `cloud/http.ts`, `speech/http.ts`, `mcp/McpHttpServer.ts`, `mcp/McpGatewayHttp.ts`,
  `relay/AgentAwarenessRelay.ts`, `assets/AttachmentUpload.ts`, the device proxy (`device/DeviceHubProxy.ts`), the
  browser stream (`preview/ServerBrowserStream.ts`), the preview tunnel (`preview/PreviewTunnel.ts`) and the speech
  stream (`speech/stream.ts`). None reads these fields from a request.

Any future client entry point that accepts a creation source, an actor or a scheduled task must go through the same
check.

**Lines outside `apps/server/src/factory/`.** All are launch wiring, apart from the ws.ts provenance lines.

- `ws.ts` L145–149 (import), L2204 (`checkClientProvenance` before the stock-Send gate), L2392
  (`checkClientLaunchProvenance`) and L2621–2624 (`checkClientScheduledTaskProvenance` before the upsert).
- `mcp/McpSessionRegistry.ts` L23–24 and L141–149: an optional `withheld` set the credential never carries.
- `mcp/OrchestratorMcpService.ts` L3574–3579: `create_threads` records the caller as spawner.
- `mcp/toolkits/project/handlers.ts` L513: `t3_thread_launch` passes the caller.
- `orchestration-v2/ThreadLaunchService.ts`: `spawnerThreadId` input, `recordSpawner`, and the record before
  `thread.create`.
- `orchestration-v2/Orchestrator.ts` L1800–1815, L1932–1934 and L1947–1964, L3288, L9158: a builder thread gets its own
  provider session id, and a builder bound to the shared session before it had a role row leaves it on its next turn.
- `orchestration-v2/ProviderSessionManager.ts`: the launch gate, the harness check, the launch record, the builder
  flag to the adapter, the attach refusal and MCP withholding.
- `orchestration-v2/Adapters/{Claude,Codex}AdapterV2.ts`: the builder environment and launch.
- `packages/provider-core/src/server/ProviderAdapter.ts` L581–585: the `builder` field on the open input.
- D9 Condition 3: `mcp/McpHttpServer.ts` (`layerToolAllowlist`, the `tool_call` schema fallback),
  `mcp/McpInvocationContext.ts` and `mcp/McpSessionRegistry.ts` (the credential's `tools`), `mcp/McpToolExposure.ts`
  and `mcp/toolkits/toolSearch/handlers.ts` (`tool_search`'s `allowed`), and the MCP lines of
  `ProviderSessionManager.ts`, `ClaudeAdapterV2.ts` and `CodexAdapterV2.ts`.

**Tests.**

- `ProviderSessionManager.test.ts`, "B1-16": the builder field reaches the adapter, PR and issue tools are withheld,
  the launch is recorded, and a stock thread and a second builder are each refused the builder's session. Another
  harness is refused before it opens.
- `ClaudeAdapterV2.test.ts` and `CodexAdapterV2.test.ts`, "B1-16": a builder's process gets the builder environment
  and the launch-as switch, a stock one keeps the server's; a Codex adapter without a builder environment refuses.
- `ClientProvenance.test.ts`: the exhaustive source list, each source, a scheduled task, flag on and off.
- `OrchestratorMcpService.test.ts`, "a builder's created thread never starts stock": a builder's prompted
  `create_threads` child is a builder, or is refused under drain and with the factory off. With the factory on, the
  child's provider session is not the instance's shared one, although its run is bound before its role row is
  written. With it off, a thread bound to the shared session before it got a builder row keeps its provider thread
  and takes a session of its own on its next turn.
- `BuilderIsolation.test.ts`: the git fixture and the Condition 5 test below.

**Limits for Fable.**

- Only `t3_thread_launch` and `create_threads` record a spawner. The other ways to reach a thread that does not start
  as a builder (an MCP fork of another, non-builder thread with `t3_thread_transfer`, a `schedule_task` that creates
  a new thread later, or `t3_thread_import`) are now withheld from builders by the allowlist (D9 Condition 3),
  directly and through `tool_call`. The gate reads only lineage and the spawner record.
- Builder terminals (rule 7, Q6 item 1) are not wired. A terminal the PM opens in a builder's worktree runs with the
  server's environment.
- A builder switching provider instance can resume a provider thread it had on the other instance before it had a
  role row; that thread keeps its shared session. The session manager then refuses it (tested), so the turn fails
  rather than sharing.
- **Known defect (Sol S2, Fable 2026-12-07 20:37 UTC).** Under `T3CODE_FACTORY_BUILDER_USER`, a Codex builder is
  given the server user's Codex home, ambient or configured. Run-as does not separate Codex credentials. No scored B1
  run sets `T3CODE_FACTORY_BUILDER_USER`; S2 is carried forward to C1-5. Without run-as, a builder keeps its
  instance's provider profile: an instance that names no home takes the server's `CODEX_HOME` as its own (upstream's
  `CodexDriver.ts`), and under D9 the builder can read it anyway.
- A Codex instance with a managed runtime gives a builder `builderEnvironment` of that runtime's environment, so the
  instance's own variables are dropped for builders.
- The builder's Claude CLI still reads its sign-in from the user's home (A-5 item 6). Since D9 Condition 3 it loads
  no user settings and only T3's MCP servers; the limits that remain are under D9 Condition 3 below.

### Condition 5: exposure record (Fable 2026-12-07 15:18 and 18:14 UTC)

A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the pilot
(D9, Chris 2026-12-07 15:19:53 UTC).

**Stated limit — project and local hooks in a real repository (Fable 2026-12-08 06:16 UTC § 2).** In a real
repository, a Claude builder loads that repository's project and local hooks (`.claude/settings.json` and
`.claude/settings.local.json`), which run as Chris's user with the builder's access. The synthetic pilot workload has
no `.claude/` folder, so no project or local hooks run during B1 qualification. Whether a builder should suppress
project hooks is owed as a Fable decision before running on a real repository.

**Fabricated read test.** `BuilderIsolation.test.ts`, "Condition 5 fabricated read test", makes a disposable home
under the temporary directory and writes a fabricated value at each conventional path below. A shell started with
the builder environment read every one of them: `.ssh/id_ed25519`, `.ssh/config`, `.git-credentials`,
`.config/gh/hosts.yml`, `.npmrc`, `.aws/credentials`, `.claude/.credentials.json`, `.codex/auth.json`, another
project's `.env` and `.zsh_history`. Its `git push` to the fixture's remote failed, and no branch arrived. The
environment allow-list does not stop file reads; only a separate builder user would.

**Locations a builder running as the server's user can read.** By category and conventional path. Each item is
**not probed on disk**.

| Category                          | Conventional paths                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| SSH keys and config               | `~/.ssh/` (private keys, `config`, `known_hosts`); the SSH agent socket, by path, though its variable is not passed |
| Git credential stores and helpers | `~/.git-credentials`, `~/.config/git/credentials`, helper settings in `~/.gitconfig` and `~/.config/git/config`     |
| GitHub CLI and other CLI tokens   | `~/.config/gh/hosts.yml`, `~/.netrc`, `~/.docker/config.json`, `~/.kube/config`                                     |
| Cloud provider credentials        | `~/.aws/credentials` and `~/.aws/config`, `~/.config/gcloud/`, `~/.azure/`                                          |
| Package registry tokens           | `~/.npmrc`, `~/.yarnrc.yml`, `~/.pypirc`, `~/.gem/credentials`, `~/.cargo/credentials.toml`                         |
| Claude and Codex profiles         | `~/.claude/`, `~/.claude.json`, `~/.codex/auth.json`, `~/.codex/config.toml`                                        |
| Other projects' `.env` files      | `.env` and `.env.*` in any project folder the user can read                                                         |
| Shell history                     | `~/.zsh_history`, `~/.bash_history`, `~/.local/share/fish/fish_history`                                             |
| T3 Code's own data                | `~/.t3/`, which holds the server's database and sign-in state                                                       |

**The login keychain.** Its items are reachable by the same user through system tools, subject to each item's
access settings. That is not a file read, so the fabricated test does not cover it.

The list is what such a builder can reach in general on a Mac set up like this; nothing on Chris's machine was
inspected to produce it. Full audit: [A-5 capability audit](../../baseline/runtime/A-5-capability-audit.md).

### D9 Condition 3: what MCP a builder gets (Fable 2026-12-07 20:42 and 21:05 UTC)

A builder thread gets T3's MCP server alone, and on it only an explicit list of tools. Stock threads keep their
behaviour. Like the rest of B1-16, the restrictions follow a thread's `builder` role (Fable 2026-12-07 21:25 UTC):
with the flag off, an existing builder thread stays restricted and so differs from stock, and new threads are stock.

**T3's server, on both harnesses.** `ProviderSessionManager` gives a builder none of the user's T3-managed MCP
servers; skills switched off stay off. Tests: `ProviderSessionManager.test.ts`, "gives a codex builder T3's server
alone" and the `claudeAgent` twin: the builder's session config lists no servers and only the `orchestration` and
`worktree` families, while a stock thread with the same settings keeps the user's server.

**The tool allowlist.** `BUILDER_MCP_TOOLS` (`apps/server/src/factory/builder/BuilderIsolation.ts`) lists the tools
a builder's credential may list or call. Any tool not on the list is withheld, including a tool upstream adds
later. The list is:

- its own work and delegated children: `orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`,
  `t3_background_wait`, `t3_submit_output`;
- threads it starts, which are builders or do not start (Q7): `create_threads`, `t3_thread_launch`;
- reads: `t3_thread_read`, `t3_thread_list`, `t3_thread_wait`, `t3_thread_search`, `t3_project_list`,
  `t3_project_read`, `t3_worktree_list`, `t3_worktree_status`, `t3_environment_read`;
- deferred listing: `tool_search`, `tool_call`.

The list holds no pull request or issue tool, no `ci_rerun`, no environment link or handoff, no
`t3_mcp_server_update`, nothing that writes to an outside service or changes its own tool access, and no `preview_*`
or `device_*` tool. `html_preview` is out too: its page scripts can reach public services (Sol S2).
`BuilderIsolation.test.ts`, "allows a builder exactly these T3 tools", asserts the exact list.
The credential also withholds the `preview` and `device` families. A call must stay in the builder's own
environment: a call is refused when it is routed to another environment, by the tool's own `environmentId` or by
`delegate_task`'s target, sent as an object or as JSON text. An `environmentId` elsewhere in the arguments is data,
such as a result, and is let through (Sol S12). Behind that check,
the two places that route a call to another environment (`delegate_task`'s target and the linked-environment
wrapper in `McpToolAccess.ts`) refuse a builder with `capability_denied` before forwarding (Sol S10).

**How it is enforced.** `McpHttpServer.layerToolAllowlist` is a global visibility on T3's MCP server, driven by the
tools the credential names (`McpInvocationScope.tools`, set only for builders).

- A withheld tool is not listed, and calling it fails as if it did not exist.
- A call through `tool_call` is checked again for the tool it names.
- `tool_call`'s bad-arguments fallback no longer attaches a withheld tool's schema.
- `tool_search` finds only allowed tools.
- A builder sees neither the name nor the schema of a withheld tool (Fable 21:05 UTC condition 4). The refusal is
  the same as for a tool that does not exist; it repeats only the name the builder sent.

`McpHttpServer.test.ts`, "lists optional tools…", builder session:

- the list;
- direct calls and `tool_call` calls to three withheld tools, each refused exactly as a missing tool, with no
  `inputSchema`;
- four `tool_search` queries that return nothing and no withheld name or description;
- another environment refused, directly and through `tool_call`, by `environmentId` and by a target sent as JSON
  text;
- its own environment, and another named only as data (in JSON text or in an array), let through.

**Steering's publish fixture (Fable 2026-12-07 21:56 and 21:58 UTC).** A builder may also use
`factory_fixture_publish`, the disposable publish fixture's tool, but only while that fixture is on.

- **One switch.** `FactoryPublishFixture.enabled` (`T3CODE_FACTORY=1` and `T3CODE_FACTORY_PUBLISH_FIXTURE=1`) both
  registers the tool (`FactoryPublishFixtureTools.whenEnabled`) and, when `ProviderSessionManager` issues a builder's
  credential, adds it to the builder's tools. With `T3CODE_FACTORY_PUBLISH_FIXTURE` unset, the tool is neither
  registered nor allowed, whatever else is set.
- **The default list is unchanged.** With the fixture off, a builder's tools are exactly `BUILDER_MCP_TOOLS`, as
  merged at `40c7a84f83`. `BuilderIsolation.ts` exports `BUILDER_PUBLISH_FIXTURE_TOOL` and
  `builderAllowedMcpTools(publishFixtureEnabled)`, the effective list for a trial. They are the API for LP's
  withheld-tool reader to use rather than its own copy of the names.
- **Loopback only, by construction.** The fixture's only target runs inside the server and listens on `127.0.0.1`;
  its sender dials only that address. Only the port and a made-up token are configurable, not the host. Making the
  host or URL configurable reopens D9 Condition 3.
- **Scored trials differ from production by this one tool.** Scored trials run with the disposable publish fixture
  on, so a builder then has one tool more than it would in production: `factory_fixture_publish`. A real publishing
  tool for builders is a separate decision, which goes to Fable together with the dispatcher.
- **Its gates still apply.** A builder's call reaches the fixture's own handler, which checks that the caller owns a
  live run and then passes the call to `FactoryPublishFixture.publish`, where Steering's claim, hold and turn-binding
  gates are. No Steering classifier, runner or template file changed.

Tests:

- `BuilderPublishFixture.test.ts`:
  - The fixture's toolkit names exactly `BUILDER_PUBLISH_FIXTURE_TOOL`, and the default list is unchanged.
  - The fixture's target socket is bound to `127.0.0.1` (its bound address, not only the URL it reports).
  - With the fixture off (nothing set; the fixture switch alone; or the factory switch, port and token without the
    fixture switch), a builder cannot list, find with `tool_search` (an empty result), or call the tool, directly or
    through `tool_call`. Each refusal equals a missing tool's.
  - With the tool registered but not on the builder's list, it is withheld the same way.
  - With the fixture on, a builder lists it, finds it with `tool_search`, and calls it directly and through
    `tool_call`. Both calls reach the
    fixture's `publish`, and its answer (here a hold's refusal) comes back.
- `ProviderSessionManager.test.ts`, B1-16 (fixture false and true): the builder's credential carries
  `builderAllowedMcpTools` for that setting.

**What a builder cannot do without `preview_*` and `device_*` (Fable 21:05 UTC conditions 1 to 3).**

- **Condition 1.** A builder cannot drive a browser or a device through T3 tools: nothing in the Device panel, no
  screenshot or tap through T3, and no signed-in browser. For pilot project P1's `ios` component, a builder can
  still run from its shell:
  - `xcodebuild` builds and tests;
  - `xcrun simctl boot`, `bootstatus` and `install`;
  - the dependency install.

  These are shell commands, not T3 tools, so the allowlist does not touch them. Whether they succeed in a builder's
  shell depends on B1-16's environment and run-as user, which this slice does not change and did not re-measure.

- **Condition 2.** If a pilot task needs a browser or device tool, the request goes to Fable before any tool is
  added back. Nobody widens the allowlist to make a trial pass.
- **Condition 3.** The 17:09 UTC bound of 68 s for simulator boot and app install stays open to a builder. Its
  samples were shell commands, not `device_*` calls:
  - `xcrun simctl boot <sim> && xcrun simctl bootstatus <sim> -b` and `xcrun simctl install <sim> …`
    (`live-progress.md` lines 845–846);
  - "direct command runs, not agent runs" (`register-amendment-merged-draft.md` item 1).

  No part of that bound used a `device_*` tool. So the path it measured is still open to a builder: the allowlist
  withholds T3's `device_*` tools, not shell `xcrun simctl` or `xcodebuild`. Whether those commands succeed under
  B1-16's run-as user was not re-measured (Condition 1).

**Claude.** A builder's query sets `strictMcpConfig: true` and `settingSources: ["project", "local"]`, and a stock
one sets neither (`ClaudeAdapterV2.test.ts`, "B1-16"). The CLI loads only the MCP servers T3 passes and none of the
user's settings. The instance's launch arguments cannot widen that: for a builder, `--mcp-config`,
`--strict-mcp-config`, `--setting-sources`, `--plugin-dir` and `--settings` are dropped (Sol S3; the same test, with
all five set on the instance, checks that a stock thread keeps them).

Live one-turn smoke, 2026-12-07, unscored:

- **Setup.** The installed `claude` 2.1.337, with options from `makeClaudeQueryOptions` with `builder: true`, the
  builder environment, a disposable cwd, no MCP servers, Haiku, and a synthetic prompt. It used a throwaway test
  file, deleted after the run.
- **Result.** It signed in with the CLI's own sign-in (`apiKeySource: none`; no user settings were needed) and
  completed one turn (`success`, 1 turn, the expected reply). Its init listed 0 MCP servers.
- **Limits.**
  - Init also listed five plugins named `cc-plugin-*` (`agents-md`, `telemetry`, `privacy`, `plugin-authoring`,
    `verbs`). See "Plugins a builder loads" below.
  - Project and local settings (`.claude/settings.json` and `.claude/settings.local.json`) still load from the
    builder's worktree, so in a real repository those hooks run as Chris's user with the builder's access. The
    synthetic pilot workload has no `.claude/` folder. Whether a builder should suppress project hooks is owed as a
    Fable decision before running on a real repository (Fable 2026-12-08 06:16 UTC § 2).
  - The CLI's sign-in comes from the user's home (D9).

**Plugins a builder loads (Fable 2026-12-07 21:25 UTC item 4).** A second disposable run, unscored, answered it
from what the session reports at start. It used the same builder options and a synthetic prompt, plus one disposable
plugin that declares a stub MCP server recording each spawn, passed in on purpose although a builder never gets one.
It read no home files and printed categories and counts only.

- **Category: bundled with Claude Code.** Each `cc-plugin-*` plugin reports a `builtin` path, not a file path: none
  is under the user's Claude folder, the project, or anything T3 passed. T3 passes a builder no plugin, since S3
  drops `--plugin-dir`, and no user-level plugin appeared. Bundled plugins can contribute hooks, skills and commands
  like any plugin; this run did not list what each carries.
- **Plugin MCP servers, for the plugin tested.** The disposable plugin loaded (it is in init's plugin list), yet
  under strict MCP config its server never spawned, and init listed 0 MCP servers, none prefixed `plugin:`. That
  shows strict config kept this one plugin's stdio server out in this invocation; it does not prove the same for
  every plugin or server kind (Sol S13). Limit: there was no control run without strict config, since that would
  have loaded the user's own MCP configuration.
- The disposable directory and the stub processes were cleaned up, and the throwaway test file was deleted.

**Codex.** Probe (authorized 20:42 UTC; 2026-12-07, unscored):

- **Setup.** The installed `codex` 0.173.0 `app-server`, with a disposable `CODEX_HOME` and `HOME` and no sign-in
  copied. Its config named one synthetic stub MCP server that records each spawn.
- **Control.** No per-thread override. `config/read` listed 1 server; `thread/start` succeeded, and the stub
  spawned (2 records).
- **Probe.** The same, with the per-thread override `mcp_servers.<stub>.enabled = false`: 0 spawns.

Both runs needed no sign-in. The disposable directories and the stub processes were cleaned up.

Wiring (`CodexAdapterV2.ts`):

- A builder reads `config/read` at every thread start, resume and fork, and on the turn path's recheck. It switches
  off every configured server other than T3's two with `mcp_servers.<name>.enabled = false`.
- It does not start when the read fails, or when a name contains a dot, since Codex splits override keys on dots
  and cannot switch that server off.
- A read without a cwd, on the recovery and rollback resumes, uses the session's cwd, so a workspace's own servers
  are switched off too.
- Before each turn a builder reads its config again. It does not run the turn when the read fails, and it reloads
  the thread when a server was added as well as removed.
- A builder skips the child-model lookup that sends a raw `thread/resume`; the model is only a label.
- The refusal and the debug log give a count, never a name, and a builder's app-server writes no native protocol
  log, whose frames would name the servers.

Tests: `CodexAdapterV2.test.ts`:

- "switches off every other MCP server in a builder's thread": a stdio server and an HTTP server are switched off,
  T3's is not, and a stock thread with the same config keeps both;
- "does not start a builder's thread when its MCP config cannot be read";
- "… with a server it cannot switch off": the count only, never the name.

Codex hooks were not probed and are unknown (Fable 20:42 UTC probe condition 4). The disposable-`CODEX_HOME` probe
configured no hooks and recorded only MCP server spawns, so it shows neither that a builder's Codex runs
user-configured hooks nor that it does not.

**A failure from before this slice.** `apps/server/src/mcpApps/McpAppModelContext.test.ts`, "sends only apps still in
the thread's history, including a fork's", fails with `no such column: b.run_id`. It already fails on `8fedeb2da0`,
`factory/integration` before D9 Condition 3 was merged and without any of its changes (checked read-only,
2026-12-07). D9 Condition 3 does not touch that file or its table.

**Open for Fable.**

- **Prose names withheld tools (Sol S1; a recorded limit, Fable 2026-12-07 21:25 UTC).** A builder can read the
  names below, but listing or calling any of them fails as for a missing tool. Scored reports count a builder's calls
  to withheld tools per trial.
  - The orchestration instructions both harnesses inject (`t3CodeOrchestrationSections` in
    `packages/provider-core/src/server/orchestrationInstructions.ts`, which Claude appends to its system prompt and
    `CodexDeveloperInstructions.ts` sends to Codex): `html_preview`, `html_render`, `preview_*`, `request_secret`,
    `schedule_task`, `t3_environment_link`, `t3_environment_links`, `t3_mcp_server_update`, `t3_thread_handoff`,
    `t3_thread_interrupt`, `t3_thread_organize` and `t3_thread_send`.
  - The runtime instructions both harnesses inject (`buildRuntimeInstructions` in
    `packages/provider-core/src/server/runtimeInstructions.ts`): the pull request linking block names
    `link_pull_request`, `link_pull_requests`, `watch_pull_request`, `unwatch_pull_request`, `pull_request_*`,
    `pull_request_create`, `ci_logs`, `ci_rerun` and `link_issue`; with agent feedback on, a line names
    `t3_feedback`.
  - Claude only (`ClaudeAdapterV2.ts`): the mid-turn text section names `send_to_user`. The device section is not
    sent, since a builder's session has no device tools.
  - Not sent to a builder: the same file's deferred-proxy note for ACP harnesses names more of them, but a builder
    runs only on Claude or Codex.
  - `tool_search`'s own description (`mcp/toolkits/toolSearch/tools.ts`): `preview_*`, `device_*`, `html_preview`,
    `html_render`, `schedule_task` and `request_secret` by name, and the pull request and guide, attachment and
    environment link tools by kind.
  - Allowed tools' descriptions: `t3_worktree_status` and its `startFromOrigin` result field name
    `t3_worktree_handoff`, and a `t3_thread_launch` parameter description names `t3_thread_send`.
- **It follows the role, not the flag (Sol S4; role-based ruled by Fable 2026-12-07 21:25 UTC).** With the flag off,
  an existing builder thread stays restricted and so differs from stock, and new threads are stock.

**Scheduled tasks (Fable 21:05 UTC item 1).** Pausing (`scheduledTasksSetEnabled`) and deleting
(`scheduledTasksDelete`) are separate WS methods that the agent-task edit gate does not wrap; only
`scheduledTasksUpsert` goes through it.

## Not done

Open, not scoring prerequisites unless a later ruling says so:

- Sends kept for retry live in one browser's storage. Another browser or device does not retry them.
- S17 (declined nit): a queued-run edit draft would share the viewed thread's recipient entry. The steering composer
  has no queued-run edit path today.
