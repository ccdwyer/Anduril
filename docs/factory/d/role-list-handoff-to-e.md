# Milestone D → Milestone E Handoff: Frozen Project Role Matrix (`E-5`)

**Status:** Frozen Milestone D Role Matrix (Awaiting Gate Signer Ratification — `PENDING_EXTERNAL` before Milestone E begins)  
**Authoritative Contracts:**

- `packages/contracts/src/factoryRoles.ts` (`FactoryProjectRole`, `ProjectAccessAction`)
- `packages/contracts/src/factoryAuthoring.ts` (`EditorRoleSummary`, `FACTORY_AUTHORING_WS_METHODS.listEditorRoles`)
- `apps/web/src/factory/authoring/AdminRouteGuard.tsx` (`isWorkflowAuthoringAdmin`, `canRemoveApprovalGates`)

---

## 1. Frozen Role List (6 Project-Scoped Roles)

Milestone D freezes the exact set of 6 `FactoryProjectRole` values assumed by the workflow authoring editor, approval gates, and PM chat separation. Milestone E (`E-5` `OrgRolePolicyEngine`) **must** seed its default project-scoped policy table directly from this matrix without renaming or silently widening any authoring permission:

1. `pm`
2. `developer`
3. `gate_approver`
4. `workflow_admin`
5. `operator`
6. `owner`

---

## 2. Authoring & Editor Capability Matrix (`D-6` / `D-10`)

Matches Wave 0 `FROZEN_EDITOR_ROLE_SUMMARIES` and `AdminRouteGuard.tsx`:

| Role             | `canViewEditor` | `author_workflow` | `publish_workflow` | `edit_prompt_templates` | `remove_approval_gate` | `canApproveGate` (`approve`) | Operational Summary                                                                                                                                                 |
| ---------------- | :-------------: | :---------------: | :----------------: | :---------------------: | :--------------------: | :--------------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pm`             |     **No**      |      **No**       |       **No**       |         **No**          |         **No**         |           **Yes**            | Product manager: submits/steers requests strictly in chat and approves gates; zero editor access.                                                                   |
| `developer`      |     **No**      |      **No**       |       **No**       |         **No**          |         **No**         |            **No**            | Project developer: steers work and publishes previews; zero editor access.                                                                                          |
| `gate_approver`  |     **No**      |      **No**       |       **No**       |         **No**          |         **No**         |           **Yes**            | Dedicated gate approver: authorized to resolve `approval_gate` decision cards; zero editor access.                                                                  |
| `workflow_admin` |     **Yes**     |      **Yes**      |      **Yes**       |         **Yes**         |         **No**         |            **No**            | Workflow administrator: authors/validates/dry-runs/publishes/rolls back workflows and creates prompt template versions; **cannot** remove or weaken approval gates. |
| `operator`       |     **Yes**     |      **Yes**      |      **Yes**       |         **Yes**         |         **No**         |            **No**            | Fleet & platform operator: manages worker fleet, intake, and workflow authoring; **cannot** remove or weaken approval gates.                                        |
| `owner`          |     **Yes**     |      **Yes**      |      **Yes**       |         **Yes**         |        **Yes**         |           **Yes**            | Project owner: full workflow authoring, prompt template versioning, gate approval, and `remove_approval_gate` authority.                                            |

---

## 3. Complete `ProjectAccessAction` Permission Matrix (All 12 Actions)

All actions are strictly **project-scoped** (`projectScoped: true` in Milestone E `OrgRolePolicyRule`):

| `ProjectAccessAction`   |  `pm`  | `developer` | `gate_approver` | `workflow_admin` | `operator` | `owner` |
| ----------------------- | :----: | :---------: | :-------------: | :--------------: | :--------: | :-----: |
| `read_request`          |  Yes   |     Yes     |       Yes       |       Yes        |    Yes     |   Yes   |
| `steer`                 |  Yes   |     Yes     |       No        |        No        |    Yes     |   Yes   |
| `approve`               |  Yes   |     No      |       Yes       |        No        |     No     |   Yes   |
| `read_artifact`         |  Yes   |     Yes     |       Yes       |       Yes        |    Yes     |   Yes   |
| `read_snapshot`         |  Yes   |     Yes     |       No        |        No        |    Yes     |   Yes   |
| `publish_preview`       |   No   |     Yes     |       No        |        No        |    Yes     |   Yes   |
| `manage_fleet`          |   No   |     No      |       No        |        No        |    Yes     |   Yes   |
| `manage_intake`         |  Yes   |     No      |       No        |       Yes        |    Yes     |   Yes   |
| `author_workflow`       | **No** |   **No**    |     **No**      |     **Yes**      |  **Yes**   | **Yes** |
| `publish_workflow`      | **No** |   **No**    |     **No**      |     **Yes**      |  **Yes**   | **Yes** |
| `remove_approval_gate`  | **No** |   **No**    |     **No**      |      **No**      |   **No**   | **Yes** |
| `edit_prompt_templates` | **No** |   **No**    |     **No**      |     **Yes**      |  **Yes**   | **Yes** |

---

## 4. Non-Negotiable Enforcement Boundaries Handed Off to Milestone E (`E-5`)

1. **Server-Side Enforcement First:** UI hiding (`AdminRouteGuard.tsx` returning `null` for `pm`, `developer`, `gate_approver`) is defense-in-depth only. Every authoring RPC (`FACTORY_AUTHORING_WS_METHODS`), template RPC (`FACTORY_TEMPLATE_WS_METHODS`), and HTTP export route (`GET /api/factory/authoring/workflows/:workflowId/versions/:version/export`) **must** reject unauthorized callers server-side with `403 authoring_forbidden`.
2. **Strict Project Isolation:** Holding `workflow_admin`, `operator`, or `owner` on `project-a` confers **zero** read, draft, publish, rollback, export, or template rights on `project-b`. Only an explicit deployment-wide `globalOperator` principal may span projects.
3. **Approval-Gate Removal & Weakening Protection (`D-6`):**
   - Server-side save/publish diffing inspects every `approval_gate` node against the base version.
   - Removing an `approval_gate` node OR lowering `approvalGate.requiredRole` along the role strength lattice (`developer (1) < pm (2) < gate_approver (3) = workflow_admin (3) < operator (4) < owner (5)`) **must** fail with `approval_gate_removal_forbidden` unless the caller holds `remove_approval_gate` (`owner` or explicit `E-5` override).
4. **Zero Authoring RPC Traffic on PM Views:** `FactoryDPanels.tsx` checks `isWorkflowAuthoringAdmin(actorRoles)` before mounting connected queries so PM sessions neither render authoring UI nor generate spurious `403` authoring calls.
5. **Audit Attribution Continuity (`E-11`):** Every publish, rollback, draft save, template version creation, and approval-gate change carries `actorId: SteeringAuthorId` so Milestone E's tamper-evident audit log links every authoring mutation to a principal.

---

## 5. Milestone E Entry Ratification Sign-Off

| Sign-Off Item                                                            | Status             |
| ------------------------------------------------------------------------ | ------------------ |
| Frozen 6-role matrix matches `packages/contracts/src/factoryRoles.ts`    | Verified (Local)   |
| Server-side PM `403 authoring_forbidden` & UI `AdminRouteGuard` verified | Verified (Local)   |
| Gate Signer ratification for Milestone E (`E-5`) handoff                 | `PENDING_EXTERNAL` |
