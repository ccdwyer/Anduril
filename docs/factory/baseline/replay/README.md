# Baseline · Activity replay and wait baselines

Milestone A, tickets A-6 to A-9 of the software factory engineering plan (revision 2, December 5, 2026). Code, tests, fixtures and captures live in [`scripts/factory/baseline/replay`](../../../../scripts/factory/baseline/replay).

| Ticket | Result                                                                                                                       | Doc                              |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| A-6    | Six synthetic fixtures, plus live captures of all four fixture classes on public templates. Sanitization review pending.     | [A-6](A-6-fixtures.md)           |
| A-7    | Fixture player; all fixtures and live captures replay, reconnect halfway matches, a buffered old action shows as old         | [A-7](A-7-fixture-player.md)     |
| A-8    | In-phase silence reproduced on an isolated stock runtime: Claude 53.2 s and 120.2 s, Codex 5,718.8 s, with no event          | [A-8](A-8-live-silence.md)       |
| A-9    | Live monotonic samples for build, test, lint and install waits; every class below 30 observations, so cold-start limits only | [A-9](A-9-wait-distributions.md) |
| A gate | What this lane adds to the A gate, findings for A-11 and B1, and what is still missing                                       | [A gate](A-gate-evidence.md)     |

```sh
vp test run scripts/factory/baseline/replay
node scripts/factory/baseline/replay/report.ts
```

## Provenance rules

- **Synthetic** fixtures are fabricated and live in `fixtures.ts`.
- **Live** captures are measurements and live in `captures/`: stock-runtime traces exported with structural fields only, and worker captures in `captures/worker/` made by [`harness/`](../../../../scripts/factory/baseline/replay/harness) on public templates with fabricated tests.
- The two are never mixed. A-9 reports them in separate rows.
- No private trace was read, copied or exported. No credential was used.
- What a second person must check is listed in [sanitization-review.md](sanitization-review.md).

## Missing evidence

| Evidence the plan expects                                                                             | Status                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorized or sanitized private-branch traces of the write silence and the 16-verify / 17-build cycle | **Not available.** The silence is reproduced live on Claude and Codex (A-8). The cycle's shape is captured live on a public template, not from the original trace.                                                                       |
| Second-person confirmation that no secret or customer data remains (A-6)                              | **Pending.** No reviewer has signed. The files and checks are listed in [sanitization-review.md](sanitization-review.md).                                                                                                                |
| Live capture of visible GUI interaction                                                               | **Partial.** Headless Chromium on a public template. No simulator or visible display was used.                                                                                                                                           |
| Live dead-worker and hung-worker captures                                                             | **Captured** on public templates.                                                                                                                                                                                                        |
| Codex measurements                                                                                    | **One A-8 turn.** The worker captures do not involve a provider.                                                                                                                                                                         |
| 30 observations per wait class (A-9)                                                                  | **Not reached.** The largest class has 10.                                                                                                                                                                                               |
| Monotonic timing of live waits (plan section 3.8)                                                     | **Worker captures: yes.** The A-8 silences are still wall-clock deltas of server timestamps.                                                                                                                                             |
| Live build, test, install and link waits                                                              | **Template samples only.** Exploratory inputs from the public templates; the pilot-project build, test and lint samples register § 3.3 asks for are still missing. No simulator boot or install was measured; A-10's timings are reused. |
