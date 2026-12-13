# Workflow runtime decision

**Defer Temporal for the current release.** Keep one owner for each run, the SQL-backed Factory interpreter. Keep the standalone install operable with SQLite and no workflow service. Revisit this decision if deployments need independent coordinators to take over long-running workflows automatically.

## What survives a restart

- [FactoryWorkflowInterpreter](../../apps/server/src/factory/interpreter/FactoryWorkflowInterpreter.ts) checks the pinned definition on resume and conditionally writes cursor and context. Its active-run set is local to one interpreter. A conditional checkpoint detects a competing write after work has started.
- [ControlFlowExecutor](../../apps/server/src/factory/interpreter/ControlFlowExecutor.ts) persists branch progress and pauses for decisions. [DurableApprovalResumeService](../../apps/server/src/factory/execution/DurableApprovalResumeService.ts) claims approval wakeups. A completed provider job may have no approval wakeup. The [builder journey](../../apps/server/src/factory/distributed/BuilderJourney.test.ts) illustrates two distinct operations, reconciling the receipt and replaying the step hook to materialize the candidate.
- [ProviderMeteredDispatcher](../../apps/server/src/factory/execution/ProviderMeteredDispatcher.ts) binds dispatch identity and input digest to a durable receipt. Git changes still require the right leased workspace. [StepGovernance](../../apps/server/src/factory/interpreter/StepGovernance.ts) can add node usage before the cursor advances. Replaying that interval can count usage twice even when the money ledger charges once.
- [QueueClient](../../apps/server/src/factory/distributed/QueueClient.ts) can move jobs to PostgreSQL. Sharing a queue does not transfer the interpreter checkpoint, local Git lease, or accounting authority to a second coordinator.

## Recovery boundary

[RemoteResume](../../apps/server/src/factory/execution/RemoteResume.ts) runs after receipt reconciliation when Factory and execution are enabled. It selects pre-boot terminal builder or reviewer steps with a linked starter, matching actor, settled charge and successful queue job. It waits for an active lease to expire. A write transaction rechecks the cursor and current authority, invokes the ordinary leased hook and synchronizes the workflow and outer receipt. The 30-second timeout limits this transaction, though concurrent SQLite writers can still wait during Git work. If Git commits and SQL rolls back, the next scan can recognize the dispatch-owned commit.

The offline builder fixture exercises this interruption with both queue backends. It simulates a lost coordinator by disposing the first runtime after acceptance and opening its database again. The reviewer fixture uses a replacement step handler. Neither establishes cross-host failover. Nonterminal steps, partial budget credits and fan-out cursors still require investigation before resuming.

## Where Temporal would help

Temporal [replays workflow history](https://docs.temporal.io/workflow-execution) and provides [Signals and Updates](https://docs.temporal.io/develop/typescript/workflows/message-passing) for durable interactions. This could replace custom wakeup scheduling and recovery scans. A failed coordinator could yield to another worker with access to the necessary state. That requires operating a service and workers even for the standalone path, or maintaining two supported runtimes.

[Deterministic replay](https://docs.temporal.io/workflow-definition) would require separating graph transitions from SQL reads, clocks, Git and provider calls. Pinning graph JSON alone cannot keep old histories compatible when interpreter behavior changes. [Activities can retry after an unreported completion](https://docs.temporal.io/activity-definition). Keep dispatch identity, input checks, idempotent accounting, candidate provenance and approval authorization inside the activity boundary. Pass opaque references through history and keep prompts, patches and credentials in the existing protected stores.

## Immediate work and reversal criteria

1. Recover only an exact interrupted remote step with proven ownership and result. Reject ambiguous local side effects, changed cursors, revoked authority, outstanding decisions and previously credited usage. Make usage idempotent per logical occurrence before widening recovery.
2. Run the same fault matrix against the interpreter and a disposable Temporal prototype if cross-host takeover becomes a requirement. Kill the coordinator after pickup, settlement, Git commit, budget credit and approval consumption. Race two successors, change the deployed graph implementation, revoke a member and lose the workspace. Require one debit, one usage credit, one candidate and no unauthorized dispatch. Ambiguous cases must visibly stop.
3. Adopt only if the prototype also replays prior histories across upgrades, wakes a delayed run after host loss within the agreed recovery objective, and meets the team's measured deployment and operating budget where the interpreter falls short. Record latency, recovery failures and operator interventions under the same load. No comparative benchmark has been run.
4. If adopted, route only new opted-in runs to Temporal. Persist ownership before scheduling, deduplicate starts by run ID, drain existing runs on their original interpreter and roll back by routing new starts back. Never run two writers against one live run.
