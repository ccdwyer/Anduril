# Milestone D — Live Admin Pilot Guide & Task Scripts (`D-11` / `D-10`)

**Gate Status:** `PENDING_EXTERNAL` — This guide defines the required human admin pilot (`D-11`) and PM chat-only separation walkthrough (`D-10`) needed before Milestone D's § 3.8 Gate Evidence Report can be signed off. Autonomous local checks (`R21` round-trip harness, unit/browser suites, tripwire) do **not** substitute for live human execution.

---

## 1. Pilot Objectives & Exit Criteria

To close `D-11` and `D-10` under `R21`:

1. **Admin No-Code Authoring (`D-11`):** An actual admin pilot participant (`workflow_admin`, `operator`, or `owner` role) authors, validates, dry-runs, publishes, and executes **2 workflows without writing code**:
   - **Workflow 1:** Includes a version-pinned synchronous child **`Call`** (with explicit interactive slot handoff), an **`Approval Gate`**, a per-step budget (`StepBudgetSpec`), and an opaque operator-registered **`Trusted Action`**.
   - **Workflow 2:** Includes a detached **`Send Task`** (with independent turns/duration/cost budget and cancellation policy), plus a live **Publish `v2` → Rollback to `v1`** drill while a `v1` run is in flight, and a **concurrent-edit conflict** check (`DraftConflictModal`).
2. **PM Chat-Only Experience (`D-10`):** A PM participant (`pm` role) completes a request executed by one of the admin-authored workflows **strictly in chat**, confirming zero workflow editor entry points or controls appear in the PM UI and confirming server-side `403 authoring_forbidden` on direct authoring endpoints.
3. **Friction & Help-Point Logging:** Every help point, confusing label, or validation error encountered by the admin participant is logged in Section 5 below.

---

## 2. Environment & Role Prerequisites

Use generic deployment placeholders when recording evidence (never include personal filesystem paths, real credentials, or private project names in signed reports):

- **Pilot Project ID:** `example-project`
- **Factory Coordinator URL:** `https://factory.example.internal`
- **Participants & Assigned Project Roles:**
  - **Admin A (`actor:admin-pilot-1`):** `workflow_admin` (tests authoring, publishing, template versioning, and protected approval-gate guard)
  - **Admin B (`actor:admin-pilot-2`):** `owner` (used for concurrent-edit conflict drill and optional `remove_approval_gate` verification)
  - **PM Participant (`actor:pm-pilot-1`):** `pm` (chat-only request submission and approval-gate sign-off; zero authoring access)
- **Pre-Registered Trusted Actions (Operator Setup):**
  - `action.factory.publish-preview-bundle` (`v1`)
  - `action.factory.release-slot-audit` (`v2`)
- **Pre-Installed C2 Child/Detached Targets:**
  - `factory.validation.verify-preview@v1`
  - `factory.release.publish-notes@v1`

---

## 3. Task Script 1 — No-Code Workflow with Version-Pinned `Call`

**Target Workflow ID:** `admin-nocode-feature-call`  
**Role:** Admin A (`workflow_admin`)  
**Rule:** Zero code edits, zero JSON hand-editing — use only the visual canvas UI.

1. **Open Authoring Canvas:**
   - Sign in as Admin A on `example-project` and click **Open workflow canvas** in the Admin Workflow Authoring bar.
   - Confirm the canvas palette lists all 8 node kinds (`step`, `call`, `send_task`, `branch`, `fanout`, `join`, `approval_gate`, `trusted_action`).
2. **Build the Graph Visually:**
   - Configure the entry `step` node (`Build Feature`): select `builder` prompt template, set slot pool `interactive`, enable capability `os.macos`, and add a `StepBudgetSpec` (`maxTurns: 10`, `maxDurationMs: 180000`, `maxCostUsd: 2.00`).
   - Click **`+ call`** to add a child Call node:
     - Set Target Workflow: `factory.validation.verify-preview`, Version: `1`.
     - Set Timeout: `120000` ms.
     - Check **Child requires interactive slot** and select Slot Handoff: **`transfer_to_child`**.
   - Click **`+ approval_gate`** to add an Approval Gate node:
     - Set Gate ID: `gate:admin1-preview`, Required Approver Role: `pm`, Prompt Title: `Approve verified preview`.
     - Verify the inspector displays `remove_approval_gate: required (protected)` and disables the **Remove** button for `workflow_admin`.
   - Select `Publish Preview Bundle (v1)` in the trusted-action picker and click **`+ trusted_action`**:
     - Verify the node renders with the **Locked · Trusted Action** badge, `actionId`, `v1`, and truncated SHA-256, and that clicking it in the inspector shows zero editable script fields.
   - Connect edges in order using the edge toolbar: `step → call → approval_gate → trusted_action`.
3. **Validate, Dry Run & Publish `v1`:**
   - Click **Save draft**, then click **Validate** → confirm `Validation passed`.
   - Click **Dry run** → confirm `passed` and `Sandbox isolated · 0 blocked egress`.
   - Click **Publish v1** → confirm Active version becomes `v1`.
   - Click **Export YAML** and **Export JSON** → confirm deterministic declarative output with zero inline code.
4. **Execute & Verify:**
   - Trigger `admin-nocode-feature-call@v1` from `example-project` and observe the pinned `Call` execution and PM approval gate card in chat.

---

## 4. Task Script 2 — No-Code Workflow with Detached `Send Task` + Conflict & Rollback Drill

**Target Workflow ID:** `admin-nocode-detached-rollback`  
**Roles:** Admin A (`workflow_admin`) & Admin B (`owner`)

1. **Author & Publish `v1`:**
   - Add a `step` node (`Prepare Release Candidate`, pool `headless`, budget `maxTurns: 8`, `maxDurationMs: 120000`, `maxCostUsd: 1.50`).
   - Click **`+ send_task`** to add a detached Send Task node:
     - Set Target Workflow: `factory.release.publish-notes`, Version: `1`.
     - Set Cancellation Policy: **`independent`**.
     - Set Task Budget: `6` turns, `90000` ms, `$1.00`.
   - Attach `Verify Zero-Leak Slot Cleanup (v2)` via **`+ trusted_action`**.
   - Connect `step → send_task → trusted_action`.
   - Click **Validate** → **Dry run** → **Publish v1**.
2. **Versioned Prompt Template Check (`D-2`):**
   - Switch to the **Prompt Templates** tab, select `builder`, add a change note, and click **Save as v2**.
   - Verify immutable version history shows both `v1` and `v2` with distinct SHA-256 digests, and pin `v2` only when ready.
3. **Concurrent-Edit Conflict Check (`D-7`):**
   - Have Admin A and Admin B both load `v1` into drafts.
   - Admin B updates `Prepare Release Candidate` `maxTurns` to `12` and clicks **Save draft** + **Publish v2**.
   - Admin A makes a competing edit on stale `baseVersion: 1` and clicks **Save draft**.
   - Confirm **`DraftConflictModal`** opens showing `expected base v1, latest is v2` and the exact structural diff entries (`budget_modified`) with zero silent overwrites.
   - Admin A clicks **Reload latest version**.
4. **In-Flight `v1` Publish & Rollback Drill (`D-9`):**
   - Start a run on `v1` (before `v2` publish, or immediately after rolling back and re-publishing `v2`).
   - While the `v1` run is active, publish `v2`, then use the **Rollback pointer** bar to roll back active pointer to `v1` with reason `pilot_rollback_drill`.
   - Confirm:
     - Active pointer returns to `v1` for new runs.
     - The in-flight `v1` run completes under pinned `v1` (`canonicalSha256` and `nodeId`s unchanged).
     - Detached `Send Task` finishes independently within its own budget.

---

## 5. PM Chat-Only Separation Walkthrough (`D-10`)

**Role:** PM Participant (`actor:pm-pilot-1`, role `pm`)

1. Sign in as PM on `example-project` and open a chat thread.
2. Confirm **zero** authoring buttons, workflow canvas tabs, or template editor links are rendered in the DOM (`AdminRouteGuard` renders `null`).
3. Submit a feature request routed to `admin-nocode-feature-call@v1`.
4. Approve the `gate:admin1-preview` decision card strictly in chat and confirm the request finishes without ever opening an editor view.
5. (Operator verification) Attempt a direct RPC call to `factory.authoring.saveDraft` using PM credentials and record the `403 authoring_forbidden` response.

---

## 6. Observation Log Template (`D-11` Evidence Attachment)

Copy and complete this table during the live pilot session before attaching it to the § 3.8 Gate Evidence Report:

| Field                                                              | Recorded Observation                    |
| ------------------------------------------------------------------ | --------------------------------------- |
| Pilot Session Date (UTC)                                           | `YYYY-MM-DDTHH:MM:SSZ`                  |
| Facilitator / Observer                                             | `<handle>`                              |
| Admin Participant Role                                             | `workflow_admin` / `operator` / `owner` |
| PM Participant Role                                                | `pm`                                    |
| Task 1 (`Call` workflow) Completed Without Code?                   | `YES / NO` (Elapsed: `__ min`)          |
| Task 2 (`Send Task` + Conflict + Rollback) Completed Without Code? | `YES / NO` (Elapsed: `__ min`)          |
| PM Chat-Only Walkthrough Zero Editor Exposure?                     | `YES / NO`                              |
| Help Points / Friction Count                                       | `0 / 1 / 2 / ...`                       |

### Friction & Help-Point Log

| Timestamp (UTC)     | Task Step            | Observed Friction or Question | Severity (`low` / `medium` / `blocker`) | Follow-Up Action |
| ------------------- | -------------------- | ----------------------------- | --------------------------------------- | ---------------- |
| `YYYY-MM-DDTHH:MMZ` | e.g. Task 1 · Step 2 |                               |                                         |                  |

### § 3.8 Gate Sign-Off Block (`PENDING_EXTERNAL`)

- **R21 3/3 Reference Round-Trip Automated Check:** Verified via `scripts/factory/d/r21-roundtrip/r21RoundTripHarness.ts`
- **D-8 External Tripwire Check (`0` hits):** Verified via `scripts/factory/d/tripwire/`
- **D-11 Live Admin Pilot Sign-Off:** `PENDING_EXTERNAL` (Gate Signer: `_______________`, Date: `_______________`)
- **D-10 Live PM Walkthrough Sign-Off:** `PENDING_EXTERNAL` (Gate Signer: `_______________`, Date: `_______________`)
