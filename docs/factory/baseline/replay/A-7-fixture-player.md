# A-7 · Fixture player

Engineering plan ticket A-7. Code: [`player.ts`](../../../../scripts/factory/baseline/replay/player.ts). Test: [`player.test.ts`](../../../../scripts/factory/baseline/replay/player.test.ts).

```sh
vp test run scripts/factory/baseline/replay
```

## What it does

The player has two halves, matching the coordinator and the client in plan section 3.

1. **Ingest (coordinator).** Events are taken in receive order and given a `seq`. A resend with the same emitter, emitter epoch and source sequence is dropped. An event from a superseded emitter epoch or turn epoch is kept as **late**: it shows in the developer trace and changes nothing else.
2. **Projection (client).** A fold over `seq` that a client can save as JSON and resume from its cursor. The PM view is derived from the projection and the current time.

Rules the player enforces, from plan section 3.2:

- Only a current action, a confirmed or reconciled effect, a decision or evidence advances the last useful action. Check-ins, claimed effects and unknown events do not.
- Actions from one emitter are ordered by source sequence, not arrival.
- Action age comes from runner time corrected by the measured clock offset. When the offset is unmeasured or outside tolerance the age is **unknown**, and the receive time is shown instead.
- Silence counts from the newest useful work whose time is known: corrected source time, or receipt for a live event. A replayed action of unknown age never moves it, so it can neither look like current work nor clear a warning. Once a later check-in makes that action's age known, its age counts.
- Across emitters, corrected source times decide when both are known. Otherwise a live action is the newer one and a replayed action never is.
- A wait whose close arrives before its open stays closed.
- Contact uses coordinator receive time and only a current-epoch check-in refreshes it. Actions, effects and stale-epoch events do not. Contact is lost at 30 seconds without a check-in, even if an action arrived at 29 seconds; the view then shows the time since the last check-in beside the last action and that action's own age. The first current-epoch check-in restores contact at once, a check-in exactly at the deadline counts as a recovery, and each gap is kept for the timeline. Losing contact does not fail, cancel or reassign work. (Decision S3, ruled by Fable 5.2 on 2026-12-05.)

## Done criteria

| Criterion                                                                | Where it is shown                                                                                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| All A-6 traces replay                                                    | First test: every fixture's 15, 30 and 120 second expectation holds                                                             |
| A reconnect halfway matches uninterrupted playback                       | Second test: every fixture, disconnected at the midpoint of its receipts, restored from saved JSON and replayed from its cursor |
| A ten-minute-old buffered action after a fresh heartbeat is shown as old | Third test, including a variant with an unmeasured clock, and the `buffered-old-action` fixture                                 |

The live worker captures in [A gate evidence](A-gate-evidence.md#live-worker-captures) replay through the same player, with the same reconnect check, in `harness/capture.test.ts`.

The `delivery-edge-cases` fixture covers out-of-order arrival, a duplicate resend, a wait closed before it opened, a claimed then confirmed effect, an unknown event, a runner restart with an unmeasured clock, and a late event from the old epoch.

## Not covered

- Steering commands and publication holds. Those belong to B1.
- Restoring a client whose cursor is older than the replay window. That is B1-6.
- Lease tokens. Fencing here uses the emitter and turn epochs only.
