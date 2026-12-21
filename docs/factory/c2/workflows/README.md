# Milestone C2 Pilot Composed Workflows (Handoff to Milestone D · `R21`)

This directory freezes the **3 pilot composed workflow definitions** implemented by Milestone C2 (`C2-9`, `C2-10`, `C2-11`, `C2-12`) for handoff to Milestone D (`R21` reference graphs).

- **Machine-readable bundle:** [`pilot-workflows.json`](./pilot-workflows.json)
- **Server registry:** `apps/server/src/factory/workflows/PilotWorkflows.ts`
- **Automated loopback drill harness:** `scripts/factory/c2/composition-drills/composition-drills.ts`

---

## Frozen Guarantees

1. **Exact Version Pinning (`C2-9`):** Every synchronous child `Call` pins `{ workflowName, version }` and validates typed input/output against declared Effect schemas. Child calls never float to a newer version mid-run.
2. **Detached Deduplication & Independent Budgets (`C2-10`):** Every detached `Send Task` persists `parentCorrelationId`, `projectId`, and an N11 `dedupKey` enforced by SQLite `UNIQUE(dedup_key)`. Resending an identical `dedupKey` returns the existing `childRunId` and starts nothing. Each detached task tracks its own turns/duration/cost `WorkflowBudget` independently of its parent. It stops before a turn past its turn limit; spending and time are checked after each turn, so the turn that crosses them finishes. Time a turn spends waiting for a person's answer does not count.
3. **Zero-Deadlock Slot Handoff & Zero-Leak Cleanup (`C2-11`):** Parents holding a scarce interactive slot either release it (`release_before_call`) or transfer it atomically via C1 `SchedulerPort.transferSlot` (`transfer_to_child`) before invoking a child `Call`. `Effect.ensuring` cleanup guarantees `0` leaked slots, leases (`LeasePort.release`), or active holds on completion, cancellation, or timeout.
4. **Replay-Safe Outbound Effects (`C2-12`):** Every side effect across parent, child `Call`, and detached `Send Task` steps routes through B1 `OutboundDispatcher` under the deterministic composite key:
   ```text
   ${runId}:${stepId}:${logicalEffectName}:${attemptIntentRevision}
   ```
   Full replay of completed or mid-crash composed workflows creates **`0`** second claims in `factory_steering_effects`.

---

## The 3 Frozen Pilot Workflows

### 1. `feature-verified-preview` (`v1`)

```mermaid
flowchart LR
  P["feature-verified-preview@v1<br/>(Parent Feature Run)"]
  C["Call: factory.validation.verify-preview@v1<br/>slotHandoff: transfer_to_child<br/>timeout: 180s"]
  T["Send Task: factory.release.publish-notes@v1<br/>policy: independent<br/>budget: 8 turns / 120s / $1.50"]

  P -->|"sync Call (slot transfer)"| C
  P -->|"detached Send Task"| T
```

- **Trigger sources:** `manual`
- **Replay-safe effects:** `preview_publish`, `validation_report_comment`, `release_notes_publish`

### 2. `incident-triage-verify` (`v1`)

```mermaid
flowchart LR
  P["incident-triage-verify@v1<br/>(Intake Incident Triage & Fix)"]
  C["Call: factory.validation.verify-incident-fix@v1<br/>slotHandoff: release_before_call<br/>timeout: 120s"]

  P -->|"sync Call (release slot first)"| C
```

- **Trigger sources:** `bugsnag`, `sentry`, `manual`
- **Replay-safe effects:** `incident_fix_pr_create`, `incident_verification_post`

### 3. `timeout-cancel-recovery` (`v1`)

```mermaid
flowchart LR
  P["timeout-cancel-recovery@v1<br/>(Recovery Reference Graph)"]
  C["Call: factory.validation.simulator-smoke@v1<br/>slotHandoff: transfer_to_child<br/>timeout: 60s"]
  T1["Send Task: factory.telemetry.capture-diagnostics@v1<br/>policy: cancel_with_parent<br/>budget: 4 turns / 45s / $0.50"]
  T2["Send Task: factory.audit.record-recovery@v1<br/>policy: independent<br/>budget: 3 turns / 30s / $0.25"]

  P -->|"sync Call (sole simulator slot)"| C
  P -->|"detached (cascades on cancel)"| T1
  P -->|"detached (survives cancel)"| T2
```

- **Trigger sources:** `manual`, `bugsnag`, `sentry`
- **Replay-safe effects:** `simulator_smoke_artifact`, `recovery_audit_entry`

---

## Running the Autonomous Composition Drills

```bash
pnpm --filter @t3tools/scripts exec vp test run factory/c2/composition-drills/
```

For § 3.8 Gate Evidence Markdown output:

```bash
pnpm --filter @t3tools/scripts exec tsx factory/c2/composition-drills/composition-drills.ts
```

> **Gate Note:** Autonomous loopback drills verify local SQLite/Effect invariants only. Live multi-host pilot execution on the enrolled C1 fleet and formal Gate Signer sign-off remain required before closing Milestone C2.
