# Baseline · Activity replay and wait baselines

Milestone A, tickets A-6 to A-9 of the software factory engineering plan (revision 2, December 5, 2026). Code, tests, fixtures and captures live in [`scripts/factory/baseline/replay`](../../../../scripts/factory/baseline/replay).

| Ticket | Result                                                                                             | Doc                              |
| ------ | -------------------------------------------------------------------------------------------------- | -------------------------------- |
| A-6    | Six synthetic fixtures with the PM state at 15, 30 and 120 s. Sanitization review pending.         | [A-6](A-6-fixtures.md)           |
| A-7    | Fixture player; all fixtures replay, reconnect halfway matches, a buffered old action shows as old | [A-7](A-7-fixture-player.md)     |
| A-8    | In-phase silence reproduced on an isolated stock runtime: 53.2 s and 120.2 s with no event         | [A-8](A-8-live-silence.md)       |
| A-9    | Every class below 30 observations: cold-start limits only                                          | [A-9](A-9-wait-distributions.md) |

```sh
vp test run scripts/factory/baseline/replay
node scripts/factory/baseline/replay/report.ts
```

## Provenance rules

- **Synthetic** fixtures are fabricated and live in `fixtures.ts`.
- **Live** captures are measurements from an isolated runtime and live in `captures/`. They are exported with structural fields only.
- The two are never mixed. A-9 reports them in separate rows.
- No private trace was read, copied or exported.

## Missing evidence

| Evidence the plan expects                                                                             | Status                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorized or sanitized private-branch traces of the write silence and the 16-verify / 17-build cycle | **Not available.** Both classes are covered by fabricated fixtures. The silence is also reproduced live (A-8). The 16/17 cycle has no live trace. |
| Second-person confirmation that no secret or customer data remains (A-6)                              | **Pending.** No reviewer has signed.                                                                                                              |
| Live capture of visible GUI interaction                                                               | **Not captured.** No physical simulator or desktop session was used. The GUI fixture is fabricated.                                               |
| Live dead-worker and hung-worker captures                                                             | **Not captured.** Fabricated fixtures only.                                                                                                       |
| Codex measurements                                                                                    | **Not run.** Only the Claude adapter was measured.                                                                                                |
| 30 observations per wait class (A-9)                                                                  | **Not reached.** The largest live class has 2.                                                                                                    |
| Monotonic timing of live waits (plan section 3.8)                                                     | **Missing.** Live durations are wall-clock deltas of server timestamps.                                                                           |
| Live build, test, install and link waits                                                              | **None.** A-8 ran no build.                                                                                                                       |
