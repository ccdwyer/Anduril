# Milestone D — Declarative Workflow Schema (`WorkflowDefinitionV1`)

**Status:** Wave 1 Reference Specification (N13 Data-Not-Code Invariant; Milestone D Exit Gate `PENDING_EXTERNAL`)  
**Canonical Contract:** `packages/contracts/src/factoryAuthoring.ts` & `packages/contracts/src/factoryPromptTemplates.ts`

---

## 1. N13 Data-Not-Code Invariant

Upstream T3 workflows are trusted in-process TypeScript modules executed by the upstream workflow runtime (`apps/server/src/workflows/WorkflowRuntime.ts`). Factory declarative workflow definitions (`WorkflowDefinitionV1`) follow the **N13 data-not-code invariant**:

1. **Definitions are strictly declarative JSON/YAML data** validated against `WorkflowDefinitionV1` and executed by one factory-owned interpreter (`factory.declarative.interpreter`).
2. **Inline executable code is forbidden (`D-4`).** Neither workflow fields nor `extensions` may embed executable JavaScript/TypeScript source, eval strings, or arbitrary handlers.
3. **Custom trusted scripts stay trusted scripts.** When a declarative workflow invokes an operator-approved script, it references it strictly via an opaque `TrustedActionRef`:
   - `(actionId, version, contentSha256, displayLabel, editable: false)`
   - The visual canvas renders these nodes as locked, non-editable cards (`TrustedActionNodeCard.tsx`), and the interpreter verifies `contentSha256` against the operator registry before invoking the script.

---

## 2. Top-Level `WorkflowDefinitionV1` Structure

| Field             | Type                                               | Required | Semantics                                                                                                       |
| ----------------- | -------------------------------------------------- | -------: | --------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | `1`                                                |      Yes | Fixed schema version literal.                                                                                   |
| `workflowId`      | `WorkflowDefId` (branded non-empty string)         |      Yes | Stable workflow identifier within a project.                                                                    |
| `version`         | `PositiveInt` (`>= 1`)                             |      Yes | Monotonic immutable version number once published (`D-1` / `D-9`).                                              |
| `projectId`       | `ProjectId`                                        |      Yes | Owning project boundary (`D-10` / `E-5`).                                                                       |
| `name`            | `TrimmedNonEmptyString`                            |       No | Human-readable display title.                                                                                   |
| `description`     | `string`                                           |       No | Human-readable operational description.                                                                         |
| `entryNodeId`     | `WorkflowNodeId`                                   |      Yes | Starting node ID; must exist in `nodes`.                                                                        |
| `pinnedTemplates` | `Record<string, PositiveInt>`                      |      Yes | Exact `(templateId -> version)` pins for B1/B2 prompt templates (`D-2`).                                        |
| `nodes`           | `ReadonlyArray<WorkflowGraphNode>`                 |      Yes | Discriminated union of the 8 node kinds. `nodeId`s are immutable within a published version.                    |
| `edges`           | `ReadonlyArray<WorkflowGraphEdge>`                 |      Yes | Directed edges connecting `fromNodeId -> toNodeId`.                                                             |
| `layout`          | `Record<WorkflowNodeId, { x: number, y: number }>` |      Yes | Canvas coordinates preserved losslessly across round-trips (`D-3`).                                             |
| `extensions`      | `Record<string, Schema.Json>`                      |       No | Arbitrary JSON metadata preserved 100% losslessly across canvas load/save and canonical export (`R21` / `D-3`). |

---

## 3. Common Node Fields (`workflowNodeCommonFields`)

Every node in `nodes[]` carries:

- `nodeId: WorkflowNodeId` — Unique and immutable within a published version (safe across server restarts/replays).
- `label: TrimmedNonEmptyString` — Display name shown on the canvas.
- `description?: string` — Optional operator note.
- `requiredCapabilities?: ReadonlyArray<WorkerCapability>` — Worker capability tags checked before scheduling (`os.macos`, `os.linux`, `browser.chromium`, `ios.simulator`, `node.build`, `xcode.build`, `capture.window`, or custom tags).
- `requiredPool?: "interactive" | "headless"` — Explicit slot pool partition (`D-6`).
- `budget?: StepBudgetSpec` — Per-step hard limits (`D-6`):
  - `maxTurns: PositiveInt`
  - `maxDurationMs: PositiveInt`
  - `maxCostUsd: number` (`>= 0`)
- `extensions?: Record<string, Schema.Json>` — Unknown per-node metadata preserved losslessly (`D-3`).

---

## 4. The 8 Declarative Node Kinds

| Kind             | Purpose                                                                                                              | Kind-Specific Fields                                                                                                                                                               | Key Safety Invariant                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `step`           | Invokes a single managed agent step (`refiner`, `builder`, `reviewer`, `verifier`, `planner`, `steering-classifier`) | `templateId?: ManagedPromptTemplateId`, `role?: string`                                                                                                                            | Template version pinned at launch via `pinnedTemplates` (`D-2`).                                                                                                 |
| `call`           | Version-pinned synchronous child workflow invocation (C2 `WorkflowCompositionPort.callChild`)                        | `callTarget: { workflowName, version }`, `timeoutMs: PositiveInt`, `slotHandoff: "none" \| "release_before_call" \| "transfer_to_child"`, `childRequiresInteractiveSlot?: boolean` | Child never floats to latest mid-run; validator rejects `interactive_slot_deadlock` when `childRequiresInteractiveSlot: true` and `slotHandoff: "none"` (`D-5`). |
| `send_task`      | Detached asynchronous task dispatch (C2 `WorkflowCompositionPort.sendTask`)                                          | `taskTarget: { workflowName, version }`, `cancellationPolicy: "independent" \| "cancel_with_parent"`, `taskBudget: WorkflowBudget`, `correlationKey?: string`                      | Carries explicit independent turns/duration/cost budget and cancellation policy (`D-5`).                                                                         |
| `branch`         | Conditional control-flow routing                                                                                     | `conditionExpr: TrimmedNonEmptyString`, `defaultEdgeTarget?: WorkflowNodeId`                                                                                                       | Deterministic declarative expression; no arbitrary code eval.                                                                                                    |
| `fanout`         | Bounded parallel branch fan-out                                                                                      | `fanOutBounds: { maxBranches: PositiveInt, maxConcurrency: PositiveInt, joinNodeId: WorkflowNodeId }`                                                                              | `fanOutBounds` is required & non-optional; unbounded fan-out is statically rejected (`D-5`).                                                                     |
| `join`           | Synchronization barrier matching a `fanout`                                                                          | `fanOutNodeId: WorkflowNodeId`, `joinPolicy?: "all" \| "fail_fast"`                                                                                                                | Validator requires 1:1 pairing with a `fanout` node (`unmatched_join`).                                                                                          |
| `approval_gate`  | Blocks workflow progression via B1 `SteeringDecisionCard` until approved                                             | `approvalGate: { gateId, requiredRole, promptTitle, promptBody?, removableOnlyWithPermission: "remove_approval_gate" }`                                                            | Removing or weakening an approval gate is refused unless caller holds `remove_approval_gate` (`D-6`).                                                            |
| `trusted_action` | Opaque reference to an operator-registered trusted script                                                            | `trustedAction: { actionId, version, contentSha256, displayLabel, editable: false }`                                                                                               | Locked on canvas; SHA-256 verified against registry before execution (`D-4` / N13).                                                                              |

---

## 5. Edges, Layout & Lossless Round-Trip (`D-3` / `R21`)

Each edge in `edges[]` has:

```json
{
  "edgeId": "edge:step-build->call-verify",
  "fromNodeId": "step-build",
  "toNodeId": "call-verify",
  "label": "verified",
  "condition": "pass",
  "extensions": {
    "x.edge.priority": 1
  }
}
```

`GraphSerializer.ts` (`loadDefinitionToCanvas` / `serializeCanvasToDefinition`) enforces:

1. **100% lossless preservation** of workflow-level `extensions`, per-node `extensions`, per-edge `extensions`, `layout` coordinates (including orphaned layout keys), `pinnedTemplates`, and node/edge ordering.
2. **Immutable `nodeId` enforcement** — renaming a node ID within a version is rejected.
3. **Opaque `trusted_action` lock** — attempting to edit `actionId`, `version`, `contentSha256`, `displayLabel`, or `editable` on a `trusted_action` node throws immediately.
4. **Canonical deterministic export** — `exportDefinition` and client export produce sorted-key JSON or YAML with a deterministic SHA-256 digest (`canonicalSha256`).

---

## 6. Versioned Prompt Templates (`D-2`)

Managed template IDs (`ManagedPromptTemplateId`):

- B1: `refiner`, `builder`, `steering-classifier`
- B2: `reviewer`, `verifier`, `planner`

Rules:

- Editing a template always creates a new immutable `version + 1` record with its `contentSha256`, `authorId`, and `createdAtMs`.
- On run start, the interpreter pins exact `(templateId, version, contentSha256)` rows for that run; active runs never observe subsequent template edits.

---

## 7. Optimistic Concurrency, Publish & Rollback (`D-7` / `D-9`)

- **Draft CAS (`D-7`):** Draft saves include `expectedBaseVersion` (and optional `expectedDraftRevision`). A stale save or publish fails with `FactoryAuthoringError(reason: "draft_conflict")` carrying `WorkflowDraftConflict`:
  - `draftId`, `expectedBaseVersion`, `currentLatestVersion`, and exact `diffEntries: ReadonlyArray<WorkflowStructuralDiffEntry>` rendered by `DraftConflictModal.tsx`.
- **Immutable Publishing & Rollback (`D-9`):**
  - Published versions (`v1`, `v2`, ...) are immutable (`UPDATE`/`DELETE` forbidden).
  - Publishing `v2` or rolling back the active pointer to `v1` updates only the active pointer for new runs.
  - Every in-flight `v1` run stores `(workflowId, version, canonicalSha256, pinnedTemplates, nodeIds)` at launch and finishes strictly under `v1` across publishes, rollbacks, and restarts.

---

## 8. Static Validation Issue Codes & Sandboxed Dry Run (`D-5`, `D-6`, `D-8`)

Static validation (`WorkflowValidationIssueCode`) checks:

- Graph structure: `missing_entry_node`, `duplicate_node_id`, `duplicate_edge_id`, `dangling_edge_ref`, `unreachable_node`, `cycle_detected`
- Bounded control flow & slots: `unbounded_fanout`, `unmatched_join`, `interactive_slot_deadlock`
- Data-not-code & references: `dangling_template_ref`, `dangling_trusted_action_ref`, `trusted_action_hash_mismatch`, `inline_code_forbidden`
- Governance: `approval_gate_removal_forbidden`, `invalid_budget`, `invalid_node_config`

Sandboxed Dry Run (`D-8`) executes a draft or published version with synthetic credentials, fake effect receipts, and blocked external egress (`DryRunReport.sandboxIsolationVerified`, `blockedEgressAttempts`), independently audited by the external loopback tripwire (`scripts/factory/d/tripwire/`).
