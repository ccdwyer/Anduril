# Milestone F — Scoped Memory & Reviewed Improvement Operational Runbook

> **Governance Status:** `LOCAL_ONLY` — Autonomous unit, integration, and `R23` qualification checks verify local invariants only. External real-pilot evidence, authorized Project Owner approvals, and independent Gate Signer (`§ 3.8`) sign-off remain `PENDING_EXTERNAL`. No milestone gate (`B1`–`F`) is claimed as passed by this document.

---

## 1. Scoped Decision Memory Governance (`F-1`–`F-3`)

### 1.1 Hard Project-Boundary & Protection Enforcement

- Every indexed steering decision (`ScopedDecisionItem`) is bound strictly to a single `projectId`.
- Retrieval queries NEVER cross project boundaries, even under adversarial or prompt-injection query strings referencing another project identifier.
- Superseded decisions (`state !== "current"` or `supersededBy !== null`) are NEVER returned as current context.
- Conflicting active decisions sharing a `conflictGroupKey` are surfaced explicitly as `DecisionConflictPair` items rather than silently merged.
- Protection levels:
  - `project_standard`: readable by authorized project members.
  - `project_restricted`: readable ONLY by `owner`, `operator`, or `workflow_admin` roles on that project.

### 1.2 Per-Project Retrieval Disable Toggle

Operators or Project Owners can immediately disable decision memory retrieval for a specific project without altering other projects:

1. Invoke `factory.memory.setProjectRetrievalEnabled` with `{ projectId, enabled: false }`.
2. Verify subsequent `factory.memory.retrieveDecisions` calls for `projectId` return `{ retrievalEnabled: false, currentDecisions: [], conflicts: [] }`.
3. Re-enable with `{ projectId, enabled: true }` only after root-cause review completes.

### 1.3 `E-11` Cascading Purge Guarantees

- Deleting a decision (`factory.memory.deleteDecisionFromMemory`) or cascading an artifact deletion (`E-11` `DeletionHooksPort`) purges:
  1. The primary decision record,
  2. All derived FTS5 index tokens and query cache entries, and
  3. Linked artifact-to-decision edges.
- Any active `E-11` Legal Hold on a target blocks deletion until an authorized owner explicitly releases the hold.
- Every purge action records an immutable audit event in the tamper-evident hash-chained audit ledger (`AuditLogPort`).

---

## 2. Three-Way Disjoint Data Split Policy (`F-5`)

All improvement proposals and evaluations MUST reference an immutable `SplitManifestView` partitioning runs, fixtures, and projects into three strictly disjoint sets:

| Split Role           | Purpose                                          | Permitted Entities                   |
| -------------------- | ------------------------------------------------ | ------------------------------------ |
| `proposal_formation` | Failure clustering and candidate patch authoring | Historical runs & formation fixtures |
| `held_out_eval`      | Matched-case offline evaluation (`F-7`)          | Held-out runs & judging fixtures     |
| `canary_project`     | Single-project live canary rollout (`F-9`)       | Designated canary project IDs        |

### Invariants

- Any overlap of a run, fixture, or project across two roles is rejected immediately with `FactoryImprovementError(reason: "split_overlap_rejected")`.
- Every entity consumed during proposal creation, offline evaluation, or canary activation is verified via `DataSplitPort.assertEntityInRole(...)`.

---

## 3. Anti-Self-Blessing & Sanitization Guard (`F-6`)

Before any `ImprovementProposal` is persisted:

1. **Anti-Self-Blessing Rule:** Proposals MUST NOT target any run or fixture assigned to `held_out_eval`, nor any evaluator, grader, or judging fixture identifier (`self_blessing_refused`).
2. **Formation-Only Attribution:** Every `sourceRunId` cited by a proposal MUST belong strictly to `proposal_formation` in the referenced split manifest (`split_role_mismatch`).
3. **Mandatory Sanitization:** Payloads are scanned for secrets, tokens, private keys, and PII (`sanitization_failed`). Proposals requesting `cross_project_sanitized` scope are additionally rejected if raw project identifiers remain in the serialized patch.

---

## 4. Matched-Case Offline Evaluation (`F-7`)

Offline evaluation compares baseline (`old`) and candidate (`new`) on the **exact same matched cases** drawn strictly from `held_out_eval`.

### Non-Negotiable Acceptance Rules

| Condition                                                                                  | Verdict                                                                                          | Promotion Allowed?              |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------- |
| `candidateFalsePasses > baselineFalsePasses`                                               | `fail_false_pass_increase` (unconditional — even if cost drops 50% and false failures drop to 0) | **NO**                          |
| `matchedCaseCount < minRequiredCases` (default `5`)                                        | `inconclusive` (NEVER `pass`)                                                                    | **NO**                          |
| `candidateFalseFailures > baselineFalseFailures`                                           | `fail_regression`                                                                                | **NO**                          |
| Matched cases `>= minRequiredCases`, zero false-pass increase, no false-failure regression | `pass`                                                                                           | Only after `F-8` Owner approval |

All evaluation runs (`factory_offline_eval_runs`) and per-case matched diffs (`factory_offline_eval_case_pairs`) are persisted in SQLite under the independent `factory_evaluation_sql_migrations` ledger.

---

## 5. Owner Review Gate & Promotion Scopes (`F-8`)

- Proposals remain **advisory-only** until `F-7` produces `verdict: "pass"`.
- Only an actor holding the **`owner`** role on `projectId` (verified via `OrgRolePolicyPort`) may record an approval decision; `pm`, `developer`, `gate_approver`, `workflow_admin`, and `operator` roles are refused (`not_permitted`).
- Every owner decision is immutable in `factory_proposal_owner_decisions` (protected by SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers) and logged to `AuditLogPort`.
- Explicit typed `PromotionScope`:
  - `single_project`: limits promotion strictly to the designated canary project.
  - `cross_project_sanitized`: allowed ONLY when `proposal.requestedScope === "cross_project_sanitized"` AND `proposal.sanitizationVerified === true`. Widening a `single_project` proposal to `cross_project_sanitized` is rejected.

---

## 6. Single-Project Canary & Rollback Procedure (`F-9`)

### 6.1 Canary Activation & Isolation

1. Verify an approved `OwnerDecisionRecord` exists for `proposalId` (`owner_decision_required` if missing or rejected).
2. Verify `canaryProjectId` belongs strictly to `canary_project` in the proposal's split manifest (`canary_project_not_in_split` otherwise).
3. Persist the rollout in `factory_canary_rollouts` with an immutable `RollbackPointer` (`targetKind`, `targetRef`, `previousVersion`, `previousContentSha256`) guarded by `factory_canary_rollouts_immutable_rollback_pointer`.
4. `CanaryVersionOverridePort.resolveOverride(projectId, targetKind, targetRef)` returns:
   - `Option.some({ status: "active", version: candidateVersion, ... })` ONLY for `canaryProjectId`;
   - `Option.none()` for every non-canary project (zero blast radius).

### 6.2 Automatic Rollback on First False Pass

- Every canary run verdict is recorded in `factory_canary_verdicts`.
- On the **very first false pass** (`falsePassCount >= 1`), `CanaryController` atomically:
  1. Transitions the rollout to `status: "auto_rolled_back"` and records `ended_at_ms` & `rollback_reason`;
  2. Leaves `rollback_pointer_json` untouched;
  3. Routes `resolveOverride(canaryProjectId, targetKind, targetRef)` immediately to `{ status: "rolled_back", version: rollbackPointer.previousVersion, contentSha256: rollbackPointer.previousContentSha256 }`, causing `PromptTemplateStore` (`D-2`) and `PublishController` (`D-9`) to revert instantaneously even though the candidate version remains immutable in SQLite;
  4. Appends a tamper-evident audit event via `AuditLogPort`.

### 6.3 Manual Owner Rollback Procedure

1. From the Reviewed Improvement Dashboard (`ImprovementDashboardPanel`) or via `factory.improvement.rollbackCanary`, submit `{ projectId, rolloutId, reason }`.
2. Confirm rollout status transitions to `manual_rolled_back`, `resolveOverride` returns `status: "rolled_back"` pointing to `rollbackPointer.previousVersion`, and an audit event is recorded.
3. Generate the post-promotion outcome report (`factory.improvement.getOutcomeReport`) to preserve exact baseline vs promoted run counts before filing a follow-up investigation.

---

## 7. Post-Promotion Outcome Reporting (`F-10`)

`OutcomeReporter` computes and persists `PromotionOutcomeReport` rows in `factory_promotion_outcome_reports`, comparing:

- Exact `baselineRunCount` vs `promotedRunCount`,
- `baselineRecurrenceRate` vs `promotedRecurrenceRate`,
- `baselineFalsePasses` vs `promotedFalsePasses`,
- `baselineFalseFailures` vs `promotedFalseFailures`, and
- `baselineMeanCostUsd` vs `promotedMeanCostUsd`.

---

## 8. `§ 3.8` External Sign-Off Checklist (Part B — `PENDING_EXTERNAL`)

| Check ID  | Requirement                                                                                                                                          | Evidence Reference                                | Status             | Signer |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------ | ------ |
| `F-EXT-1` | Real-pilot memory retrieval isolation & disable toggle verified on non-synthetic repository                                                          | Audit export SHA-256 + query trace                | `PENDING_EXTERNAL` |        |
| `F-EXT-2` | `E-11` cascading purge verified end-to-end with legal-hold block and post-release tombstone                                                          | Audit seq IDs + FTS5 verification                 | `PENDING_EXTERNAL` |        |
| `F-EXT-3` | At least 2 real recurring failure classes processed through disjoint 3-way split, sanitized proposal, and matched-case offline eval (`R23`)          | `R23` evidence bundle SHA-256                     | `PENDING_EXTERNAL` |        |
| `F-EXT-4` | Authorized Project Owner approval recorded with explicit `PromotionScope` and rationale                                                              | `factory_proposal_owner_decisions` ID + audit seq | `PENDING_EXTERNAL` |        |
| `F-EXT-5` | Single-project canary isolation, automatic rollback on 1st false pass, and manual rollback verified with `PromptTemplateStore` / `PublishController` | Rollout IDs + outcome report IDs                  | `PENDING_EXTERNAL` |        |
| `F-EXT-6` | Independent Gate Signer (`§ 3.8`) review of sanitized evidence bundle                                                                                | Signed gate log                                   | `PENDING_EXTERNAL` |        |
