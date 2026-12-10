# C1 Interruption Drill Runbook (R14 & R19)

This runbook documents how to execute and interpret the **C1-9 20-Interruption Drill Harness** (`R14` and `R19`) both in autonomous local loopback mode and during the scored multi-host external sign-off gate.

## Frozen Milestone Targets

| Target                        | Requirement                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **R14 · Recovery SLA**        | Every interruption reaches a visible recovery or reconciliation state within **5 minutes (`300_000 ms`)** measured on the coordinator monotonic clock. |
| **R14 · Duplicate Effects**   | **`0`** duplicate PRs, web preview publishes, or build submissions (`OutboundDispatcher` claims + readback).                                           |
| **R14 · Cross-Project Leaks** | **`0`** cross-project accesses across concurrent `project-alpha` and `project-beta` runs.                                                              |
| **R19 · Drill Split**         | Exactly **20 scripted interruptions**: **10 before** and **10 after** an external effect claim/dispatch.                                               |

## Running the Autonomous Loopback Drill

Run the deterministic unit/integration test suite (executes all 20 interruptions + cross-project suite):

```bash
pnpm --filter @t3tools/scripts exec vp test run factory/c1/drills/
```

Run the CLI directly to print the sanitized **§ 3.8 Gate Evidence Markdown Report**:

```bash
node scripts/factory/c1/drills/interruption-drill.ts
node scripts/factory/c1/drills/interruption-drill.ts --json
```

Run the C1-5 cross-project isolation suite standalone:

```bash
node scripts/factory/c1/drills/cross-project-suite.ts
```

## Interruption Matrix (20 Scripted Scenarios)

### Pre-Effect Interruptions (`pre-01` .. `pre-10`)

Interruptions injected **before** the external effect (`pr_create`, `web_preview_publish`, or `build_submit`) is claimed or dispatched:

1. `pre-01` · Worker `SIGKILL` mid-step before PR creation claim
2. `pre-02` · Lease expiry / network partition before web preview claim (stale worker late claim rejected with `stale_fence`)
3. `pre-03` · Simultaneous race acquire by two workers at the same millisecond before build submission
4. `pre-04` · Mid-step operator `drain` before PR creation (checkpoint + move with `preferred_worker_draining`)
5. `pre-05` · Mid-step operator `revoke` before web preview (immediate revoke + workspace wipe + reassign)
6. `pre-06` · Host `sleep` signal before build submission
7. `pre-07` · Host `screen_lock` signal on interactive slot before web preview
8. `pre-08` · Host `lost_capture_permission` before interactive web preview
9. `pre-09` · Host `simulator_contention` before iOS build submission
10. `pre-10` · Checkpoint-then-reassign across hosts before PR creation

### Post-Effect Interruptions (`post-01` .. `post-10`)

Interruptions injected **after** an external effect is claimed or dispatched, requiring `OutboundDispatcher` readback reconciliation: 11. `post-01` · Worker `SIGKILL` after PR creation sent remotely (ambiguous -> reconciled via readback, `0` duplicates) 12. `post-02` · Lease expiry / network partition after web preview sent (stale fence refused + readback confirms) 13. `post-03` · Simultaneous race acquire after build submission sent (loser blocked by `lease_conflict`, winner reconciles) 14. `post-04` · Mid-step `drain` after PR claim before remote send (readback sees `not_sent` -> single reclaim + dispatch) 15. `post-05` · Mid-step `revoke` after web preview sent (revoked worker fenced + wiped, reassigned host reconciles) 16. `post-06` · Host `sleep` after build submission sent 17. `post-07` · Host `screen_lock` after web preview claimed but dropped prior to remote send (`not_sent` -> reclaim once) 18. `post-08` · Host `lost_capture_permission` after PR creation sent 19. `post-09` · Host `simulator_contention` after iOS build submission sent 20. `post-10` · Checkpoint-then-reassign to another host after web preview sent

## External Multi-Host Gate Sign-Off (Required for C1 Exit)

Autonomous loopback runs prove deterministic fencing, checkpoint restore, readback reconciliation, and zero-leak isolation logic, **but do not substitute for the external C1 exit gate**. Before certifying C1:

1. Enroll a real **second macOS host** (`C1-6`) and verify two simultaneous PMs (`pm-alpha`, `pm-beta`) see only their own project work, artifacts, and simulator sessions.
2. Enroll a real **Linux React-Web host** (`C1-7`) following `docs/factory/c1/linux-web-worker.md` and run B2 web parity.
3. Execute `cross-project-suite.ts` on both physical macOS and Linux hosts to ratify `os_user_and_exclusive_slot` vs `one_worker_per_project`.
4. Run the live 20-interruption drill across the multi-host fleet and capture the **Gate Signer** signature in the generated § 3.8 Gate Evidence Table.
